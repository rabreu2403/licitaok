'use strict';
/**
 * Requisições a endereços escolhidos pela IA (mapeamento de fontes) ou por fontes do tipo 'api'.
 * Só http/https para endereços públicos: bloqueia localhost, rede interna e metadados da nuvem
 * (o servidor não pode ser usado para ler a si mesmo). Redirecionamentos também são conferidos.
 */
const dnsCb = require('dns');
const dns = dnsCb.promises;
const net = require('net');

/** IPv6 em 8 grupos de 16 bits ("::ffff:127.0.0.1" e "::ffff:7f00:1" dão o mesmo resultado), ou null. */
function gruposV6(ip) {
  let x = String(ip).toLowerCase().split('%')[0];
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(x);
  if (v4) x = `${v4[1]}${((+v4[2] << 8) | +v4[3]).toString(16)}:${((+v4[4] << 8) | +v4[5]).toString(16)}`;
  const [a, b] = x.split('::');
  const ini = a ? a.split(':') : [];
  const fim = b ? b.split(':') : [];
  const g = b === undefined ? ini : [...ini, ...Array(Math.max(0, 8 - ini.length - fim.length)).fill('0'), ...fim];
  return g.length === 8 ? g.map((h) => parseInt(h, 16)) : null;
}

function ipPrivado(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19))
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const g = gruposV6(ip);
  if (!g || g.some(Number.isNaN)) return true; // não deu para entender o endereço: trata como interno
  const v4 = (h, l) => ipPrivado(`${h >> 8}.${h & 255}.${l >> 8}.${l & 255}`);
  const zeros = (n) => g.slice(0, n).every((x) => x === 0);
  // IPv4 dentro de IPv6: mapeado (::ffff:0:0/96), traduzido (64:ff9b::/96), 6to4 (2002::/16) e o antigo ::a.b.c.d (cobre :: e ::1).
  if (zeros(5) && g[5] === 0xffff) return v4(g[6], g[7]);
  if (zeros(6)) return true;
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || g[0] >= 0xff00;
}

/**
 * Consulta de DNS para as conexões a endereços públicos (opção "lookup" do http/https do Node): confere o IP no
 * momento de conectar. Sem isto, um site podia responder um IP público na conferência e um interno na conexão.
 */
function lookupPublico(host, opcoes, cb) {
  dnsCb.lookup(host, { ...opcoes, all: true }, (erro, lista) => {
    if (erro) return cb(erro);
    if (!permitirInternos && lista.some((r) => ipPrivado(r.address))) return cb(new Error('endereço interno não permitido'));
    if (opcoes && opcoes.all) return cb(null, lista);
    return cb(null, lista[0].address, lista[0].family);
  });
}
let permitirInternos = false; // só os testes, que usam um servidor em 127.0.0.1

/** Lança erro se a URL não for http/https para um endereço público. */
async function urlSegura(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`endereço inválido: ${url}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('só endereços http/https');
  if (permitirInternos) return u;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$|\.local$|\.internal$/i.test(host)) throw new Error('endereço interno não permitido');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => { throw new Error(`não achei o endereço ${host}`); })).map((r) => r.address);
  if (ips.some(ipPrivado)) throw new Error('endereço interno não permitido');
  return u;
}

/**
 * Como rede.buscar(), para endereços que vêm de usuários ou de páginas de terceiros: confere o endereço, cada
 * redirecionamento (até 5) e o IP na hora de conectar. Devolve o Response, com o endereço final em res.urlFinal.
 */
async function buscarPublico(url, opts = {}) {
  let atual = url;
  let o = { ...opts, redirect: 'manual', publico: true };
  for (let i = 0; i <= 5; i++) {
    await urlSegura(atual);
    // Pelo rede.buscar: mesmas correções de TLS da coleta e a saída pelo Brasil quando o site recusa quem está fora.
    const res = await require('./rede').buscar(atual, o);
    const para = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!para) { res.urlFinal = atual; return res; }
    if (res.body) await res.body.cancel().catch(() => {});
    const prox = new URL(para, atual);
    if (res.status !== 307 && res.status !== 308 && (o.method || 'GET') !== 'HEAD') o = { ...o, method: 'GET', body: undefined };
    // Cabeçalhos próprios (ex.: Authorization, Cookie) não seguem para outro site.
    if (prox.host !== new URL(atual).host && o.headers) o = { ...o, headers: Object.fromEntries(Object.entries(o.headers).filter(([k]) => /^(accept|accept-language|user-agent)$/i.test(k))) };
    atual = prox.toString();
  }
  throw new Error('redirecionamentos demais');
}

/** Lê o corpo de um Response e para assim que passar de maxBytes (não espera baixar tudo para conferir o tamanho). */
async function lerCorpo(res, maxBytes) {
  const demais = () => new Error(`arquivo grande demais (maior que ${Math.round(maxBytes / 1048576)} MB)`);
  if (Number(res.headers.get('content-length') || 0) > maxBytes) { if (res.body) await res.body.cancel().catch(() => {}); throw demais(); }
  if (res.body === undefined) { const b = Buffer.from(await res.arrayBuffer()); if (b.length > maxBytes) throw demais(); return b; } // resposta falsa dos testes
  if (!res.body) return Buffer.alloc(0);
  const leitor = res.body.getReader();
  const partes = [];
  let tam = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) return Buffer.concat(partes);
    tam += value.length;
    if (tam > maxBytes) { await leitor.cancel().catch(() => {}); throw demais(); }
    partes.push(value);
  }
}

/**
 * GET/POST com limite de tempo e de tamanho. Segue até 5 redirecionamentos, conferindo cada um.
 * Devolve { status, tipo, texto, url } (não lança erro por status HTTP).
 */
async function requisitar(url, { metodo = 'GET', corpo, cabecalhos = {}, accept = '*/*', timeoutMs = 30000, maxBytes = 5 * 1024 * 1024 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const h = { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; licitaok-sync/1.0)', ...(cabecalhos || {}) };
    let body;
    if (corpo !== undefined && corpo !== null && metodo !== 'GET') {
      if (typeof corpo === 'string') body = corpo;
      else { body = JSON.stringify(corpo); if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json'; }
    }
    const res = await buscarPublico(url, { method: metodo, headers: h, body, signal: ctrl.signal });
    const buf = await lerCorpo(res, maxBytes);
    return { status: res.status, tipo: String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(), texto: buf.toString('utf8'), url: res.urlFinal };
  } catch (e) {
    if (e.name === 'AbortError') throw require('./http').tempoEsgotado(url, timeoutMs);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  urlSegura, requisitar, ipPrivado, buscarPublico, lerCorpo, lookupPublico,
  // Para os testes: aceita 127.0.0.1 e volta a usar o fetch (que eles trocam por um falso).
  _permitirInternos(v) { permitirInternos = !!v; },
  _emTeste: () => permitirInternos,
};
