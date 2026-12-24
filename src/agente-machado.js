'use strict';
/**
 * Agente Machado (Time de Licitação): especialista que revisa o parecer da Agente Alana.
 *
 * Para cada edital com parecer "vale a pena" ou "talvez" que a pessoa parceira da Alana aprovou, ou que a
 * empresa passou a acompanhar, o Machado escreve uma revisão: se concorda com a Alana, riscos com mitigação,
 * estratégia de preço e fragilidades da nossa documentação (lê os atestados e o balanço do cofre do Vinicius)
 * com os ajustes recomendados. A pessoa parceira (Carlos Machado) aprova ou pede ajuste; o pedido de ajuste
 * gera uma nova versão que leva o pedido em conta.
 *
 * A parte pós-pregão (defesa ou recurso) entra com o Agente Jurídico.
 *
 *   MACHADO_INTERVALO_MIN  minutos entre rodadas (padrão 20; 0 desliga)
 */
const db = require('./db');
const T = require('./time-licitacao');

const INTERVALO_MIN = (() => { const n = parseInt(process.env.MACHADO_INTERVALO_MIN, 10); return Number.isNaN(n) ? 20 : n; })();
const MODELO = require('./ia-modelos').modelo('machado');
const ESFORCO = ['low', 'medium', 'high'].includes(process.env.MACHADO_ESFORCO) ? process.env.MACHADO_ESFORCO : 'medium';
const MAX_PDFS = 6;
const MAX_BYTES = 18 * 1024 * 1024;
const TRAVADO_MIN = 20;

const configurado = () => !!process.env.ANTHROPIC_API_KEY;
const str = { type: 'string' };
const GRAV = { type: 'string', enum: ['alta', 'media', 'baixa'] };
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['risco_geral', 'resumo', 'concorda_com_alana', 'comentario_alana', 'riscos', 'estrategia_preco', 'fragilidades', 'proximos_passos', 'base'],
  properties: {
    risco_geral: GRAV,
    resumo: str,
    concorda_com_alana: { type: 'string', enum: ['sim', 'em_parte', 'nao'] },
    comentario_alana: str,
    riscos: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['descricao', 'gravidade', 'mitigacao'], properties: { descricao: str, gravidade: GRAV, mitigacao: str } } },
    estrategia_preco: {
      type: 'object', additionalProperties: false, required: ['recomendacao', 'faixa', 'justificativa', 'cuidados'],
      properties: { recomendacao: str, faixa: str, justificativa: str, cuidados: { type: 'array', items: str } },
    },
    fragilidades: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['documento', 'problema', 'ajuste', 'gravidade'], properties: { documento: str, problema: str, ajuste: str, gravidade: GRAV } } },
    proximos_passos: { type: 'array', items: str },
    base: str,
  },
};

const SISTEMA = `Você é um especialista sênior em licitações públicas brasileiras (Lei 14.133/2021) e revisa o trabalho da analista da empresa (a Agente Alana) antes de a empresa decidir participar e montar a proposta.

Sua tarefa, a partir do parecer da Alana, dos dados do edital e dos documentos da empresa:
1. Dizer se concorda com o veredito da Alana ("sim", "em_parte" ou "nao") e por quê, em "comentario_alana".
2. Avaliar os riscos de participar e de executar o contrato, cada um com gravidade e uma mitigação concreta.
3. Recomendar a estratégia de preço: postura (agressiva, equilibrada ou conservadora), uma faixa em relação ao valor estimado (ex.: "5% a 12% abaixo do estimado") e a justificativa, considerando critério de julgamento, modo de disputa, exigências que pesam no custo, multas e prazo de pagamento. Em "cuidados", o que evita inexequibilidade (preço abaixo de 75% do orçado para obras e serviços de engenharia, art. 59 §4º, e a necessidade de demonstrar exequibilidade nos demais casos) e erros de planilha.
4. Verificar a nossa documentação contra as exigências de habilitação: compare os atestados, o balanço e a lista de documentos do cofre com o que o edital pede (quantidades, percentuais, prazos, índices) e aponte cada fragilidade com o ajuste recomendado (somar atestados, pedir atestado novo ao cliente, atualizar certidão, contratar consórcio, pedir esclarecimento, impugnar exigência restritiva).
5. Listar os próximos passos práticos, em ordem.

Regras:
- Português do Brasil, simples e direto.
- Use só o que está no material. Não invente números, atestados, artigos ou decisões. Quando faltar algo (ex.: atestado não enviado ao cofre), diga isso como fragilidade.
- Não há histórico de preços de concorrentes neste material: baseie a estratégia no valor estimado, nas condições do edital e nos riscos, e diga isso em "justificativa".
- "risco_geral": alta, media ou baixa. "resumo": 2 a 4 frases com a sua posição.
- "base": o que você leu, em uma frase.
- Listas curtas: até 10 riscos, 12 fragilidades, 6 cuidados e 8 próximos passos.
- Você só sugere: nada é enviado ao órgão sem aprovação humana.`;

async function sistemaDaEmpresa(companyId) {
  const { agente } = await T.obter(companyId, 'machado');
  return `${SISTEMA}\n\n${T.instrucao(agente)}`;
}

/** Material da revisão: parecer da Alana, dados do edital e documentos do cofre do CNPJ do edital. */
async function material(companyId, licitacaoId) {
  const { rows: [l] } = await db.query(
    `SELECT l.*, p.conteudo AS parecer, f.cnpj_id FROM licitacoes l
       JOIN pareceres_ia p ON p.licitacao_id = l.id AND p.company_id = $1
       LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = $1
      WHERE l.id = $2`, [companyId, licitacaoId]);
  if (!l || !l.parecer) throw Object.assign(new Error('sem parecer'), { publico: 'A Alana ainda não fez o parecer deste edital.' });
  let cnpjId = l.cnpj_id;
  if (!cnpjId) {
    const { rows: [m] } = await db.query(
      'SELECT a.cnpj_id FROM aderencias a WHERE a.licitacao_id = $1 AND a.company_id = $2 ORDER BY a.nota DESC LIMIT 1', [licitacaoId, companyId]);
    cnpjId = m && m.cnpj_id;
  }
  if (!cnpjId) {
    const { rows: [p] } = await db.query('SELECT id FROM empresa_cnpjs WHERE company_id = $1 ORDER BY id LIMIT 1', [companyId]);
    cnpjId = p && p.id;
  }
  const { rows: docs } = cnpjId ? await db.query(
    `SELECT id, tipo, titulo, cliente, objeto, validade, nome_arquivo, mime, tamanho FROM documentos_empresa
      WHERE company_id = $1 AND cnpj_id = $2 AND ativo ORDER BY tipo, criado_em DESC`, [companyId, cnpjId]) : { rows: [] };
  const { rows: [cn] } = cnpjId ? await db.query('SELECT cnpj, razao_social FROM empresa_cnpjs WHERE id = $1', [cnpjId]) : { rows: [] };
  return { l, cnpjId, cnpj: cn || null, docs };
}

async function montarPedido(companyId, licitacaoId, pedidoAjuste) {
  const V = require('./agente-vinicius');
  const { l, cnpj, docs } = await material(companyId, licitacaoId);
  // PDFs que mais pesam na habilitação: atestados e balanço (até MAX_PDFS, MAX_BYTES no total).
  const escolhidos = []; let total = 0;
  for (const d of docs.filter((x) => ['atestados', 'balanco', 'registro_conselho'].includes(x.tipo) && /pdf/i.test(`${x.mime} ${x.nome_arquivo}`))) {
    if (escolhidos.length >= MAX_PDFS || total + (d.tamanho || 0) > MAX_BYTES) continue;
    escolhidos.push(d); total += d.tamanho || 0;
  }
  const content = [];
  for (const d of escolhidos) {
    const { rows: [c] } = await db.query('SELECT conteudo FROM documentos_empresa WHERE id = $1', [d.id]);
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: c.conteudo.toString('base64') },
      title: `${V.POR_TIPO.get(d.tipo).nome}: ${d.titulo || d.nome_arquivo}`.slice(0, 200) });
  }
  const dt = (v) => (v ? new Date(v).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : 'sem validade');
  const cofre = V.TIPOS.filter((t) => !t.opcional || docs.some((d) => d.tipo === t.tipo)).map((t) => {
    const ds = docs.filter((d) => d.tipo === t.tipo);
    return `- ${t.nome}: ${ds.length ? ds.map((d) => `${d.titulo || d.nome_arquivo} (${t.validade ? `válido até ${dt(d.validade)}` : 'enviado'}${d.tamanho ? '' : ', sem arquivo'})${d.objeto ? ` objeto: ${d.objeto.slice(0, 400)}` : ''}`).join('; ') : 'NÃO ENVIADO AO COFRE'}`;
  }).join('\n');
  const valor = l.valor_estimado ? Number(l.valor_estimado).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'não informado';
  content.push({
    type: 'text',
    text: [
      escolhidos.length ? `Acima estão ${escolhidos.length} documento(s) da empresa: ${escolhidos.map((d) => d.titulo || d.nome_arquivo).join('; ')}.` : 'A empresa ainda não enviou atestados nem balanço em PDF ao cofre de documentos.',
      '', 'EDITAL',
      `Objeto: ${l.objeto || '—'}`, `Órgão: ${l.orgao_nome || '—'} (${[l.municipio, l.uf].filter(Boolean).join('/')})`,
      `Modalidade: ${l.modalidade || '—'}${l.modo_disputa ? ` · Disputa: ${l.modo_disputa}` : ''}${l.srp ? ' · Registro de preços' : ''}`,
      `Valor estimado: ${valor}`,
      '', 'PARECER DA AGENTE ALANA (JSON)', JSON.stringify(l.parecer),
      '', `DOCUMENTOS DA EMPRESA NO COFRE${cnpj ? ` (CNPJ ${cnpj.cnpj}${cnpj.razao_social ? ` ${cnpj.razao_social}` : ''})` : ''}`, cofre,
      pedidoAjuste ? `\nPEDIDO DE AJUSTE DA PESSOA PARCEIRA (leve em conta nesta versão): ${pedidoAjuste}` : null,
      '', 'Escreva a revisão.',
    ].filter((x) => x !== null).join('\n'),
  });
  return content;
}

const emAndamento = new Set();

async function gerar(companyId, licitacaoId) {
  const { rows: [r] } = await db.query('SELECT pedido_ajuste FROM revisoes_machado WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
  const content = await montarPedido(companyId, licitacaoId, r && r.pedido_ajuste);
  const { criarMensagem } = require('./assistente');
  const resp = await criarMensagem({
    model: MODELO, max_tokens: 16000, system: await sistemaDaEmpresa(companyId),
    messages: [{ role: 'user', content }],
    output_config: { effort: ESFORCO, format: { type: 'json_schema', schema: SCHEMA } },
  }, { origem: 'machado' });
  if (resp.stop_reason === 'refusal') throw Object.assign(new Error('refusal'), { publico: 'A IA não conseguiu revisar este edital.' });
  if (resp.stop_reason === 'max_tokens') throw Object.assign(new Error('max_tokens'), { publico: 'A revisão ficou longa demais. Tente de novo.' });
  const texto = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let conteudo;
  try { conteudo = JSON.parse(texto); } catch { throw Object.assign(new Error('json inválido'), { publico: 'A resposta da IA veio incompleta. Tente de novo.' }); }
  await db.query(
    `UPDATE revisoes_machado SET status = 'pronto', conteudo = $3, modelo = $4, erro = NULL, atualizado_em = now()
      WHERE company_id = $1 AND licitacao_id = $2`, [companyId, licitacaoId, JSON.stringify(conteudo), resp.model || MODELO]);
  return conteudo;
}

/** Começa (ou refaz) a revisão. Retorna { ok, erro?, pronto? } — `pronto` resolve quando termina. */
async function iniciar(companyId, licitacaoId, { pedidoAjuste = null } = {}) {
  if (!configurado()) return { ok: false, erro: 'A IA está desligada: falta a chave ANTHROPIC_API_KEY nos Secrets.' };
  const chave = `${companyId}:${licitacaoId}`;
  if (emAndamento.has(chave)) return { ok: true, jaRodando: true };
  const { rows: [p] } = await db.query("SELECT 1 FROM pareceres_ia WHERE company_id = $1 AND licitacao_id = $2 AND status = 'pronto'", [companyId, licitacaoId]);
  if (!p) return { ok: false, erro: 'A Alana ainda não fez o parecer deste edital.' };
  emAndamento.add(chave);
  await db.query(
    `INSERT INTO revisoes_machado (company_id, licitacao_id, status, pedido_ajuste) VALUES ($1, $2, 'gerando', $3)
     ON CONFLICT (company_id, licitacao_id) DO UPDATE SET status = 'gerando', erro = NULL, atualizado_em = now(),
       pedido_ajuste = coalesce($3, revisoes_machado.pedido_ajuste), versao = revisoes_machado.versao + 1,
       revisao = 'aguardando', revisado_por = NULL, revisado_em = NULL`,
    [companyId, licitacaoId, pedidoAjuste ? String(pedidoAjuste).slice(0, 2000) : null]);
  const pronto = gerar(companyId, licitacaoId)
    .catch(async (e) => {
      console.error('[machado]', e.status || '', e.message);
      const msg = e.publico || (/credit|billing|saldo/i.test(e.message) ? 'A conta da Anthropic está sem crédito.' : 'Não consegui revisar agora. Tente de novo em instantes.');
      await db.query("UPDATE revisoes_machado SET status = 'erro', erro = $3, atualizado_em = now() WHERE company_id = $1 AND licitacao_id = $2",
        [companyId, licitacaoId, msg]).catch(() => {});
      return null;
    })
    .finally(() => emAndamento.delete(chave));
  return { ok: true, pronto };
}

/** Editais que o Machado deve revisar: parecer pronto "vale"/"talvez" aprovado pela parceira da Alana ou edital acompanhado. */
async function candidatos(companyId, gatilhos, limite) {
  const conds = [];
  if (gatilhos.includes('parecer_alana')) conds.push("(p.origem = 'alana' AND p.revisao = 'aprovado')");
  if (gatilhos.includes('acompanhamento')) conds.push('EXISTS (SELECT 1 FROM favoritos f WHERE f.company_id = p.company_id AND f.licitacao_id = p.licitacao_id)');
  if (!conds.length) return [];
  const { rows } = await db.query(
    `SELECT p.licitacao_id FROM pareceres_ia p JOIN licitacoes l ON l.id = p.licitacao_id
      WHERE p.company_id = $1 AND p.status = 'pronto' AND p.veredito IN ('vale', 'talvez')
        AND (l.data_encerramento IS NULL OR l.data_encerramento >= now())
        AND (${conds.join(' OR ')})
        AND NOT EXISTS (SELECT 1 FROM revisoes_machado r WHERE r.company_id = p.company_id AND r.licitacao_id = p.licitacao_id)
      ORDER BY l.data_encerramento ASC NULLS LAST LIMIT $2`, [companyId, limite]);
  return rows.map((r) => r.licitacao_id);
}

async function feitosHoje(companyId) {
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS n FROM revisoes_machado WHERE company_id = $1
        AND criado_em >= (date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')`, [companyId]);
  return r.n;
}

async function rodarEmpresa(companyId, { maximo = Infinity } = {}) {
  if (!configurado()) return { feitos: 0, motivo: 'sem chave da Anthropic' };
  const { agente } = await T.obter(companyId, 'machado');
  if (!agente || !agente.ativo) return { feitos: 0, motivo: 'pausado' };
  const resta = Math.min(maximo, agente.config.limite_dia - await feitosHoje(companyId));
  if (resta <= 0) return { feitos: 0, motivo: 'limite do dia' };
  let feitos = 0;
  for (const id of await candidatos(companyId, agente.gatilhos, resta)) {
    const r = await iniciar(companyId, id);
    if (r.ok && r.pronto && await r.pronto) feitos += 1;
  }
  return { feitos };
}

let rodando = false;
async function rodada() {
  if (rodando) return;
  rodando = true;
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT p.company_id AS id FROM pareceres_ia p
        WHERE p.status = 'pronto' AND EXISTS (SELECT 1 FROM agentes_time a WHERE a.company_id = p.company_id AND a.codigo = 'machado' AND a.ativo)`);
    for (const { id } of rows) {
      try {
        const r = await rodarEmpresa(id, { maximo: 3 });
        if (r.feitos) console.log(`[machado] empresa ${id}: ${r.feitos} revisão(ões) pronta(s)`);
      } catch (e) { console.error(`[machado] empresa ${id}:`, e.message); }
    }
  } finally { rodando = false; }
}

function iniciarAgenda() {
  if (!INTERVALO_MIN) return;
  setTimeout(() => { rodada().catch((e) => console.error('[machado]', e.message)); }, 5 * 60_000).unref();
  setInterval(() => { rodada().catch((e) => console.error('[machado]', e.message)); }, INTERVALO_MIN * 60_000).unref();
}

async function obter(companyId, licitacaoId) {
  const { rows: [r] } = await db.query(
    `SELECT r.*, u.name AS revisor FROM revisoes_machado r LEFT JOIN users u ON u.id = r.revisado_por
      WHERE r.company_id = $1 AND r.licitacao_id = $2`, [companyId, licitacaoId]);
  if (r && r.status === 'gerando' && Date.now() - new Date(r.atualizado_em) > TRAVADO_MIN * 60_000 && !emAndamento.has(`${companyId}:${licitacaoId}`)) {
    r.status = 'erro'; r.erro = 'A revisão foi interrompida. Clique em "Revisar de novo".';
  }
  return r || null;
}

async function listar(companyId, filtro = 'aguardando', limite = 200) {
  const cond = {
    aguardando: "r.status = 'pronto' AND r.revisao = 'aguardando'",
    aprovado: "r.revisao = 'aprovado'",
    andamento: "r.status IN ('gerando', 'erro')",
  }[filtro] || "r.status = 'pronto' AND r.revisao = 'aguardando'";
  const { rows } = await db.query(
    `SELECT r.licitacao_id, r.status, r.erro, r.revisao, r.revisao_nota, r.revisado_em, r.versao, r.atualizado_em,
            r.conteudo->>'risco_geral' AS risco, r.conteudo->>'resumo' AS resumo_rev, r.conteudo->>'concorda_com_alana' AS concorda,
            jsonb_array_length(coalesce(r.conteudo->'fragilidades', '[]')) AS n_frag, u.name AS revisor,
            l.objeto, l.orgao_nome, l.uf, l.data_encerramento, p.veredito
       FROM revisoes_machado r JOIN licitacoes l ON l.id = r.licitacao_id
       LEFT JOIN pareceres_ia p ON p.company_id = r.company_id AND p.licitacao_id = r.licitacao_id
       LEFT JOIN users u ON u.id = r.revisado_por
      WHERE r.company_id = $1 AND ${cond}
      ORDER BY l.data_encerramento ASC NULLS LAST LIMIT $2`, [companyId, limite]);
  return rows;
}

async function numeros(companyId) {
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pronto' AND revisao = 'aguardando')::int AS aguardando,
            count(*) FILTER (WHERE revisao = 'aprovado')::int AS aprovadas,
            count(*) FILTER (WHERE status = 'pronto' AND conteudo->>'risco_geral' = 'alta')::int AS risco_alto
       FROM revisoes_machado WHERE company_id = $1`, [companyId]);
  return r;
}

/** Aprova a revisão, ou pede ajuste (gera uma nova versão levando o pedido em conta). */
async function decidir(companyId, licitacaoId, decisao, nota, user) {
  if (decisao === 'aprovado') {
    const { rowCount } = await db.query(
      `UPDATE revisoes_machado SET revisao = 'aprovado', revisao_nota = $3, revisado_por = $4, revisado_em = now()
        WHERE company_id = $1 AND licitacao_id = $2 AND status = 'pronto'`, [companyId, licitacaoId, nota ? String(nota).slice(0, 2000) : null, user.id]);
    return { ok: rowCount > 0 };
  }
  if (decisao === 'ajustar') {
    if (!nota || !String(nota).trim()) return { ok: false, erro: 'Escreva o que o Machado deve ajustar.' };
    return iniciar(companyId, licitacaoId, { pedidoAjuste: String(nota).trim() });
  }
  return { ok: false, erro: 'Decisão inválida.' };
}

module.exports = { SCHEMA, SISTEMA, configurado, iniciar, iniciarAgenda, rodada, rodarEmpresa, candidatos, obter, listar, numeros, decidir, montarPedido, _gerar: gerar };
