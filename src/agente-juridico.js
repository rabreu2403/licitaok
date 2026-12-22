'use strict';
/**
 * Agente Jurídico (Time de Licitação): minutas de impugnação, pedido de esclarecimento, defesa (diligência,
 * inexequibilidade), contrarrazões e recurso, com base na Lei 14.133/2021, nas normas do órgão e no TCU.
 *
 * Trabalha sob pedido (botão "Pedir minuta" no edital ou na revisão do Machado), com o que a equipe contar e,
 * se houver, a ata, a decisão do pregoeiro ou a proposta do concorrente em PDF. Quando o edital acompanhado é
 * marcado como "ganhou", prepara sozinho as contrarrazões preventivas (defesa da nossa habilitação e do preço
 * contra os recursos prováveis). Quando é marcado como "perdeu", fica na lista pedindo a ata para o recurso.
 * Tudo é rascunho: nada vai ao órgão; a pessoa parceira (ou o administrador) aprova.
 */
const db = require('./db');
const T = require('./time-licitacao');

const MODELO = require('./ia-modelos').modelo('juridico');
const MAX_PDFS = 4;
const MAX_BYTES = 20 * 1024 * 1024;
const TRAVADO_MIN = 20;
const configurado = () => !!process.env.ANTHROPIC_API_KEY;

const TIPOS = {
  impugnacao: { nome: 'Impugnação do edital', quando: 'antes da abertura', prazo: 'Até 3 dias úteis antes da abertura da sessão (Lei 14.133, art. 164).' },
  esclarecimento: { nome: 'Pedido de esclarecimento', quando: 'antes da abertura', prazo: 'Até 3 dias úteis antes da abertura da sessão (Lei 14.133, art. 164).' },
  defesa: { nome: 'Defesa em diligência', quando: 'durante o julgamento', prazo: 'No prazo fixado pelo agente de contratação na diligência.' },
  contrarrazoes: { nome: 'Contrarrazões', quando: 'depois do pregão, se vencemos', prazo: '3 dias úteis contados da intimação do recurso (Lei 14.133, art. 165, § 4º).' },
  recurso: { nome: 'Recurso administrativo', quando: 'depois do pregão, se perdemos', prazo: 'Manifestar a intenção logo após o resultado; razões em 3 dias úteis (Lei 14.133, art. 165).' },
};
const ehTipo = (t) => Object.prototype.hasOwnProperty.call(TIPOS, t);

const str = { type: 'string' };
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['titulo', 'destinatario', 'resumo', 'fatos', 'fundamentos', 'argumentos', 'pedidos', 'prazo', 'riscos', 'pendencias', 'texto', 'base'],
  properties: {
    titulo: str, destinatario: str, resumo: str, fatos: str,
    fundamentos: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['norma', 'aplicacao', 'confianca'],
      properties: { norma: str, aplicacao: str, confianca: { type: 'string', enum: ['certo', 'a_confirmar'] } } } },
    argumentos: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['titulo', 'texto'], properties: { titulo: str, texto: str } } },
    pedidos: { type: 'array', items: str },
    prazo: str,
    riscos: { type: 'array', items: str },
    pendencias: { type: 'array', items: str },
    texto: str,
    base: str,
  },
};

const SISTEMA = `Você é o advogado de licitações de uma empresa que disputa licitações públicas no Brasil. Prepara MINUTAS (rascunhos) que a equipe revisa antes de protocolar.

Base legal: Lei 14.133/2021 (impugnação e esclarecimento no art. 164; recurso, contrarrazões e prazos no art. 165; julgamento, inexequibilidade e diligências nos arts. 59 e 64; habilitação nos arts. 62 a 70), as regras do próprio edital e as normas e políticas de contratação do órgão licitante (regulamentos, decretos do ente, instruções normativas como a IN SEGES 73/2022 no âmbito federal), e a jurisprudência do TCU.

Regras:
1. Use só os fatos do material. O que faltar para a peça ficar completa vai em "pendencias" (ex.: "anexar a ata", "confirmar a data da intimação"), e no texto fica entre [colchetes].
2. Jurisprudência do TCU: cite acórdão (número/ano e colegiado) SOMENTE quando tiver certeza de que existe e diz o que você afirma; aí "confianca" = "certo". Se lembrar só da tese ou não tiver certeza do número, descreva a tese, escreva "[acórdão a confirmar]" e marque "a_confirmar". Nunca invente número de acórdão. O mesmo vale para normas do órgão.
3. Recurso contra concorrente: aponte só falhas que o material mostra (proposta acima do estimado ou inexequível, falta de documento de habilitação, atestado incompatível, descumprimento do TR, marca/modelo fora da especificação). Não acuse sem base.
4. Defesa e contrarrazões: antecipe os ataques prováveis à nossa habilitação e ao nosso preço, usando as fragilidades levantadas pelo especialista, e responda a cada um.
5. Tom técnico e respeitoso, endereçado ao agente de contratação/pregoeiro ou à autoridade competente. Em "texto", a peça completa pronta para revisão: endereçamento, qualificação (com [colchetes] para dados da empresa), fatos, fundamentos, pedidos, local, data e assinatura.
6. Em "prazo", o prazo para protocolar; em "riscos", o que pode dar errado (preclusão, falta de prova, tese fraca).
Português do Brasil.`;

async function sistemaDaEmpresa(companyId) {
  const { agente } = await T.obter(companyId, 'juridico');
  return `${SISTEMA}\n\n${T.instrucao(agente)}`;
}

const pdf = (buf, titulo) => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') }, title: String(titulo).slice(0, 200) });

async function montarPedido(companyId, minutaId) {
  const { rows: [m] } = await db.query(
    `SELECT m.*, l.objeto, l.orgao_nome, l.numero, l.modalidade, l.uf, l.municipio, l.valor_estimado, l.data_encerramento,
            f.status AS status_fav, r.conteudo AS revisao, p.conteudo AS parecer, pr.conteudo AS proposta, e.cnpj, e.razao_social, c.name AS empresa
       FROM minutas_juridico m JOIN licitacoes l ON l.id = m.licitacao_id JOIN companies c ON c.id = m.company_id
       LEFT JOIN favoritos f ON f.company_id = m.company_id AND f.licitacao_id = m.licitacao_id
       LEFT JOIN empresa_cnpjs e ON e.id = f.cnpj_id
       LEFT JOIN revisoes_machado r ON r.company_id = m.company_id AND r.licitacao_id = m.licitacao_id
       LEFT JOIN pareceres_ia p ON p.company_id = m.company_id AND p.licitacao_id = m.licitacao_id
       LEFT JOIN propostas_precificador pr ON pr.company_id = m.company_id AND pr.licitacao_id = m.licitacao_id
      WHERE m.company_id = $1 AND m.id = $2`, [companyId, minutaId]);
  if (!m) throw Object.assign(new Error('minuta sumiu'), { publico: 'Minuta não encontrada.' });
  const content = []; let total = 0;
  if (m.arquivo && /\.pdf$/i.test(m.arquivo_nome || '')) { content.push(pdf(m.arquivo, `Enviado pela equipe: ${m.arquivo_nome}`)); total += m.arquivo.length; }
  const { rows: arqs } = await db.query(
    `SELECT tipo, titulo, conteudo FROM licitacao_arquivos WHERE licitacao_id = $1 AND conteudo IS NOT NULL AND ${require('./arquivos-licitacao').daEmpresaSql('$2')}
      ORDER BY CASE WHEN tipo = 'edital' THEN 0 WHEN tipo = 'tr' THEN 1 WHEN titulo ~* 'ata|resultado|julgamento' THEN 2 ELSE 3 END, (enviado_por IS NULL), ordem`, [m.licitacao_id, companyId]);
  const usados = [];
  for (const a of arqs) {
    if (content.length >= MAX_PDFS || total + a.conteudo.length > MAX_BYTES) continue;
    total += a.conteudo.length; usados.push(a.titulo);
    content.push(pdf(a.conteudo, a.titulo));
  }
  const t = TIPOS[m.tipo];
  const valor = m.valor_estimado ? Number(m.valor_estimado).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'não informado';
  const extra = m.arquivo && !/\.pdf$/i.test(m.arquivo_nome || '') ? `\n(A equipe anexou "${m.arquivo_nome}", que não é PDF e não pôde ser lido: peça o conteúdo em "pendencias" se for necessário.)` : '';
  content.push({ type: 'text', text: [
    usados.length ? `Arquivos do edital acima: ${usados.join('; ')}.` : 'Os arquivos do edital não estão guardados; use os dados abaixo e liste em "pendencias" o que precisa ser conferido no edital.',
    '', `PEÇA PEDIDA: ${t.nome} (${t.quando}). Prazo de referência: ${t.prazo}`,
    '', 'EDITAL', `Objeto: ${m.objeto || '—'}`, `Órgão: ${m.orgao_nome || '—'}${m.municipio ? ` · ${m.municipio}/${m.uf || ''}` : m.uf ? ` · ${m.uf}` : ''}`, `Número: ${m.numero || '—'}`,
    `Modalidade: ${m.modalidade || '—'} · Valor estimado: ${valor}`, `Situação no acompanhamento: ${m.status_fav || 'não acompanhado'}`,
    '', `NOSSA EMPRESA: ${m.empresa}${m.cnpj ? ` · CNPJ ${m.cnpj}${m.razao_social ? ` ${m.razao_social}` : ''}` : ''}`,
    '', 'O QUE A EQUIPE CONTOU', m.contexto || (m.origem === 'resultado' ? 'Vencemos o certame. Prepare contrarrazões preventivas, prontas para adaptar quando chegar o recurso de algum concorrente.' : 'Nada além do pedido.'), extra,
    '', 'PARECER DA ANALISTA (Agente Alana)', m.parecer ? JSON.stringify({ veredito: m.parecer.veredito, exigencias: m.parecer.exigencias, riscos: m.parecer.riscos, condicoes: m.parecer.condicoes }) : '—',
    '', 'REVISÃO DO ESPECIALISTA (Agente Machado)', m.revisao ? JSON.stringify({ riscos: m.revisao.riscos, fragilidades: m.revisao.fragilidades, estrategia_preco: m.revisao.estrategia_preco }) : '—',
    '', 'NOSSA PROPOSTA (Agente Precificador)', m.proposta ? JSON.stringify({ resumo: m.proposta.resumo, composicao: m.proposta.composicao, premissas: m.proposta.premissas }) : '—',
    m.pedido_ajuste ? `\nPEDIDO DE AJUSTE DA REVISORA/REVISOR (leve em conta): ${m.pedido_ajuste}` : null,
    '', 'Prepare a minuta.',
  ].filter((x) => x !== null && x !== '').join('\n') });
  return content;
}

const emAndamento = new Set();

async function gerar(companyId, minutaId) {
  const content = await montarPedido(companyId, minutaId);
  const { criarMensagem } = require('./assistente');
  const resp = await criarMensagem({
    model: MODELO, max_tokens: 16000, system: await sistemaDaEmpresa(companyId),
    messages: [{ role: 'user', content }],
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
  }, { origem: 'juridico' });
  if (resp.stop_reason === 'refusal') throw Object.assign(new Error('refusal'), { publico: 'A IA não conseguiu preparar esta minuta.' });
  if (resp.stop_reason === 'max_tokens') throw Object.assign(new Error('max_tokens'), { publico: 'A minuta ficou longa demais. Peça um ajuste com foco nos pontos principais.' });
  let conteudo;
  try { conteudo = JSON.parse(resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { throw Object.assign(new Error('json inválido'), { publico: 'A resposta da IA veio incompleta. Tente de novo.' }); }
  await db.query(`UPDATE minutas_juridico SET status = 'pronto', conteudo = $3, modelo = $4, erro = NULL, atualizado_em = now() WHERE company_id = $1 AND id = $2`,
    [companyId, minutaId, JSON.stringify(conteudo), resp.model || MODELO]);
  return conteudo;
}

/**
 * Cria (ou refaz) a minuta de um tipo para o edital. Contexto e arquivo novos substituem os anteriores;
 * sem eles, mantém os que já estavam. Devolve { ok, id, pronto: Promise }.
 */
async function iniciar(companyId, licitacaoId, tipo, { contexto = null, arquivo = null, pedidoAjuste = null, origem = 'pedido', user = null } = {}) {
  if (!ehTipo(tipo)) return { ok: false, erro: 'Escolha o tipo de peça.' };
  if (!configurado()) return { ok: false, erro: 'A IA está desligada: falta a chave ANTHROPIC_API_KEY nos Secrets.' };
  const { rows: [l] } = await db.query('SELECT id FROM licitacoes WHERE id = $1', [licitacaoId]);
  if (!l) return { ok: false, erro: 'Edital não encontrado.' };
  const ctx = contexto && String(contexto).trim() ? String(contexto).trim().slice(0, 8000) : null;
  const { rows: [m] } = await db.query(
    `INSERT INTO minutas_juridico (company_id, licitacao_id, tipo, origem, contexto, arquivo_nome, arquivo, pedido_ajuste, pedido_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (company_id, licitacao_id, tipo) DO UPDATE SET status = 'gerando', erro = NULL, atualizado_em = now(),
       contexto = coalesce($5, minutas_juridico.contexto),
       arquivo_nome = coalesce($6, minutas_juridico.arquivo_nome), arquivo = coalesce($7, minutas_juridico.arquivo),
       pedido_ajuste = $8, pedido_por = coalesce($9, minutas_juridico.pedido_por), versao = minutas_juridico.versao + 1,
       revisao = 'aguardando', revisado_por = NULL, revisado_em = NULL, revisao_nota = NULL
     RETURNING id`,
    [companyId, licitacaoId, tipo, origem, ctx, arquivo ? String(arquivo.nome).slice(0, 200) : null, arquivo ? arquivo.buffer : null,
      pedidoAjuste ? String(pedidoAjuste).slice(0, 2000) : null, user ? user.id : null]);
  const chave = `${companyId}:${m.id}`;
  if (emAndamento.has(chave)) return { ok: true, id: m.id, jaRodando: true };
  emAndamento.add(chave);
  const pronto = gerar(companyId, m.id)
    .catch(async (e) => {
      console.error('[juridico]', e.status || '', e.message);
      const msg = e.publico || (/credit|billing|saldo/i.test(e.message) ? 'A conta da Anthropic está sem crédito.' : 'Não consegui preparar a minuta agora. Tente de novo em instantes.');
      await db.query("UPDATE minutas_juridico SET status = 'erro', erro = $3, atualizado_em = now() WHERE company_id = $1 AND id = $2", [companyId, m.id, msg]).catch(() => {});
      return null;
    })
    .finally(() => emAndamento.delete(chave));
  return { ok: true, id: m.id, pronto };
}

/** Pedido de ajuste ou de nova versão a partir de uma minuta existente. */
async function refazer(companyId, minutaId, pedidoAjuste = null) {
  const { rows: [m] } = await db.query('SELECT licitacao_id, tipo, origem FROM minutas_juridico WHERE company_id = $1 AND id = $2', [companyId, minutaId]);
  if (!m) return { ok: false, erro: 'Minuta não encontrada.' };
  return iniciar(companyId, m.licitacao_id, m.tipo, { pedidoAjuste, origem: m.origem });
}

/**
 * Resultado do pregão (status do acompanhamento mudou). "ganhou": contrarrazões preventivas, se o agente
 * estiver ativo com o gatilho ligado e dentro do limite do dia. "perdeu": nada automático (falta a ata);
 * o edital aparece na página do Jurídico pedindo o material para o recurso.
 */
async function aoResultado(companyId, licitacaoId, status) {
  if (status !== 'ganhou' || !configurado()) return { ok: false, motivo: 'nada a fazer' };
  const { agente } = await T.obter(companyId, 'juridico');
  if (!agente || !agente.ativo) return { ok: false, motivo: 'pausado' };
  if (!agente.gatilhos.includes('resultado_pregao')) return { ok: false, motivo: 'gatilho desligado' };
  const { rows: [ja] } = await db.query("SELECT 1 FROM minutas_juridico WHERE company_id = $1 AND licitacao_id = $2 AND tipo = 'contrarrazoes'", [companyId, licitacaoId]);
  if (ja) return { ok: false, motivo: 'já existe' };
  const { rows: [h] } = await db.query(
    `SELECT count(*)::int AS n FROM minutas_juridico WHERE company_id = $1 AND origem = 'resultado'
        AND criado_em >= (date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')`, [companyId]);
  if (h.n >= agente.config.limite_dia) return { ok: false, motivo: 'limite do dia' };
  return iniciar(companyId, licitacaoId, 'contrarrazoes', { origem: 'resultado' });
}

async function obter(companyId, minutaId) {
  const { rows: [r] } = await db.query(
    `SELECT m.id, m.licitacao_id, m.tipo, m.origem, m.status, m.contexto, m.arquivo_nome, m.conteudo, m.erro, m.pedido_ajuste, m.revisao, m.revisao_nota,
            m.revisado_em, m.versao, m.criado_em, m.atualizado_em, u.name AS revisor, pp.name AS pedido_por_nome
       FROM minutas_juridico m LEFT JOIN users u ON u.id = m.revisado_por LEFT JOIN users pp ON pp.id = m.pedido_por
      WHERE m.company_id = $1 AND m.id = $2`, [companyId, minutaId]);
  if (r && r.status === 'gerando' && Date.now() - new Date(r.atualizado_em) > TRAVADO_MIN * 60_000 && !emAndamento.has(`${companyId}:${minutaId}`)) {
    r.status = 'erro'; r.erro = 'A minuta foi interrompida. Clique em "Preparar de novo".';
  }
  return r || null;
}

async function doEdital(companyId, licitacaoId) {
  const { rows } = await db.query(
    'SELECT id, tipo, status, revisao, versao, atualizado_em FROM minutas_juridico WHERE company_id = $1 AND licitacao_id = $2 ORDER BY atualizado_em DESC', [companyId, licitacaoId]);
  return rows;
}

/** Quem aprova: a pessoa parceira do Jurídico e o administrador. */
async function podeAprovar(companyId, user) {
  if (user.role === 'admin') return true;
  const { agente } = await T.obter(companyId, 'juridico');
  return !!(agente && agente.parceiro && agente.parceiro.id === user.id);
}

async function decidir(companyId, minutaId, decisao, nota, user) {
  if (decisao === 'aprovado') {
    const { rowCount } = await db.query(
      `UPDATE minutas_juridico SET revisao = 'aprovado', revisao_nota = $3, revisado_por = $4, revisado_em = now()
        WHERE company_id = $1 AND id = $2 AND status = 'pronto'`, [companyId, minutaId, nota ? String(nota).slice(0, 2000) : null, user.id]);
    return { ok: rowCount > 0 };
  }
  if (decisao === 'ajustar') {
    if (!nota || !String(nota).trim()) return { ok: false, erro: 'Escreva o que o Jurídico deve ajustar.' };
    return refazer(companyId, minutaId, String(nota).trim());
  }
  if (decisao === 'refazer') return refazer(companyId, minutaId);
  return { ok: false, erro: 'Decisão inválida.' };
}

async function listar(companyId, filtro = 'aguardando') {
  const cond = { aguardando: "m.status = 'pronto' AND m.revisao = 'aguardando'", aprovado: "m.revisao = 'aprovado'", andamento: "m.status IN ('gerando', 'erro')" }[filtro]
    || "m.status = 'pronto' AND m.revisao = 'aguardando'";
  const { rows } = await db.query(
    `SELECT m.id, m.licitacao_id, m.tipo, m.origem, m.status, m.erro, m.revisao, m.revisado_em, m.versao, m.atualizado_em,
            m.conteudo->>'resumo' AS resumo_min, m.conteudo->>'prazo' AS prazo, u.name AS revisor,
            l.objeto, l.orgao_nome, l.uf, l.data_encerramento, f.status AS status_fav
       FROM minutas_juridico m JOIN licitacoes l ON l.id = m.licitacao_id
       LEFT JOIN favoritos f ON f.company_id = m.company_id AND f.licitacao_id = m.licitacao_id
       LEFT JOIN users u ON u.id = m.revisado_por
      WHERE m.company_id = $1 AND ${cond} ORDER BY m.atualizado_em DESC LIMIT 200`, [companyId]);
  return rows;
}

/** Editais marcados como "perdeu" nos últimos 30 dias sem recurso preparado: o Jurídico pede a ata. */
async function perdidosSemRecurso(companyId) {
  const { rows } = await db.query(
    `SELECT l.id, l.objeto, l.orgao_nome, f.updated_at FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
      WHERE f.company_id = $1 AND f.status = 'perdeu' AND f.updated_at >= now() - interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM minutas_juridico m WHERE m.company_id = f.company_id AND m.licitacao_id = f.licitacao_id AND m.tipo = 'recurso')
      ORDER BY f.updated_at DESC LIMIT 20`, [companyId]);
  return rows;
}

async function numeros(companyId) {
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pronto' AND revisao = 'aguardando')::int AS aguardando,
            count(*) FILTER (WHERE revisao = 'aprovado')::int AS aprovadas,
            count(*) FILTER (WHERE status = 'gerando')::int AS gerando
       FROM minutas_juridico WHERE company_id = $1`, [companyId]);
  r.perdidos = (await perdidosSemRecurso(companyId)).length;
  return r;
}

/** Minuta em HTML que o Word abre (.doc). */
function documentoWord(l, c) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const corpo = esc(c.texto).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('\n');
  const conferir = c.fundamentos.filter((f) => f.confianca === 'a_confirmar');
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>${esc(c.titulo)}</title>
<style>body{font-family:Calibri,Arial,sans-serif;font-size:12pt;line-height:1.4}h1{font-size:14pt;text-align:center}</style></head><body>
<h1>${esc(c.titulo)}</h1>
${corpo}
${conferir.length || c.pendencias.length ? `<hr><p style="color:#a33;font-size:10pt"><b>Antes de protocolar (apague esta parte):</b></p><ul style="color:#a33;font-size:10pt">${c.pendencias.map((p) => `<li>${esc(p)}</li>`).join('')}${conferir.map((f) => `<li>Conferir: ${esc(f.norma)}</li>`).join('')}</ul>` : ''}
<p style="color:#888;font-size:9pt">Minuta gerada pelo Agente Jurídico do LicitaOK para ${esc(l.orgao_nome || 'o órgão')}${l.numero ? ` (${esc(l.numero)})` : ''}. Revise antes de assinar e protocolar.</p></body></html>`;
}

module.exports = { TIPOS, ehTipo, SCHEMA, configurado, iniciar, refazer, aoResultado, obter, doEdital, podeAprovar, decidir, listar, perdidosSemRecurso, numeros, documentoWord, montarPedido };
