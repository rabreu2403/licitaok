'use strict';
/**
 * Agente Precificador (Time de Licitação): monta a planilha de preços e a proposta comercial do edital.
 *
 * Começa quando a estratégia do Agente Machado é aprovada num edital ACOMPANHADO (a proposta só faz sentido
 * para o que a empresa vai disputar). Lê o Edital, o Termo de Referência e os anexos guardados (planilha de
 * custos, modelo de proposta), a estratégia do Machado e os itens/custos já lançados na etapa Precificação.
 * O resultado é um rascunho: quem aprova é o Gestor do Bid do edital (ou a pessoa parceira escolhida), e só
 * com a aprovação os preços vão para a etapa Precificação do fluxo (campos vazios; nada que a equipe já
 * escreveu é sobrescrito). A proposta comercial sai em documento Word para revisar e assinar.
 *
 *   PRECIFICADOR_INTERVALO_MIN  minutos entre rodadas (padrão 20; 0 desliga)
 */
const db = require('./db');
const T = require('./time-licitacao');

const INTERVALO_MIN = (() => { const n = parseInt(process.env.PRECIFICADOR_INTERVALO_MIN, 10); return Number.isNaN(n) ? 20 : n; })();
const MODELO = require('./ia-modelos').modelo('precificador');
const MAX_PDFS = 5;
const MAX_BYTES = 20 * 1024 * 1024;
const TRAVADO_MIN = 20;
const configurado = () => !!process.env.ANTHROPIC_API_KEY;

const str = { type: 'string' };
const num = { anyOf: [{ type: 'number' }, { type: 'null' }] };
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['resumo', 'itens', 'composicao', 'premissas', 'alertas', 'proposta', 'base'],
  properties: {
    resumo: str,
    itens: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['numero', 'descricao', 'unidade', 'quantidade', 'valor_referencia', 'custo_unitario', 'preco_unitario', 'preco_minimo', 'observacao'],
      properties: { numero: str, descricao: str, unidade: str, quantidade: { type: 'number' }, valor_referencia: num, custo_unitario: num, preco_unitario: { type: 'number' }, preco_minimo: num, observacao: str } } },
    composicao: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['componente', 'valor', 'observacao'], properties: { componente: str, valor: str, observacao: str } } },
    premissas: { type: 'array', items: str },
    alertas: { type: 'array', items: str },
    proposta: { type: 'object', additionalProperties: false, required: ['titulo', 'secoes'],
      properties: { titulo: str, secoes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['titulo', 'texto'], properties: { titulo: str, texto: str } } } } },
    base: str,
  },
};

const SISTEMA = `Você é o precificador de propostas de uma empresa que disputa licitações públicas no Brasil (Lei 14.133/2021).

Com o Edital, o Termo de Referência, os anexos (planilha de custos, modelo de proposta), a estratégia de preço aprovada pelo especialista e os custos já lançados pela equipe, você:
1. Lista os itens/lotes exatamente como o edital pede (número, descrição resumida, unidade, quantidade, valor de referência unitário quando o edital informar).
2. Propõe o preço unitário de cada item seguindo a estratégia aprovada (faixa em relação ao estimado), e um preço mínimo (o menor que a empresa deveria aceitar na disputa), sem ficar inexequível. Use o custo informado pela equipe quando houver; quando não houver, deixe "custo_unitario" null e diga em "alertas" que o custo precisa ser confirmado.
3. Em "composicao", mostre a composição de custos que o edital exige (para serviços com mão de obra: salário pela convenção coletiva, encargos, benefícios, insumos, custos indiretos, tributos e lucro; para bens: custo, frete, tributos, margem). Use valores do material ou percentuais típicos claramente marcados como estimativa.
4. Em "premissas", o que você assumiu. Em "alertas", o que pode desclassificar a proposta (preço acima do estimado, inexequibilidade, falta de planilha exigida, validade da proposta, marca/modelo, declarações).
5. Escreve a PROPOSTA COMERCIAL seguindo o modelo do edital quando houver (anexo "modelo de proposta"); senão, com as seções usuais: identificação da empresa, objeto, itens e preços (descreva em texto; a tabela de itens é gerada à parte), valor global por extenso, validade da proposta, prazo de entrega/execução, condições de pagamento, declarações exigidas pelo edital, local, data e assinatura. Use [colchetes] para o que a empresa precisa preencher.

Regras: português do Brasil; use só o que está no material; valores em reais como número (sem "R$"); até 80 itens; não invente exigências.`;

async function sistemaDaEmpresa(companyId) {
  const { agente } = await T.obter(companyId, 'precificador');
  return `${SISTEMA}\n\n${T.instrucao(agente)}`;
}

async function montarPedido(companyId, licitacaoId, pedidoAjuste) {
  const { rows: [l] } = await db.query(
    `SELECT l.*, r.conteudo AS revisao, p.conteudo AS parecer, e.cnpj, e.razao_social, e.municipio AS cnpj_municipio, e.uf AS cnpj_uf
       FROM licitacoes l JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = $1
       LEFT JOIN revisoes_machado r ON r.licitacao_id = l.id AND r.company_id = $1
       LEFT JOIN pareceres_ia p ON p.licitacao_id = l.id AND p.company_id = $1
       LEFT JOIN empresa_cnpjs e ON e.id = f.cnpj_id
      WHERE l.id = $2`, [companyId, licitacaoId]);
  if (!l) throw Object.assign(new Error('não acompanhado'), { publico: 'O Precificador trabalha só em editais acompanhados.' });
  const { rows: arqs } = await db.query(
    `SELECT tipo, titulo, conteudo FROM licitacao_arquivos WHERE licitacao_id = $1 AND conteudo IS NOT NULL AND ${require('./arquivos-licitacao').daEmpresaSql('$2')}
      ORDER BY CASE WHEN titulo ~* 'proposta|planilha|custo|pre[cç]o' THEN 0 WHEN tipo = 'tr' THEN 1 WHEN tipo = 'edital' THEN 2 ELSE 3 END, (enviado_por IS NULL), ordem`, [licitacaoId, companyId]);
  const content = []; let total = 0;
  for (const a of arqs) {
    if (content.length >= MAX_PDFS || total + a.conteudo.length > MAX_BYTES) continue;
    total += a.conteudo.length;
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.conteudo.toString('base64') }, title: String(a.titulo).slice(0, 200) });
  }
  const { rows: itens } = await db.query('SELECT numero, descricao, unidade, quantidade, valor_referencia, custo FROM precos_itens WHERE company_id = $1 AND licitacao_id = $2 ORDER BY ordem, id', [companyId, licitacaoId]);
  const { rows: [emp] } = await db.query('SELECT name FROM companies WHERE id = $1', [companyId]);
  const valor = l.valor_estimado ? Number(l.valor_estimado).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'não informado';
  content.push({ type: 'text', text: [
    content.length ? `Acima estão ${content.length} arquivo(s) do edital: ${arqs.slice(0, content.length).map((a) => a.titulo).join('; ')}.` : 'Os arquivos do edital não estão guardados; use os dados abaixo e avise em "alertas".',
    '', 'EDITAL', `Objeto: ${l.objeto || '—'}`, `Órgão: ${l.orgao_nome || '—'}`, `Número: ${l.numero || '—'}`,
    `Modalidade: ${l.modalidade || '—'}${l.modo_disputa ? ` · Disputa: ${l.modo_disputa}` : ''}`, `Valor estimado: ${valor}`,
    '', `EMPRESA: ${emp ? emp.name : '—'}${l.cnpj ? ` · CNPJ ${l.cnpj}${l.razao_social ? ` ${l.razao_social}` : ''} (${[l.cnpj_municipio, l.cnpj_uf].filter(Boolean).join('/')})` : ''}`,
    '', 'ESTRATÉGIA APROVADA (Agente Machado)', l.revisao ? JSON.stringify({ estrategia_preco: l.revisao.estrategia_preco, riscos: l.revisao.riscos }) : 'Sem revisão do especialista: use uma postura equilibrada e avise em "alertas".',
    '', 'CONDIÇÕES DO PARECER', l.parecer ? JSON.stringify({ condicoes: l.parecer.condicoes, itens_tecnicos: l.parecer.itens_tecnicos, prazos: l.parecer.prazos }) : '—',
    '', 'ITENS E CUSTOS JÁ LANÇADOS PELA EQUIPE', itens.length ? JSON.stringify(itens) : 'nenhum',
    pedidoAjuste ? `\nPEDIDO DE AJUSTE DO GESTOR DO BID (leve em conta): ${pedidoAjuste}` : null,
    '', 'Monte a planilha e a proposta comercial.',
  ].filter((x) => x !== null).join('\n') });
  return content;
}

const emAndamento = new Set();

async function gerar(companyId, licitacaoId) {
  const { rows: [r] } = await db.query('SELECT pedido_ajuste FROM propostas_precificador WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
  const content = await montarPedido(companyId, licitacaoId, r && r.pedido_ajuste);
  const { criarMensagem } = require('./assistente');
  const resp = await criarMensagem({
    model: MODELO, max_tokens: 16000, system: await sistemaDaEmpresa(companyId),
    messages: [{ role: 'user', content }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
  }, { origem: 'precificador' });
  if (resp.stop_reason === 'refusal') throw Object.assign(new Error('refusal'), { publico: 'A IA não conseguiu precificar este edital.' });
  if (resp.stop_reason === 'max_tokens') throw Object.assign(new Error('max_tokens'), { publico: 'A proposta ficou longa demais (muitos itens). Peça um ajuste por lote.' });
  let conteudo;
  try { conteudo = JSON.parse(resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { throw Object.assign(new Error('json inválido'), { publico: 'A resposta da IA veio incompleta. Tente de novo.' }); }
  await db.query(`UPDATE propostas_precificador SET status = 'pronto', conteudo = $3, modelo = $4, erro = NULL, atualizado_em = now()
                   WHERE company_id = $1 AND licitacao_id = $2`, [companyId, licitacaoId, JSON.stringify(conteudo), resp.model || MODELO]);
  return conteudo;
}

async function iniciar(companyId, licitacaoId, { pedidoAjuste = null } = {}) {
  if (!configurado()) return { ok: false, erro: 'A IA está desligada: falta a chave ANTHROPIC_API_KEY nos Secrets.' };
  const chave = `${companyId}:${licitacaoId}`;
  if (emAndamento.has(chave)) return { ok: true, jaRodando: true };
  const { rows: [f] } = await db.query('SELECT 1 FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
  if (!f) return { ok: false, erro: 'Acompanhe o edital antes: o Precificador trabalha só em editais acompanhados.' };
  emAndamento.add(chave);
  await db.query(
    `INSERT INTO propostas_precificador (company_id, licitacao_id, status, pedido_ajuste) VALUES ($1, $2, 'gerando', $3)
     ON CONFLICT (company_id, licitacao_id) DO UPDATE SET status = 'gerando', erro = NULL, atualizado_em = now(),
       pedido_ajuste = coalesce($3, propostas_precificador.pedido_ajuste), versao = propostas_precificador.versao + 1,
       revisao = 'aguardando', revisado_por = NULL, revisado_em = NULL`,
    [companyId, licitacaoId, pedidoAjuste ? String(pedidoAjuste).slice(0, 2000) : null]);
  const pronto = gerar(companyId, licitacaoId)
    .catch(async (e) => {
      console.error('[precificador]', e.status || '', e.message);
      const msg = e.publico || (/credit|billing|saldo/i.test(e.message) ? 'A conta da Anthropic está sem crédito.' : 'Não consegui precificar agora. Tente de novo em instantes.');
      await db.query("UPDATE propostas_precificador SET status = 'erro', erro = $3, atualizado_em = now() WHERE company_id = $1 AND licitacao_id = $2", [companyId, licitacaoId, msg]).catch(() => {});
      return null;
    })
    .finally(() => emAndamento.delete(chave));
  return { ok: true, pronto };
}

/** Editais acompanhados com a estratégia do Machado aprovada e ainda sem proposta. */
async function candidatos(companyId, limite) {
  const { rows } = await db.query(
    `SELECT r.licitacao_id FROM revisoes_machado r
       JOIN favoritos f ON f.company_id = r.company_id AND f.licitacao_id = r.licitacao_id
       JOIN licitacoes l ON l.id = r.licitacao_id
      WHERE r.company_id = $1 AND r.revisao = 'aprovado' AND f.status NOT IN ('ganhou', 'perdeu', 'descartada')
        AND (l.data_encerramento IS NULL OR l.data_encerramento >= now())
        AND NOT EXISTS (SELECT 1 FROM propostas_precificador p WHERE p.company_id = r.company_id AND p.licitacao_id = r.licitacao_id)
      ORDER BY l.data_encerramento ASC NULLS LAST LIMIT $2`, [companyId, limite]);
  return rows.map((r) => r.licitacao_id);
}

async function rodarEmpresa(companyId, { maximo = Infinity } = {}) {
  if (!configurado()) return { feitos: 0, motivo: 'sem chave da Anthropic' };
  const { agente } = await T.obter(companyId, 'precificador');
  if (!agente || !agente.ativo) return { feitos: 0, motivo: 'pausado' };
  if (!agente.gatilhos.includes('estrategia_aprovada')) return { feitos: 0, motivo: 'gatilho desligado' };
  const { rows: [h] } = await db.query(
    `SELECT count(*)::int AS n FROM propostas_precificador WHERE company_id = $1
        AND criado_em >= (date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')`, [companyId]);
  const resta = Math.min(maximo, agente.config.limite_dia - h.n);
  if (resta <= 0) return { feitos: 0, motivo: 'limite do dia' };
  let feitos = 0;
  for (const id of await candidatos(companyId, resta)) {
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
      `SELECT DISTINCT r.company_id AS id FROM revisoes_machado r WHERE r.revisao = 'aprovado'
          AND EXISTS (SELECT 1 FROM agentes_time a WHERE a.company_id = r.company_id AND a.codigo = 'precificador' AND a.ativo)`);
    for (const { id } of rows) {
      try {
        const r = await rodarEmpresa(id, { maximo: 3 });
        if (r.feitos) console.log(`[precificador] empresa ${id}: ${r.feitos} proposta(s) pronta(s)`);
      } catch (e) { console.error(`[precificador] empresa ${id}:`, e.message); }
    }
  } finally { rodando = false; }
}

function iniciarAgenda() {
  if (!INTERVALO_MIN) return;
  setTimeout(() => { rodada().catch((e) => console.error('[precificador]', e.message)); }, 7 * 60_000).unref();
  setInterval(() => { rodada().catch((e) => console.error('[precificador]', e.message)); }, INTERVALO_MIN * 60_000).unref();
}

async function obter(companyId, licitacaoId) {
  const { rows: [r] } = await db.query(
    `SELECT p.*, u.name AS revisor FROM propostas_precificador p LEFT JOIN users u ON u.id = p.revisado_por WHERE p.company_id = $1 AND p.licitacao_id = $2`,
    [companyId, licitacaoId]);
  if (r && r.status === 'gerando' && Date.now() - new Date(r.atualizado_em) > TRAVADO_MIN * 60_000 && !emAndamento.has(`${companyId}:${licitacaoId}`)) {
    r.status = 'erro'; r.erro = 'A proposta foi interrompida. Clique em "Precificar de novo".';
  }
  return r || null;
}

/** Quem aprova: a pessoa parceira escolhida; com "Gestor do Bid", o gerente do edital; sempre também o admin. */
async function podeAprovar(companyId, licitacaoId, user) {
  if (user.role === 'admin') return true;
  const { agente } = await T.obter(companyId, 'precificador');
  if (agente.parceiro) return agente.parceiro.id === user.id;
  if (agente.parceiroGestorBid) {
    const { rows: [f] } = await db.query('SELECT gerente_id FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
    return !!(f && f.gerente_id === user.id);
  }
  return false;
}

/** Leva os preços aprovados para a etapa Precificação: cria os itens que não existem e preenche só campos vazios. */
async function aplicar(companyId, licitacaoId) {
  const p = await obter(companyId, licitacaoId);
  if (!p || p.status !== 'pronto' || p.revisao !== 'aprovado') return { ok: false, erro: 'Aprove a proposta antes.' };
  const P = require('./processo');
  await P.garantirFluxo(companyId, licitacaoId);
  return db.tx(async (q) => {
    const { rows: atuais } = await q.query('SELECT id, numero, descricao FROM precos_itens WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
    const { sem } = require('./sources/text');
    let criados = 0; let atualizados = 0;
    for (const [i, it] of p.conteudo.itens.entries()) {
      const ex = atuais.find((a) => (it.numero && a.numero && String(a.numero).trim() === String(it.numero).trim()) || sem(a.descricao) === sem(it.descricao));
      if (ex) {
        const { rowCount } = await q.query(
          `UPDATE precos_itens SET custo = coalesce(custo, $3), preco_bom = coalesce(preco_bom, $4), preco_minimo = coalesce(preco_minimo, $5),
                  valor_referencia = coalesce(valor_referencia, $6)
            WHERE id = $1 AND company_id = $2 AND (custo IS NULL OR preco_bom IS NULL OR preco_minimo IS NULL OR valor_referencia IS NULL)`,
          [ex.id, companyId, it.custo_unitario, it.preco_unitario, it.preco_minimo, it.valor_referencia]);
        atualizados += rowCount;
      } else {
        await q.query(
          `INSERT INTO precos_itens (company_id, licitacao_id, numero, descricao, unidade, quantidade, valor_referencia, custo, preco_bom, preco_minimo, observacao, ordem)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [companyId, licitacaoId, it.numero || null, String(it.descricao).slice(0, 2000), it.unidade || null, it.quantidade || 1, it.valor_referencia, it.custo_unitario,
            it.preco_unitario, it.preco_minimo, it.observacao ? `Precificador: ${it.observacao}`.slice(0, 2000) : null, 1000 + i]);
        criados += 1;
      }
    }
    await q.query('UPDATE propostas_precificador SET aplicado_em = now() WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
    return { ok: true, criados, atualizados };
  });
}

async function decidir(companyId, licitacaoId, decisao, nota, user) {
  if (decisao === 'aprovado') {
    const { rowCount } = await db.query(
      `UPDATE propostas_precificador SET revisao = 'aprovado', revisao_nota = $3, revisado_por = $4, revisado_em = now()
        WHERE company_id = $1 AND licitacao_id = $2 AND status = 'pronto'`, [companyId, licitacaoId, nota ? String(nota).slice(0, 2000) : null, user.id]);
    return { ok: rowCount > 0 };
  }
  if (decisao === 'ajustar') {
    if (!nota || !String(nota).trim()) return { ok: false, erro: 'Escreva o que o Precificador deve ajustar.' };
    return iniciar(companyId, licitacaoId, { pedidoAjuste: String(nota).trim() });
  }
  return { ok: false, erro: 'Decisão inválida.' };
}

async function listar(companyId, filtro = 'aguardando') {
  const cond = { aguardando: "p.status = 'pronto' AND p.revisao = 'aguardando'", aprovado: "p.revisao = 'aprovado'", andamento: "p.status IN ('gerando', 'erro')" }[filtro]
    || "p.status = 'pronto' AND p.revisao = 'aguardando'";
  const { rows } = await db.query(
    `SELECT p.licitacao_id, p.status, p.erro, p.revisao, p.revisado_em, p.aplicado_em, p.versao, p.conteudo->>'resumo' AS resumo_prop,
            jsonb_array_length(coalesce(p.conteudo->'itens', '[]')) AS n_itens, u.name AS revisor, g.name AS gestor,
            l.objeto, l.orgao_nome, l.uf, l.data_encerramento, l.valor_estimado
       FROM propostas_precificador p JOIN licitacoes l ON l.id = p.licitacao_id
       LEFT JOIN favoritos f ON f.company_id = p.company_id AND f.licitacao_id = p.licitacao_id
       LEFT JOIN users g ON g.id = f.gerente_id LEFT JOIN users u ON u.id = p.revisado_por
      WHERE p.company_id = $1 AND ${cond} ORDER BY l.data_encerramento ASC NULLS LAST LIMIT 200`, [companyId]);
  return rows;
}

async function numeros(companyId) {
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pronto' AND revisao = 'aguardando')::int AS aguardando,
            count(*) FILTER (WHERE revisao = 'aprovado')::int AS aprovadas,
            count(*) FILTER (WHERE status = 'gerando')::int AS gerando
       FROM propostas_precificador WHERE company_id = $1`, [companyId]);
  return r;
}

const brl = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
/** Proposta comercial em HTML que o Word abre (.doc). */
function documentoWord(l, c) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const total = c.itens.reduce((s, i) => s + (Number(i.preco_unitario) || 0) * (Number(i.quantidade) || 0), 0);
  const tabela = `<table border="1" cellspacing="0" cellpadding="4" style="border-collapse:collapse;width:100%;font-size:10pt">
<tr style="background:#e8efe9"><th>Item</th><th>Descrição</th><th>Unid.</th><th>Qtd.</th><th>Preço unitário</th><th>Preço total</th></tr>
${c.itens.map((i) => `<tr><td>${esc(i.numero)}</td><td>${esc(i.descricao)}</td><td>${esc(i.unidade)}</td><td style="text-align:right">${esc(Number(i.quantidade).toLocaleString('pt-BR'))}</td><td style="text-align:right">${brl(i.preco_unitario)}</td><td style="text-align:right">${brl((Number(i.preco_unitario) || 0) * (Number(i.quantidade) || 0))}</td></tr>`).join('\n')}
<tr><td colspan="5" style="text-align:right"><b>Valor global</b></td><td style="text-align:right"><b>${brl(total)}</b></td></tr></table>`;
  const secoes = c.proposta.secoes.map((s) => `<h2 style="font-size:12pt">${esc(s.titulo)}</h2>${esc(s.texto).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('')}`).join('\n');
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>${esc(c.proposta.titulo)}</title>
<style>body{font-family:Calibri,Arial,sans-serif;font-size:11pt}h1{font-size:14pt}</style></head><body>
<h1>${esc(c.proposta.titulo)}</h1><p><i>${esc(l.orgao_nome || '')}${l.numero ? ` · ${esc(l.numero)}` : ''}</i></p>
${secoes}<h2 style="font-size:12pt">Planilha de preços</h2>${tabela}
<p style="color:#888;font-size:9pt">Rascunho gerado pelo Agente Precificador do LicitaOK. Revise antes de assinar e enviar.</p></body></html>`;
}

module.exports = { SCHEMA, configurado, iniciar, iniciarAgenda, rodada, rodarEmpresa, candidatos, obter, podeAprovar, aplicar, decidir, listar, numeros, documentoWord, montarPedido };
