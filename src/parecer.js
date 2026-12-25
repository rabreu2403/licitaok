'use strict';
/**
 * Parecer de IA do edital (Claude, da Anthropic).
 *
 * Só é gerado para licitações que a empresa ACOMPANHA (favoritos): ao clicar em "Acompanhar" ele
 * começa sozinho em segundo plano, e pode ser refeito no fluxo da licitação.
 *
 * O que a IA lê:
 *  - os arquivos do edital publicados na fonte (PNCP, DOU, site do órgão; veja fontes-documentos.js) (PDFs: edital, termo de referência, anexos);
 *  - os PDFs que a empresa anexou na etapa 1 do fluxo (útil quando o edital não está no PNCP);
 *  - os dados da licitação (objeto, órgão, datas, valor) e o perfil da empresa (CNPJs e produtos).
 *
 * O resultado é um JSON (veredito vale/talvez/não, resumo, exigências, prazos, riscos, perguntas)
 * guardado em pareceres_ia. Os campos vazios da etapa 1 (resumo, pontos de atenção, riscos) são
 * preenchidos com o parecer; o que o usuário já escreveu nunca é sobrescrito.
 *
 * Configuração: ANTHROPIC_API_KEY (a mesma do assistente). Opcional: PARECER_MODELO (padrão em
 * src/ia-modelos.js) e PARECER_ESFORCO (low | medium | high; padrão medium).
 */
const db = require('./db');
const P = require('./processo');
const EA = require('./edital-arquivos');

const MODELO = require('./ia-modelos').modelo('parecer');
const ESFORCO = ['low', 'medium', 'high', 'xhigh', 'max'].includes(process.env.PARECER_ESFORCO) ? process.env.PARECER_ESFORCO : 'medium';
const MAX_ARQUIVOS = 8; // PDFs enviados à IA
const MAX_BYTES_TOTAL = 20 * 1024 * 1024; // o pedido à API aceita até 32 MB (base64 aumenta ~33%)
const TRAVADO_MIN = 20; // um parecer "gerando" há mais tempo que isso é considerado perdido (ex.: reinício)

const configurado = () => !!process.env.ANTHROPIC_API_KEY;

let cliente = null;
function api() {
  if (!cliente) {
    const Anthropic = require('@anthropic-ai/sdk');
    cliente = new Anthropic({ timeout: 10 * 60_000, maxRetries: 2 });
  }
  return cliente;
}

const VEREDITOS = { vale: 'Vale a pena', talvez: 'Talvez', nao: 'Não vale a pena' };

const str = { type: 'string' };
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['veredito', 'motivo_veredito', 'resumo', 'termo_referencia', 'itens_tecnicos', 'condicoes', 'exigencias', 'prazos', 'riscos', 'pontos_atencao', 'perguntas', 'base'],
  properties: {
    veredito: { type: 'string', enum: ['vale', 'talvez', 'nao'] },
    motivo_veredito: str,
    resumo: str,
    termo_referencia: {
      type: 'object', additionalProperties: false, required: ['situacao', 'observacao'],
      properties: { situacao: { type: 'string', enum: ['arquivo_proprio', 'anexo_do_edital', 'nao_encontrado'] }, observacao: str },
    },
    itens_tecnicos: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['item', 'quantidade', 'especificacao', 'onde'],
        properties: { item: str, quantidade: str, especificacao: str, onde: str },
      },
    },
    condicoes: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['item', 'valor'], properties: { item: str, valor: str } },
    },
    exigencias: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['tipo', 'descricao', 'onde'],
        properties: {
          tipo: { type: 'string', enum: ['juridica', 'fiscal', 'economico_financeira', 'tecnica', 'proposta', 'outra'] },
          descricao: str,
          onde: str,
        },
      },
    },
    prazos: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['evento', 'quando'], properties: { evento: str, quando: str } },
    },
    riscos: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['descricao', 'gravidade'],
        properties: { descricao: str, gravidade: { type: 'string', enum: ['alta', 'media', 'baixa'] } },
      },
    },
    pontos_atencao: { type: 'array', items: str },
    perguntas: { type: 'array', items: str },
    base: str,
  },
};

const TIPOS_EXIGENCIA = {
  juridica: 'Habilitação jurídica', fiscal: 'Regularidade fiscal e trabalhista', economico_financeira: 'Econômico-financeira',
  tecnica: 'Técnica', proposta: 'Proposta', outra: 'Outras',
};

const SISTEMA = `Você é um analista sênior de licitações públicas brasileiras (Lei 14.133/2021, e Lei 8.666/93 quando o edital ainda a citar) e trabalha para o LicitaOK, uma plataforma usada por empresas fornecedoras do governo.

Sua tarefa: ler o EDITAL e o TERMO DE REFERÊNCIA (TR, ou Projeto Básico) e os demais anexos e escrever um PARECER objetivo para a empresa decidir se participa e se preparar para não ser inabilitada nem desclassificada.

Regras:
- Escreva em português do Brasil, simples e direto, para quem não é advogado.
- Use só o que está nos documentos e nos dados fornecidos. Não invente números, datas, exigências ou artigos. Se algo não aparece, diga "não informado no edital".
- O Termo de Referência é o documento mais importante para a parte técnica: é nele que estão as especificações, quantidades, prazos de entrega/execução, garantia, local e forma de execução. Leia o TR por inteiro e com cuidado, e cruze com o Edital. Se o Edital e o TR disserem coisas diferentes (prazo, quantidade, exigência, garantia), aponte a divergência em "riscos" e em "perguntas".
- "termo_referencia": diga se o TR veio em arquivo próprio ("arquivo_proprio"), se está como anexo dentro do edital ("anexo_do_edital") ou se não foi encontrado ("nao_encontrado"); em "observacao", diga em uma frase onde está (arquivo, anexo e páginas) ou o que faltou.
- "itens_tecnicos": os itens ou lotes do TR com quantidade e as especificações técnicas que mais importam para a empresa saber se atende (marca/modelo de referência, desempenho, dimensões, normas, certificações, garantia, prazo). Em "onde", o item/página do TR. Se o TR não foi encontrado, use o que houver no edital.
- Em "exigencias", liste cada documento ou requisito de habilitação e de proposta exigido, um por item, e em "onde" indique a localização (ex.: "Edital, item 9.4.2" ou "TR, anexo I, item 5"). Inclua índices contábeis mínimos, capital/patrimônio mínimo, atestados (quantidades e percentuais), registros em conselho, certificações, amostras e visita técnica.
- Em "condicoes", traga as condições que mais pesam: critério de julgamento, modo de disputa, lotes/itens, exclusividade ou cota ME/EPP, consórcio, subcontratação, garantia de proposta e de contrato, prazo de entrega/execução, vigência, local, pagamento, reajuste, amostra e visita técnica.
- Em "prazos", traga as datas e prazos (sessão, limite de propostas, esclarecimentos, impugnação, entrega, vigência) como aparecem no edital.
- Em "riscos", aponte o que pode causar prejuízo, inabilitação ou desclassificação (multas altas, prazos curtos, exigências restritivas ou possivelmente ilegais, pagamento demorado, logística). Gravidade: alta, media ou baixa.
- Em "perguntas", sugira pedidos de esclarecimento ou pontos de impugnação que a empresa deveria enviar ao órgão, quando houver ambiguidade ou exigência restritiva.
- O veredito ("vale", "talvez" ou "nao") considera o perfil da empresa: se o objeto combina com o que ela vende e se as exigências parecem atingíveis. Explique em 1 a 3 frases em "motivo_veredito". Use "talvez" quando faltar informação sobre a empresa (ex.: atestados), dizendo o que ela precisa confirmar.
- "resumo": 3 a 6 frases sobre o que o órgão quer comprar ou contratar, quantidades, local e valor estimado.
- "base": diga em uma frase o que você leu, nomeando Edital e Termo de Referência (ex.: "Edital (32 páginas) e Termo de Referência (18 páginas)" ou "Somente o resumo publicado no PNCP; o edital completo não estava disponível").
- Listas curtas e úteis: até 30 itens técnicos, 25 exigências, 12 condições, 10 prazos, 10 riscos, 8 pontos de atenção e 8 perguntas.`;

// ---------------------------------------------------------------------------------------------
// Arquivos do edital
// ---------------------------------------------------------------------------------------------
const AL = require('./arquivos-licitacao');
const { nomeDoCabecalho } = AL;
const ehPdf = EA.ehPdf;

const TIPOS_ENVIADOS = ['Edital', 'Termo de Referência'];
// Arquivos da empresa: os enviados em "Documentos do edital" e os anexados na etapa 1 do fluxo (PDF ou ZIP).
// Os mais novos vêm primeiro: uma versão corrigida vale mais que a anterior.
async function arquivosEmpresa(companyId, licitacaoId) {
  const { rows } = await db.query(
    `SELECT nome_arquivo, conteudo, descricao FROM (
       SELECT nome_arquivo, conteudo, descricao, created_at AS em FROM documentos WHERE company_id=$1 AND licitacao_id=$2 AND etapa=1
       UNION ALL
       SELECT titulo, conteudo, CASE tipo WHEN 'edital' THEN 'Edital' WHEN 'tr' THEN 'Termo de Referência' END, criado_em
         FROM licitacao_arquivos WHERE company_id=$1 AND licitacao_id=$2 AND enviado_por IS NOT NULL AND conteudo IS NOT NULL
     ) x ORDER BY em DESC`,
    [companyId, licitacaoId]);
  // A descrição "Edital" ou "Termo de Referência" (envio pedido pela Alana) diz o tipo do arquivo.
  return rows.map((d) => ({ titulo: `${d.nome_arquivo} (anexado pela empresa)`, tipoInformado: TIPOS_ENVIADOS.includes(d.descricao) ? d.descricao : null, buf: d.conteudo }));
}

// ---------------------------------------------------------------------------------------------
// Contexto da empresa e da licitação
// ---------------------------------------------------------------------------------------------
async function contexto(companyId, l) {
  const [{ rows: [emp] }, { rows: cnpjs }, { rows: notas }, { rows: [fav] }, atestados] = await Promise.all([
    db.query('SELECT name, palavras_chave, ufs_interesse FROM companies WHERE id=$1', [companyId]),
    db.query('SELECT id, cnpj, razao_social, uf, municipio, cnaes, palavras_chave FROM empresa_cnpjs WHERE company_id=$1 ORDER BY id', [companyId]),
    db.query('SELECT a.cnpj_id, a.nota, a.motivo FROM aderencias a JOIN empresa_cnpjs e ON e.id = a.cnpj_id WHERE e.company_id=$1 AND a.licitacao_id=$2', [companyId, l.id]),
    db.query('SELECT cnpj_id FROM favoritos WHERE company_id=$1 AND licitacao_id=$2', [companyId, l.id]),
    require('./atestados').listar(companyId),
  ]);
  const participante = fav && fav.cnpj_id;
  const nota = new Map(notas.map((n) => [n.cnpj_id, n]));
  const linhas = [`Empresa: ${emp ? emp.name : '—'}`];
  if (emp && emp.palavras_chave && emp.palavras_chave.length) linhas.push(`Produtos/serviços da empresa: ${emp.palavras_chave.join(', ')}`);
  if (emp && emp.ufs_interesse && emp.ufs_interesse.length) linhas.push(`UFs onde atende: ${emp.ufs_interesse.join(', ')}`);
  for (const c of cnpjs) {
    const cn = (c.cnaes || []).slice(0, 6).map((x) => x.descricao).filter(Boolean).join('; ');
    const n = nota.get(c.id);
    linhas.push(`- ${c.id === participante ? '[CNPJ QUE VAI PARTICIPAR] ' : ''}CNPJ ${c.cnpj} ${c.razao_social || ''} (${[c.municipio, c.uf].filter(Boolean).join('/')})` +
      `${c.palavras_chave && c.palavras_chave.length ? ` · produtos/serviços: ${c.palavras_chave.join(', ')}` : ''}` +
      `${cn ? ` · atividades: ${cn}` : ''}${n ? ` · nota de aderência ${n.nota}/5 (${n.motivo || ''})` : ''}`);
  }
  // Atestados cadastrados (menu Documentos): ajudam a dizer se as exigências técnicas parecem atingíveis.
  const completos = atestados.filter((a) => !a.incompleto && (!participante || a.cnpj_id === participante)).slice(0, 30);
  if (completos.length) {
    linhas.push('Atestados de capacidade técnica da empresa:');
    for (const a of completos) linhas.push(`- CNPJ ${a.cnpj} · cliente ${a.cliente} · emitido em ${a.emitido_em || 'data não informada'} · objeto: ${a.objeto.slice(0, 400)}`);
  }
  const d = (v) => (v ? new Date(v).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : 'não informado');
  const lic = [
    `Objeto: ${l.objeto || '—'}`,
    l.informacao_complementar ? `Informações complementares: ${l.informacao_complementar}` : null,
    `Órgão: ${l.orgao_nome || '—'}${l.unidade_nome ? ` · ${l.unidade_nome}` : ''} (${[l.municipio, l.uf].filter(Boolean).join('/')}${l.esfera ? `, ${l.esfera}` : ''})`,
    `Número: ${l.numero || '—'}${l.processo ? ` · Processo ${l.processo}` : ''}`,
    `Modalidade: ${l.modalidade || '—'}${l.modo_disputa ? ` · Disputa: ${l.modo_disputa}` : ''}${l.srp ? ' · Registro de preços' : ''}`,
    `Valor estimado: ${l.valor_estimado ? Number(l.valor_estimado).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'não informado'}`,
    `Publicação: ${d(l.data_publicacao)} · Abertura das propostas: ${d(l.data_abertura)} · Propostas até: ${d(l.data_encerramento)}`,
  ].filter(Boolean);
  return { empresa: linhas.join('\n'), licitacao: lic.join('\n') };
}

// ---------------------------------------------------------------------------------------------
// Geração
// ---------------------------------------------------------------------------------------------
const emAndamento = new Set();

async function obter(companyId, licitacaoId) {
  const { rows: [p] } = await db.query(
    `SELECT p.*, u.name AS autor FROM pareceres_ia p LEFT JOIN users u ON u.id = p.solicitado_por
      WHERE p.company_id=$1 AND p.licitacao_id=$2`, [companyId, licitacaoId]);
  if (p && p.status === 'gerando' && Date.now() - new Date(p.atualizado_em).getTime() > TRAVADO_MIN * 60_000 && !emAndamento.has(`${companyId}:${licitacaoId}`)) {
    p.status = 'erro';
    p.erro = 'A geração foi interrompida. Clique em "Gerar de novo".';
  }
  return p || null;
}

/**
 * Inicia o parecer em segundo plano. Retorna { ok, erro? } na hora; o resultado fica em pareceres_ia.
 * Só gera para licitação acompanhada pela empresa.
 */
async function iniciar(companyId, licitacaoId, userId, { origem = 'manual', seguirSemDocs = false } = {}) {
  if (!configurado()) return { ok: false, erro: 'O parecer de IA não está configurado (falta a chave ANTHROPIC_API_KEY nos Secrets).' };
  const chave = `${companyId}:${licitacaoId}`;
  if (emAndamento.has(chave)) return { ok: true, jaRodando: true };
  if (origem !== 'alana') {
    const { rows: [fav] } = await db.query('SELECT 1 FROM favoritos WHERE company_id=$1 AND licitacao_id=$2', [companyId, licitacaoId]);
    // Parecer já feito pela Agente Alana pode ser refeito mesmo sem acompanhar.
    const { rows: [daAlana] } = fav ? { rows: [] } : await db.query("SELECT 1 FROM pareceres_ia WHERE company_id=$1 AND licitacao_id=$2 AND origem='alana'", [companyId, licitacaoId]);
    if (!fav && !daAlana) return { ok: false, erro: 'O parecer de IA é feito só para licitações acompanhadas. Clique em "Acompanhar" primeiro.' };
  }
  emAndamento.add(chave);
  await db.query(
    `INSERT INTO pareceres_ia (company_id, licitacao_id, status, solicitado_por, erro, atualizado_em, origem, revisao)
     VALUES ($1,$2,'gerando',$3,NULL,now(),$4,$5)
     ON CONFLICT (company_id, licitacao_id) DO UPDATE SET status='gerando', solicitado_por=$3, erro=NULL, faltando='{}', atualizado_em=now()`,
    [companyId, licitacaoId, userId || null, origem, origem === 'alana' ? 'aguardando' : null]);
  // A Alana (rodada automática) não escreve sem Edital e TR: pede à pessoa parceira que envie os arquivos.
  const p = gerar(companyId, licitacaoId, { leve: origem === 'alana', exigirDocs: origem === 'alana' && !seguirSemDocs })
    .catch(async (e) => {
      console.error('[parecer]', e.status || '', e.message);
      await db.query(`UPDATE pareceres_ia SET status='erro', erro=$3, atualizado_em=now() WHERE company_id=$1 AND licitacao_id=$2`,
        [companyId, licitacaoId, mensagemErro(e)]).catch(() => {});
      return null;
    })
    .finally(() => emAndamento.delete(chave));
  return { ok: true, pronto: p };
}

function mensagemErro(e) {
  let Anthropic;
  try { Anthropic = require('@anthropic-ai/sdk'); } catch { return 'Não consegui gerar o parecer agora. Tente de novo em instantes.'; }
  if (e instanceof Anthropic.AuthenticationError) return 'A chave ANTHROPIC_API_KEY é inválida. O administrador da plataforma precisa corrigi-la nos Secrets do Replit.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'A chave da Anthropic não tem permissão para este modelo, ou acabou o crédito da conta.';
  if (e instanceof Anthropic.RateLimitError) return 'Muitos pedidos ao mesmo tempo. Aguarde um minuto e clique em "Gerar de novo".';
  if (e instanceof Anthropic.BadRequestError && /credit|billing|saldo/i.test(e.message)) return 'A conta da Anthropic está sem crédito. O administrador da plataforma precisa adicionar crédito em console.anthropic.com.';
  if (e instanceof Anthropic.BadRequestError && /pdf|document|page/i.test(e.message)) return 'Os arquivos do edital não puderam ser lidos (PDF protegido, escaneado ou grande demais).';
  return e.publico || 'Não consegui gerar o parecer agora. Tente de novo em instantes.';
}

let semFallback = false;
async function chamarModelo(content, sistema = SISTEMA) {
  const pedido = {
    model: MODELO,
    max_tokens: 32000,
    system: sistema,
    messages: [{ role: 'user', content }],
    output_config: { effort: ESFORCO, format: { type: 'json_schema', schema: SCHEMA } },
    // Se o modelo principal recusar por engano, a própria API tenta de novo com um modelo alternativo.
    ...(semFallback ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
  };
  try {
    return await require('./componentes').medir('ia', 'parecer', () => api().beta.messages.stream(pedido).finalMessage());
  } catch (e) {
    const Anthropic = require('@anthropic-ai/sdk');
    if (!semFallback && e instanceof Anthropic.BadRequestError && /fallback/i.test(e.message)) {
      semFallback = true;
      return chamarModelo(content, sistema);
    }
    throw e;
  }
}

// Parecer automático da Alana (muitos editais): lê no mínimo o Edital e o Termo de Referência e só mais um anexo,
// para gastar menos créditos. Ao acompanhar, a equipe pode pedir o parecer completo.
const LEVE = { maxArquivos: 3, maxBytes: 12 * 1024 * 1024 };
async function gerar(companyId, licitacaoId, { leve = false, exigirDocs = false } = {}) {
  const { rows: [l] } = await db.query('SELECT * FROM licitacoes WHERE id=$1', [licitacaoId]);
  if (!l) throw Object.assign(new Error('licitação não encontrada'), { publico: 'Licitação não encontrada.' });
  // Baixa de novo e guarda o Edital e o TR (os mesmos arquivos servem à leitura da IA).
  const pncp = await AL.guardar(licitacaoId, { forcar: true });
  const daEmpresa = await arquivosEmpresa(companyId, licitacaoId);
  const ext = await EA.extrairPdfsFora([...daEmpresa, ...pncp.baixados]);
  const { lidos: pdfs, fora } = EA.escolher(ext.pdfs, leve ? LEVE : { maxBytes: MAX_BYTES_TOTAL, maxArquivos: MAX_ARQUIVOS });
  const ignorados = [...pncp.ignorados, ...ext.ignorados, ...fora];
  const temEdital = pdfs.some((p) => p.tipo === 'edital');
  const temTR = pdfs.some((p) => p.tipo === 'tr');
  if (exigirDocs && (!temEdital || !temTR)) {
    const faltando = [!temEdital && 'Edital', !temTR && 'Termo de Referência'].filter(Boolean);
    await db.query(
      `UPDATE pareceres_ia SET status='erro', faltando=$3, erro=$4, arquivos=$5, ignorados=$6, docs_avisado_em=NULL, atualizado_em=now()
        WHERE company_id=$1 AND licitacao_id=$2`,
      [companyId, licitacaoId, faltando, `Não consegui baixar: ${faltando.join(' e ')}. Envie o arquivo para eu escrever o parecer.`,
        pdfs.map((p) => `${EA.TIPOS[p.tipo]}: ${p.titulo}`), ignorados]);
    return null;
  }
  const ctx = await contexto(companyId, l);

  const content = [];
  for (const p of pdfs) {
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.buf.toString('base64') }, title: `${EA.TIPOS[p.tipo]}: ${p.titulo}`.slice(0, 200) });
  }
  content.push({
    type: 'text',
    text: [
      pdfs.length ? `Acima estão ${pdfs.length} arquivo(s), na ordem: ${pdfs.map((p) => `[${EA.TIPOS[p.tipo]}] ${p.titulo}`).join('; ')}.`
        : 'O edital completo não estava disponível para leitura; use apenas os dados abaixo e deixe isso claro em "base" e no veredito.',
      pdfs.length && !temEdital ? 'Nenhum arquivo foi identificado pelo nome como Edital; verifique se algum dos arquivos acima é o edital.' : null,
      daEmpresa.length ? 'Os arquivos com "(anexado pela empresa)" no nome foram enviados pela equipe porque o da fonte faltava ou estava errado: se houver divergência, siga o enviado pela empresa e avise em "base".' : null,
      temTR ? 'O Termo de Referência veio em arquivo próprio: analise-o em detalhe junto com o Edital.'
        : 'ATENÇÃO: nenhum arquivo de Termo de Referência (ou Projeto Básico) foi encontrado separado. Procure o TR como anexo DENTRO do edital e dos outros arquivos. Se achar, use termo_referencia.situacao = "anexo_do_edital" e diga onde está; se não achar, use "nao_encontrado" e avise no parecer que a análise técnica ficou incompleta.',
      ignorados.length ? `Arquivos que não foram lidos: ${ignorados.join('; ')}.` : null,
      '', 'DADOS DA LICITAÇÃO', ctx.licitacao, '', 'PERFIL DA EMPRESA', ctx.empresa, '',
      'Escreva o parecer.',
    ].filter((x) => x !== null).join('\n'),
  });

  const r = await chamarModelo(content, await sistemaDaEmpresa(companyId));
  if (r.stop_reason === 'refusal') throw Object.assign(new Error('refusal'), { publico: 'A IA não conseguiu analisar este edital.' });
  if (r.stop_reason === 'max_tokens') throw Object.assign(new Error('max_tokens'), { publico: 'O parecer ficou longo demais. Tente de novo.' });
  const texto = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let parecer;
  try { parecer = JSON.parse(texto); } catch { throw Object.assign(new Error('json inválido'), { publico: 'A resposta da IA veio incompleta. Tente de novo.' }); }

  // Se o TR veio em arquivo próprio, isso é fato (não depende da IA).
  if (temTR) parecer.termo_referencia = { ...parecer.termo_referencia, situacao: 'arquivo_proprio' };
  const arquivos = pdfs.map((p) => `${EA.TIPOS[p.tipo]}: ${p.titulo}`);
  await db.query(
    `UPDATE pareceres_ia SET status='pronto', veredito=$3, conteudo=$4, arquivos=$5, ignorados=$6, modelo=$7, erro=NULL, faltando='{}', atualizado_em=now()
      WHERE company_id=$1 AND licitacao_id=$2`,
    [companyId, licitacaoId, parecer.veredito, JSON.stringify(parecer), arquivos, ignorados, r.model || MODELO]);
  await preencherEtapa1(companyId, licitacaoId, parecer);
  return parecer;
}

// Instruções do parecer + job description da Agente Alana (Time de Licitação), com as regras da empresa.
async function sistemaDaEmpresa(companyId) {
  try {
    const T = require('./time-licitacao');
    const { agente } = await T.obter(companyId, 'alana');
    if (!agente) return SISTEMA;
    return `${SISTEMA}\n\n${T.instrucao(agente)}`;
  } catch (e) {
    console.error('[parecer] job description da Alana:', e.message);
    return SISTEMA;
  }
}

// Preenche só os campos VAZIOS da etapa 1 (o que o usuário escreveu nunca é sobrescrito).
async function preencherEtapa1(companyId, licitacaoId, p) {
  const { rows: [fav] } = await db.query('SELECT 1 FROM favoritos WHERE company_id=$1 AND licitacao_id=$2', [companyId, licitacaoId]);
  if (!fav) return; // parecer da Alana em edital ainda não acompanhado: não cria o fluxo
  await P.garantirFluxo(companyId, licitacaoId);
  const { rows: [e] } = await db.query('SELECT dados FROM processo_etapas WHERE company_id=$1 AND licitacao_id=$2 AND etapa=1', [companyId, licitacaoId]);
  if (!e) return;
  const d = e.dados || {};
  const novo = {};
  if (!d.resumo && p.resumo) novo.resumo = p.resumo;
  if (!d.pontos_atencao && p.pontos_atencao.length) novo.pontos_atencao = p.pontos_atencao.map((x) => `- ${x}`).join('\n');
  if (!d.riscos && p.riscos.length) novo.riscos = p.riscos.map((x) => `- ${x.descricao} (${x.gravidade === 'media' ? 'média' : x.gravidade})`).join('\n');
  if (!Object.keys(novo).length) return;
  await db.query(`UPDATE processo_etapas SET dados = dados || $3::jsonb, updated_at=now() WHERE company_id=$1 AND licitacao_id=$2 AND etapa=1`,
    [companyId, licitacaoId, JSON.stringify(novo)]);
}

/**
 * Ao acompanhar um edital que a Agente Alana já analisou, reaproveita o parecer pronto (sem gastar a IA de novo):
 * preenche a etapa 1 do fluxo e guarda os arquivos. Retorna false se não havia parecer pronto.
 */
async function aproveitar(companyId, licitacaoId) {
  const { rows: [p] } = await db.query("SELECT conteudo FROM pareceres_ia WHERE company_id=$1 AND licitacao_id=$2 AND status='pronto' AND conteudo IS NOT NULL", [companyId, licitacaoId]);
  if (!p) return false;
  await preencherEtapa1(companyId, licitacaoId, p.conteudo);
  AL.guardar(licitacaoId, { forcar: true }).catch((e) => console.error('[arquivos]', e.message));
  return true;
}

module.exports = { aproveitar, configurado, iniciar, obter, VEREDITOS, TIPOS_EXIGENCIA, SCHEMA, _internos: { ehPdf, nomeDoCabecalho, contexto, gerar, arquivosEmpresa } };
