'use strict';
// Utilitários para extrair informação de textos de editais (DOU, diários, páginas web).
const crypto = require('crypto');
const { MODALIDADES, UFS } = require('./modalidades');

const sem = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
// Acentos e sinais comuns em textos de diários oficiais (&atilde;, &ccedil;, &ordm;...).
const ACENTOS = { acute: '\u0301', grave: '\u0300', tilde: '\u0303', circ: '\u0302', uml: '\u0308', cedil: '\u0327' };
Object.assign(ENTITIES, { ordm: 'º', ordf: 'ª', deg: '°', ndash: '–', mdash: '—', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', sect: '§', middot: '·', laquo: '«', raquo: '»' });
for (const letra of 'aeiouycAEIOUYC') {
  for (const [nome, marca] of Object.entries(ACENTOS)) {
    const ch = (letra + marca).normalize('NFC');
    if (ch.length === 1) ENTITIES[`${letra}${nome}`] = ch;
  }
}
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n] ?? ENTITIES[n.toLowerCase()] ?? m);
}
// Remove blocos inteiros (conteúdo + marcação) de forma LINEAR. O /<tag>[\s\S]*?<\/tag>/ antigo tinha
// retrocesso quadrático (ReDoS): numa página com a tag aberta e não fechada, cada ocorrência varria até o
// fim, travando a thread (medido: 400 KB ~ 17 s). Aqui a varredura avança sempre, por indexOf.
function removerBlocos(s, tags) {
  s = String(s || '');
  const lower = s.toLowerCase();
  const re = new RegExp(`<(${tags.join('|')})(?=[\\s/>])`, 'g');
  const semFim = new Set(); // tag sem </tag> daqui para frente: não procura de novo (senão vira O(n²))
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(lower))) {
    const tag = m[1];
    if (semFim.has(tag)) continue;
    const fim = lower.indexOf(`</${tag}>`, re.lastIndex);
    if (fim === -1) { semFim.add(tag); continue; } // como o regex antigo, que também não casava sem fechamento
    out += s.slice(last, m.index) + ' ';
    last = fim + tag.length + 3; // '</' + tag + '>'
    re.lastIndex = last;
  }
  return out + s.slice(last);
}
function stripHtml(s) {
  return decodeEntities(removerBlocos(String(s || ''), ['script', 'style']).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

// Identifica a modalidade pelo texto (ex.: "AVISO DE LICITAÇÃO - PREGÃO ELETRÔNICO Nº 90012/2026").
const PADROES = [
  [6, /pregao\s+eletronico/], [7, /pregao\s+presencial/], [6, /pregao/],
  [4, /concorrencia\s+eletronica/], [5, /concorrencia\s+presencial/], [4, /concorrencia/],
  [1, /leilao\s+eletronico/], [13, /leilao/], [2, /dialogo\s+competitivo/], [3, /concurso/],
  [8, /dispensa/], [9, /inexigibilidade/], [12, /credenciamento/], [11, /pre-?qualificacao/],
  [10, /manifestacao\s+de\s+interesse/],
];
function detectarModalidade(texto) {
  const t = sem(texto);
  for (const [id, re] of PADROES) if (re.test(t)) return { modalidade_id: id, modalidade: MODALIDADES[id] };
  return { modalidade_id: null, modalidade: null };
}

function detectarValor(texto) {
  const m = String(texto || '').match(/R\$\s*([\d.]+,\d{2})/);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// "dd/mm/aaaa" -> Date
function dataBr(s) {
  const m = String(s || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T12:00:00-03:00`) : null;
}

function detectarUf(texto) {
  const m = String(texto || '').match(/\b([A-Z]{2})\b(?=\s*$|\s*[-/,.)])/g);
  if (m) for (const uf of m.reverse()) if (UFS.includes(uf)) return uf;
  return null;
}

const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);

module.exports = { sem, stripHtml, removerBlocos, decodeEntities, detectarModalidade, detectarValor, detectarUf, dataBr, hash };
