'use strict';
/**
 * Busca em lote, com a IA, a sigla pela qual cada órgão é conhecido no mercado (orgaos.sigla), para TODOS os
 * órgãos cadastrados — não só os da lista fixa de src/siglas-orgaos.js.
 *
 * - Pega os órgãos ainda sem sigla (os com editais acompanhados e com mais licitações primeiro), manda até
 *   LOTE de uma vez para a IA (nome + cidade/UF de uma licitação dele) e grava a resposta com sigla_fonte = 'ia'.
 * - Órgão para o qual a IA não conhece sigla fica marcado (sigla_ia_em) e só é perguntado de novo depois de 60 dias.
 * - Roda a cada sincronização (até POR_SYNC órgãos) e pelo botão "Buscar siglas com a IA" em Plataforma > Órgãos.
 * - Sem ANTHROPIC_API_KEY não faz nada: valem a lista fixa, as regras e a sigla escrita no nome do órgão.
 * - Nunca troca uma sigla já gravada (lista, nome, IA ou manual).
 */
const db = require('./db');

const MODELO = require('./ia-modelos').modelo('apelido');
const LOTE = 50;
const POR_SYNC = 200;
const configurado = () => !!process.env.ANTHROPIC_API_KEY;

const SISTEMA = [
  'Você conhece os órgãos e empresas públicas do Brasil. Para cada órgão da lista, diga a SIGLA pela qual ele é conhecido no mercado de licitações.',
  'Exemplos: Companhia de Saneamento Ambiental do Distrito Federal = CAESB; Advocacia Geral da União = AGU; Agência Nacional do Cinema = ANCINE;',
  'Instituto de Gestão Previdenciária do Estado do Pará = IGEPPS; Empresa de Assistência Técnica e Extensão Rural do DF = EMATER; Instituto Chico Mendes = ICMBio;',
  'Secretaria de Estado da Saúde (com UF CE) = SESA; Fundo Municipal de Saúde de Morrinhos = FMS Morrinhos.',
  'Município, prefeitura, câmara municipal e ministério NÃO viram sigla: responda null para eles (Ministério Público sim: MPF, MPSP).',
  'Use a cidade/UF informada para desambiguar órgãos de nome genérico. Use a grafia usual (ICMBio, Embrapa, Fiocruz).',
  'Se não houver sigla conhecida nem razoável, responda null para aquele órgão. Não invente siglas longas: até 15 caracteres.',
  'Responda SOMENTE com um JSON: [{"id": <id>, "sigla": "SIGLA" ou null}, ...], um item para cada órgão da lista, sem texto antes ou depois.',
].join('\n');

/** Uma sigla aceitável: curta, uma ou duas palavras, com letra maiúscula. */
function valida(s) {
  if (typeof s !== 'string') return null;
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t || t.length > 15 || t.split(' ').length > 3 || !/[A-ZÀ-Ý]/.test(t) || /^null$/i.test(t)) return null;
  return t;
}

async function pedir(lote) {
  const assistente = require('./assistente');
  const linhas = lote.map((o, i) => `${i + 1}. ${o.nome}${o.local ? ` (${o.local})` : ''}`).join('\n');
  const r = await assistente.criarMensagem({
    model: MODELO, max_tokens: 4000, system: SISTEMA,
    messages: [{ role: 'user', content: `Órgãos (id. nome (cidade/UF)):\n${linhas}` }],
  }, { origem: 'siglas' });
  const texto = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const m = texto.match(/\[[\s\S]*\]/);
  if (!m) throw new Error('resposta da IA sem JSON');
  const itens = JSON.parse(m[0]);
  const porId = new Map();
  for (const it of Array.isArray(itens) ? itens : []) porId.set(Number(it.id), valida(it.sigla));
  return lote.map((o, i) => porId.get(i + 1) || null);
}

/**
 * Preenche a sigla de até `limite` órgãos sem sigla. Devolve { perguntados, preenchidos } (ou { desligada: true }).
 */
async function preencher({ limite = POR_SYNC, log = () => {} } = {}) {
  if (!configurado()) return { desligada: true };
  const { rows } = await db.query(
    `SELECT o.cnpj, o.nome,
            (SELECT concat_ws('/', nullif(l.municipio, ''), nullif(l.uf, '')) FROM licitacoes l WHERE l.orgao_cnpj = o.cnpj LIMIT 1) AS local
       FROM orgaos o
      WHERE o.sigla IS NULL AND coalesce(o.nome, '') <> ''
        AND (o.nome !~* '^(munic[ií]pio|prefeitura|c[aâ]mara municipal|minist[eé]rio) ' OR o.nome ~* '^minist[eé]rio p[uú]blico')  -- esses usam "Mun. de X" (apelido.nomeLocal), não sigla
        AND (o.sigla_ia_em IS NULL OR o.sigla_ia_em < now() - interval '60 days')
      ORDER BY EXISTS (SELECT 1 FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id WHERE l.orgao_cnpj = o.cnpj) DESC,
               (SELECT count(*) FROM licitacoes l WHERE l.orgao_cnpj = o.cnpj) DESC, o.cnpj
      LIMIT $1`, [limite]);
  let preenchidos = 0;
  let erro = null;
  for (let i = 0; i < rows.length; i += LOTE) {
    const lote = rows.slice(i, i + LOTE);
    let siglas;
    try { siglas = await pedir(lote); } catch (e) { erro = e.message; log(`[siglas] IA falhou: ${e.message}`); break; }
    for (let k = 0; k < lote.length; k++) {
      const s = siglas[k];
      const { rowCount } = await db.query(
        `UPDATE orgaos SET sigla_ia_em = now(), sigla = coalesce(sigla, $2), sigla_fonte = CASE WHEN sigla IS NULL AND $2::text IS NOT NULL THEN 'ia' ELSE sigla_fonte END
          WHERE cnpj = $1`, [lote[k].cnpj, s]);
      if (rowCount && s) preenchidos++;
    }
  }
  if (rows.length) log(`[siglas] ${preenchidos} de ${rows.length} órgão(s) ganharam sigla pela IA`);
  return { perguntados: rows.length, preenchidos, erro };
}

/** Quantos órgãos ainda estão sem sigla (para a tela). */
async function pendentes() {
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE sigla IS NULL)::int AS sem, count(*) FILTER (WHERE sigla IS NULL AND sigla_ia_em IS NULL)::int AS nao_perguntados FROM orgaos`);
  return r;
}

let rodandoTudo = null;
/** Todos os órgãos sem sigla, em segundo plano (botão em Plataforma > Órgãos). */
function preencherTodos(log = console.log) {
  if (rodandoTudo) return false;
  rodandoTudo = (async () => {
    for (;;) {
      const r = await preencher({ limite: 500, log });
      if (r.desligada || r.erro || !r.perguntados) break;
    }
  })().catch((e) => log(`[siglas] ${e.message}`)).finally(() => { rodandoTudo = null; });
  return true;
}
const emAndamento = () => !!rodandoTudo;

module.exports = { preencher, preencherTodos, emAndamento, pendentes, configurado, _valida: valida };
