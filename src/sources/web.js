'use strict';
/**
 * Conector genérico: página web ou feed RSS/Atom (ex.: diários oficiais estaduais e municipais,
 * páginas de "licitações em andamento" de prefeituras etc.).
 *
 * config: {
 *   "url": "https://exemplo.gov.br/licitacoes/feed",   (obrigatório)
 *   "uf": "SP",                                          (opcional: UF atribuída aos itens)
 *   "orgao": "Imprensa Oficial do Estado",               (opcional)
 *   "palavras": ["licitação", "pregão", "edital"]        (opcional: filtra itens pelo texto)
 * }
 *
 * - Feed RSS/Atom: cada <item>/<entry> vira uma licitação.
 * - Página HTML: cada link cujo texto contenha uma das palavras vira uma licitação.
 */
const { getText } = require('./http');
const { sem, stripHtml, decodeEntities, detectarModalidade, detectarValor, hash } = require('./text');

const PALAVRAS_PADRAO = ['licitacao', 'pregao', 'edital', 'concorrencia', 'dispensa', 'aviso de'];

function tag(xml, nome) {
  const m = xml.match(new RegExp(`<${nome}(?:\\s[^>]*)?>([\\s\\S]*?)</${nome}>`, 'i'));
  if (!m) return '';
  return m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim();
}

function parseFeed(xml) {
  const blocos = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return blocos.map((b) => {
    let link = decodeEntities(tag(b, 'link'));
    if (!link) link = ((b.match(/<link[^>]*href="([^"]+)"/i) || [])[1]) || '';
    return {
      titulo: stripHtml(tag(b, 'title')),
      descricao: stripHtml(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content')),
      link: decodeEntities(link),
      data: tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date'),
    };
  });
}

function parseHtmlLinks(html, baseUrl) {
  const out = [];
  const re = /<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const titulo = stripHtml(m[2]);
    if (titulo.length < 12) continue;
    let link;
    try { link = new URL(decodeEntities(m[1]), baseUrl).toString(); } catch { continue; }
    if (!/^https?:/.test(link)) continue;
    out.push({ titulo, descricao: '', link, data: null });
  }
  return out;
}

function toItem(e, fonte) {
  const cfg = fonte.config || {};
  const texto = `${e.titulo} ${e.descricao}`;
  const d = e.data ? new Date(e.data) : null;
  return {
    chave: `${fonte.slug}:${hash(e.link || texto)}`,
    objeto: e.descricao ? `${e.titulo} — ${e.descricao}`.slice(0, 4000) : e.titulo,
    ...detectarModalidade(texto),
    situacao: 'Publicado',
    orgao_nome: cfg.orgao || fonte.nome,
    uf: cfg.uf || null,
    esfera: cfg.esfera || null,
    valor_estimado: detectarValor(texto),
    data_publicacao: d && !isNaN(d.getTime()) ? d : new Date(),
    link: e.link || null,
    link_origem: e.link || null,
    raw: e,
  };
}

async function* fetchAll({ fonte, log = console.log }) {
  const cfg = fonte.config || {};
  if (!cfg.url) throw new Error('config.url não informado');
  const body = await getText(cfg.url, { publico: true });
  const isFeed = /^\s*(<\?xml[^>]*>\s*)?<(rss|feed|rdf:RDF)[\s>]/i.test(body || '');
  let entradas = isFeed ? parseFeed(body) : parseHtmlLinks(body || '', cfg.url);
  const palavras = (cfg.palavras && cfg.palavras.length ? cfg.palavras : PALAVRAS_PADRAO).map(sem);
  if (!isFeed || (cfg.palavras && cfg.palavras.length)) {
    entradas = entradas.filter((e) => palavras.some((p) => sem(`${e.titulo} ${e.descricao}`).includes(p)));
  }
  const unicos = [...new Map(entradas.map((e) => [e.link || e.titulo, e])).values()];
  log(`  [${fonte.slug}] ${isFeed ? 'feed' : 'página'}: ${unicos.length} itens`);
  for (let i = 0; i < unicos.length; i += 50) yield unicos.slice(i, i + 50).map((e) => toItem(e, fonte));
}

module.exports = { tipo: 'web', nome: 'Página web / RSS', fetchAll, parseFeed, parseHtmlLinks, toItem };
