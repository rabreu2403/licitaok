'use strict';
/**
 * Diário Oficial de João Pessoa (https://www.joaopessoa.pb.gov.br/doe-jp/). Conferido em 02/12/2026: a página
 * lista as edições recentes como "DD/MM/AAAA | Edição NNNN/AAAA (SUPLEMENTO ...)" seguidas do link do PDF
 * (/wp-content/uploads/AAAA/MM/...pdf).
 *
 * Desde 17/12/2026 as páginas do site só abrem num navegador (o robô recebia 403 ou um redirecionamento sem fim). A API
 * pública do WordPress do mesmo site continua aberta e tem as mesmas edições (conferida em 24/12/2026):
 *   GET /wp-json/wp/v2/doe-jp?after=AAAA-MM-DDT00:00:00&before=AAAA-MM-DDT23:59:59 -> [{ id, title: { rendered: 'Edição 1161/2026' } }]
 *   GET /wp-json/wp/v2/media?parent=<ids> -> [{ post: <id da edição>, mime_type, source_url: '...pdf' }]
 * A coleta usa a API; se ela falhar, tenta a página.
 */
const http = require('../http');
const { criarDiarioPdf } = require('../diario-pdf');
const { stripHtml } = require('../text');

const SITE = 'https://www.joaopessoa.pb.gov.br/doe-jp/';
const pad = (n) => String(n).padStart(2, '0');

function edicoesDaPagina(html) {
  const out = [];
  const re = />\s*(\d{2})\/(\d{2})\/(\d{4})\s*\|\s*([^<]+)<\/a>[\s\S]{0,400}?href=["']([^"']+\.pdf)["']/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    if (!out.some((o) => o.url === m[5])) out.push({ url: m[5], data: `${m[3]}-${m[2]}-${m[1]}`, rotulo: m[4].replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/** Junta as edições da API (doe-jp) com os PDFs anexados a elas (media). */
function edicoesDaApi(posts, midias) {
  const titulos = new Map((posts || []).map((p) => [p.id, stripHtml((p.title && p.title.rendered) || '').trim() || 'edição']));
  return (midias || [])
    .filter((m) => titulos.has(m.post) && m.source_url && (m.mime_type === 'application/pdf' || /\.pdf$/i.test(m.source_url)))
    .map((m) => ({ url: m.source_url, rotulo: titulos.get(m.post) }));
}

async function edicoesPelaApi(d, site) {
  const api = new URL('/wp-json/wp/v2/', site).href;
  const posts = await http.getJson(`${api}doe-jp?after=${d}T00:00:00&before=${d}T23:59:59&per_page=50&_fields=id,title`, { timeoutMs: 60000 });
  if (!Array.isArray(posts)) throw new Error('a API do site de João Pessoa mudou de formato');
  if (!posts.length) return [];
  const midias = await http.getJson(`${api}media?parent=${posts.map((p) => p.id).join(',')}&per_page=100&_fields=id,post,mime_type,source_url`, { timeoutMs: 60000 });
  const lista = edicoesDaApi(posts, midias);
  if (!lista.length) throw new Error(`${posts.length} edição(ões) sem PDF na API do site de João Pessoa`);
  return lista;
}

const jp = criarDiarioPdf({
  uf: 'PB',
  esfera: 'Municipal',
  municipio: 'João Pessoa',
  nome: 'Diário Oficial de João Pessoa',
  site: SITE,
  async edicoes(dia, { cfg }) {
    const d = `${dia.getFullYear()}-${pad(dia.getMonth() + 1)}-${pad(dia.getDate())}`;
    const site = cfg.site || SITE;
    let erroApi;
    try { return await edicoesPelaApi(d, site); } catch (e) { erroApi = e; }
    let lista;
    try { lista = edicoesDaPagina(await http.getText(site, { timeoutMs: 60000 })); } catch { throw erroApi; }
    if (!lista.length) throw erroApi;
    return lista.filter((e) => e.data === d).map((e) => ({ url: e.url, rotulo: e.rotulo }));
  },
});

module.exports = { ...jp, edicoesDaPagina, edicoesDaApi };
