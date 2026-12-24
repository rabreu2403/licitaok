'use strict';
/**
 * Catálogo de Materiais (CATMAT) e Serviços (CATSER) do Governo Federal
 * (https://catalogo.compras.gov.br/cnbs-web/busca), importado da API de Dados Abertos do Compras.gov.br.
 *
 * - importar(): baixa classes e PDMs de material e itens de serviço para a tabela `catalogo`.
 * - sugerir(cnpjId): lê o site da empresa + CNAEs do CNPJ e sugere as categorias mais próximas.
 */
const db = require('./db');
const { getJson, getText, sleep, pick } = require('./sources/http');
const { stripHtml, sem, removerBlocos } = require('./sources/text');
const { tokens, prefixQuery } = require('./aderencia');

const BASE = 'https://dadosabertos.compras.gov.br';
const ENDPOINTS = {
  classeMaterial: '/modulo-material/2_consultarClasseMaterial',
  pdmMaterial: '/modulo-material/3_consultarPdmMaterial',
  classeServico: '/modulo-servico/4_consultarClasseServico',
  itemServico: '/modulo-servico/6_consultarItemServico',
};

async function* paginas(path, log) {
  for (let pagina = 1; pagina <= 500; pagina++) {
    const data = await getJson(`${BASE}${path}?pagina=${pagina}&tamanhoPagina=500`, { retries: 3, timeoutMs: 60000 });
    const itens = (data && (data.resultado || data.data)) || [];
    if (!itens.length) return;
    if (pagina === 1) log(`  [catalogo] ${path}: ${data.totalRegistros ?? '?'} registros`);
    yield itens;
    if (!data.paginasRestantes && pagina >= (data.totalPaginas || 0)) return;
    await sleep(300);
  }
}

async function gravar(lote) {
  await db.tx(async (c) => {
    for (const r of lote) {
      if (!r.codigo || !r.nome) continue;
      await c.query(
        `INSERT INTO catalogo (tipo, codigo, nome, classe, grupo) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tipo, codigo) DO UPDATE SET nome = EXCLUDED.nome, classe = EXCLUDED.classe, grupo = EXCLUDED.grupo`,
        [r.tipo, String(r.codigo), r.nome, r.classe || null, r.grupo || null]);
    }
  });
  return lote.length;
}

async function importar({ log = console.log } = {}) {
  let total = 0;
  // Materiais: classes (para obter nome da classe/grupo) e PDMs (padrão descritivo de material).
  const classesMat = new Map();
  for await (const lote of paginas(ENDPOINTS.classeMaterial, log)) {
    for (const r of lote) classesMat.set(String(pick(r, 'codigoClasse')), { classe: pick(r, 'nomeClasse'), grupo: pick(r, 'nomeGrupo') });
  }
  for await (const lote of paginas(ENDPOINTS.pdmMaterial, log)) {
    total += await gravar(lote.map((r) => {
      const cl = classesMat.get(String(pick(r, 'codigoClasse'))) || {};
      return {
        tipo: 'material', codigo: `PDM-${pick(r, 'codigoPdm')}`, nome: pick(r, 'nomePdm'),
        classe: pick(r, 'nomeClasse') || cl.classe, grupo: pick(r, 'nomeGrupo') || cl.grupo,
      };
    }));
  }
  // Classes de material também entram como categorias (mais amplas).
  total += await gravar([...classesMat.entries()].map(([codigo, v]) => ({ tipo: 'material', codigo: `CL-${codigo}`, nome: v.classe, grupo: v.grupo })));

  // Serviços: classes e itens (CATSER).
  const classesSer = new Map();
  for await (const lote of paginas(ENDPOINTS.classeServico, log)) {
    for (const r of lote) classesSer.set(String(pick(r, 'codigoClasse')), { classe: pick(r, 'nomeClasse'), grupo: pick(r, 'nomeGrupo') });
  }
  for await (const lote of paginas(ENDPOINTS.itemServico, log)) {
    total += await gravar(lote.map((r) => {
      const cl = classesSer.get(String(pick(r, 'codigoClasse'))) || {};
      return {
        tipo: 'servico', codigo: String(pick(r, 'codigoServico', 'codigoItem', 'codigo')),
        nome: pick(r, 'nomeServico', 'descricaoServico', 'nomeItem'),
        classe: pick(r, 'nomeClasse') || cl.classe, grupo: pick(r, 'nomeGrupo') || cl.grupo,
      };
    }));
  }
  log(`[catalogo] ${total} categorias importadas`);
  return total;
}

// ---------------------------------------------------------------------------------------------
// Leitura do site da empresa
// ---------------------------------------------------------------------------------------------
const LINKS_UTEIS = /produto|servi[cç]o|solu[cç]|sobre|quem-somos|empresa|atua|segmento|catalogo|linha/i;

function textoUtil(html) {
  html = String(html || '').slice(0, 1000000); // teto p/ evitar custo excessivo em páginas enormes
  // [^<]* (não [\s\S]*?) no título e nos cabeçalhos: linear, sem o retrocesso que travava a thread (ReDoS).
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
  const metas = [...html.matchAll(/<meta[^>]+(?:name|property)=["'](?:description|keywords|og:description)["'][^>]*content=["']([^"']+)["']/gi)].map((m) => m[1]);
  const titulos = [...html.matchAll(/<h[1-4][^>]*>([^<]*)<\/h[1-4]>/gi)].map((m) => m[1]);
  const corpo = removerBlocos(html, ['nav', 'footer', 'header', 'script', 'style', 'noscript', 'svg']);
  // Título, metas e cabeçalhos pesam mais (repetidos).
  return [title, title, ...metas, ...metas, ...titulos, ...titulos, stripHtml(corpo)].map(stripHtml).join(' ');
}

async function lerSite(url, log = () => {}) {
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const html = await getText(url, { retries: 1, timeoutMs: 20000, publico: true, maxBytes: 5 * 1024 * 1024 });
  const partes = [textoUtil(html || '')];
  // Visita até 4 páginas internas relevantes (produtos, serviços, sobre...).
  const base = new URL(url);
  const links = [...new Set([...(html || '').matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)].map((m) => {
    try { return new URL(m[1], base).toString(); } catch { return null; }
  }).filter((u) => u && new URL(u).hostname === base.hostname && LINKS_UTEIS.test(u)))].slice(0, 4);
  for (const l of links) {
    try { partes.push(textoUtil(await getText(l, { retries: 0, timeoutMs: 15000, publico: true, maxBytes: 5 * 1024 * 1024 }))); } catch (e) { log(`  falhou ${l}: ${e.message}`); }
  }
  return partes.join(' ').slice(0, 200000);
}

// Termos mais frequentes do texto (sem palavras genéricas e de navegação).
const STOP_SITE = new Set('home inicio contato fale conosco telefone email whatsapp endereco todos direitos reservados politica privacidade cookies saiba mais clique aqui leia veja nossa nosso nossos nossas voce empresa site pagina menu buscar login cadastro blog noticias copyright desenvolvido'.split(' '));
function termosFrequentes(texto, n = 40) {
  const freq = new Map();
  for (const w of tokens(texto)) {
    if (STOP_SITE.has(w) || /^\d+$/.test(w) || w.length < 4) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}

/**
 * Sugere categorias CATMAT/CATSER para um CNPJ com base no site informado e nos CNAEs.
 * Retorna { categorias: [{tipo, codigo, nome, classe, grupo}], termosSite: [] , erroSite }.
 */
async function sugerir(cnpjId, { log = () => {} } = {}) {
  const { rows: [c] } = await db.query('SELECT * FROM empresa_cnpjs WHERE id = $1', [cnpjId]);
  if (!c) return { categorias: [], termosSite: [] };
  let termosSite = [];
  let erroSite = null;
  if (c.site) {
    try { termosSite = termosFrequentes(await lerSite(c.site, log)); } catch (e) { erroSite = e.message; }
  }
  const termosCnae = [...new Set((c.cnaes || []).flatMap((x) => tokens(x.descricao)))];
  const termos = [...new Set([...termosSite, ...termosCnae, ...(c.palavras_chave || []).flatMap(tokens)])]
    .filter((w) => w.length >= 4).slice(0, 80);
  if (!termos.length) return { categorias: [], termosSite, erroSite };
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM catalogo');
  if (!n) return { categorias: [], termosSite, erroSite, catalogoVazio: true };
  const { rows } = await db.query(
    `SELECT tipo, codigo, nome, classe, grupo, ts_rank_cd(busca_simples, q) AS r
       FROM catalogo, to_tsquery('simple', $1) q
      WHERE busca_simples @@ q AND NOT EXISTS (SELECT 1 FROM cnpj_categorias k WHERE k.cnpj_id = $2 AND k.tipo = catalogo.tipo AND k.codigo = catalogo.codigo)
      ORDER BY r DESC, length(nome) LIMIT 40`,
    [prefixQuery(termos), cnpjId]);
  return { categorias: rows, termosSite, erroSite };
}

// Converte o nome da categoria em palavra-chave legível ("NOTEBOOK" -> "notebook"; "MANUTENÇÃO PREDIAL" -> "manutenção predial").
function nomeParaPalavra(nome) {
  return String(nome || '').toLowerCase().replace(/[,;].*$/, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

async function adicionarCategorias(cnpjId, escolhidas) {
  const palavras = [];
  for (const e of escolhidas) {
    const [tipo, codigo] = String(e).split('|');
    const { rows: [cat] } = await db.query('SELECT * FROM catalogo WHERE tipo=$1 AND codigo=$2', [tipo, codigo]);
    if (!cat) continue;
    await db.query('INSERT INTO cnpj_categorias (cnpj_id, tipo, codigo, nome) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [cnpjId, tipo, codigo, cat.nome]);
    palavras.push(nomeParaPalavra(cat.nome));
  }
  if (palavras.length) {
    const { rows: [c] } = await db.query('SELECT palavras_chave FROM empresa_cnpjs WHERE id=$1', [cnpjId]);
    const mapa = new Map((c.palavras_chave || []).map((p) => [sem(p), p]));
    for (const p of palavras) if (!mapa.has(sem(p))) mapa.set(sem(p), p);
    await db.query('UPDATE empresa_cnpjs SET palavras_chave=$2, pontuado_ate=NULL WHERE id=$1', [cnpjId, [...mapa.values()]]);
  }
  return palavras.length;
}

async function removerCategoria(cnpjId, tipo, codigo) {
  const { rows: [cat] } = await db.query('DELETE FROM cnpj_categorias WHERE cnpj_id=$1 AND tipo=$2 AND codigo=$3 RETURNING nome', [cnpjId, tipo, codigo]);
  if (!cat) return false;
  // Remove também a palavra-chave gerada pela categoria.
  const alvo = sem(nomeParaPalavra(cat.nome));
  const { rows: [c] } = await db.query('SELECT palavras_chave FROM empresa_cnpjs WHERE id=$1', [cnpjId]);
  await db.query('UPDATE empresa_cnpjs SET palavras_chave=$2, pontuado_ate=NULL WHERE id=$1',
    [cnpjId, (c.palavras_chave || []).filter((p) => sem(p) !== alvo)]);
  return true;
}

// Busca livre no catálogo (para o usuário incluir categorias manualmente).
async function buscar(q, { tipo = null, limite = 40 } = {}) {
  q = String(q || '').trim();
  if (q.length < 3) return [];
  // Todas as palavras digitadas precisam aparecer (por prefixo, sem acento).
  const pq = prefixQuery(tokens(q), '&');
  const values = [q, pq || 'zzzz:*'];
  if (tipo) values.push(tipo);
  const { rows } = await db.query(
    `SELECT tipo, codigo, nome, classe, grupo FROM catalogo
      WHERE (busca_simples @@ to_tsquery('simple', $2) OR codigo = $1)
        ${tipo ? 'AND tipo = $3' : ''}
      ORDER BY ts_rank_cd(busca_simples, to_tsquery('simple', $2)) DESC, length(nome) LIMIT ${Number(limite)}`, values);
  return rows;
}

module.exports = { importar, sugerir, buscar, removerCategoria, lerSite, termosFrequentes, textoUtil, adicionarCategorias, nomeParaPalavra };
