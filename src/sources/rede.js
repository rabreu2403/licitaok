'use strict';
/**
 * fetch() mais tolerante com sites do governo que o navegador abre, mas o Node recusa.
 *
 * O fetch do Node só diz "fetch failed"; o motivo real fica em e.cause (código do OpenSSL ou da rede).
 * Dois casos comuns em diários oficiais (vistos em 02/12/2026: MG, BA, CE, MA, TO, Manaus, Teresina):
 *
 *  1) Cadeia de certificado incompleta: o servidor manda só o certificado do site, sem o intermediário.
 *     O navegador busca o intermediário sozinho (campo AIA do certificado); o Node não, e recusa com
 *     UNABLE_TO_VERIFY_LEAF_SIGNATURE. Aqui buscamos o intermediário pelo AIA e refazemos a conexão com ele.
 *     A verificação continua valendo: só confiamos no que fecha numa raiz conhecida do Node.
 *  2) TLS antigo: servidor sem renegociação segura (RFC 5746), chave DH pequena ou cifra antiga, que o
 *     OpenSSL 3 recusa por padrão. Aqui refazemos a conexão com essas opções liberadas para aquele site.
 *
 * Em qualquer outro caso a falha sobe com o motivo legível ("falha de conexão com host: ECONNRESET ...").
 * Uso: const { buscar } = require('./rede'); await buscar(url, { method, headers, body, signal, redirect }).
 */
const tls = require('tls');
const https = require('https');
const httpMod = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable, pipeline } = require('stream');

const ERROS_CADEIA = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
]);
const TLS_ANTIGO = /UNSAFE_LEGACY_RENEGOTIATION|DH_KEY_TOO_SMALL|HANDSHAKE_FAILURE|UNSUPPORTED_PROTOCOL|WRONG_VERSION_NUMBER|NO_PROTOCOLS_AVAILABLE|NO_SHARED_CIPHER|NO_CIPHERS_AVAILABLE|EE_KEY_TOO_SMALL|CA_MD_TOO_WEAK|CA_KEY_TOO_SMALL|legacy renegotiation|dh key too small|handshake failure|unsupported protocol/i;

// Por site: o que foi preciso para conectar (para não descobrir de novo a cada chamada).
const ajustes = new Map(); // host -> { ca?: string[], legado?: bool }

function causa(e) {
  let c = e && e.cause;
  while (c && c.cause && !c.code) c = c.cause;
  return c || null;
}

function codigoDe(e) {
  const c = causa(e) || e || {};
  return String(c.code || '');
}

/** Mensagem legível para "fetch failed": "falha de conexão com host: CODIGO (mensagem)". */
function explicar(e, url) {
  const c = causa(e);
  if (!c || !e || e.message !== 'fetch failed') return e;
  let host = url;
  try { host = new URL(url).hostname; } catch { /* mantém */ }
  const cod = c.code ? `${c.code}` : '';
  const msg = c.message && c.message !== cod ? c.message : '';
  const err = new Error(`falha de conexão com ${host}: ${[cod, msg && `(${msg})`].filter(Boolean).join(' ') || 'sem detalhe'}`);
  err.cause = c;
  err.code = c.code;
  return err;
}

const ehErroCadeia = (cod) => ERROS_CADEIA.has(cod);
const ehTlsAntigo = (cod, msg = '') => TLS_ANTIGO.test(cod) || TLS_ANTIGO.test(msg) || cod === 'EPROTO';

function opcoesLegado() {
  const c = crypto.constants;
  return {
    secureOptions: (c.SSL_OP_LEGACY_SERVER_CONNECT || 0) | (c.SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION || 0),
    ciphers: 'DEFAULT@SECLEVEL=0',
    minVersion: 'TLSv1',
  };
}

// O AIA entrega um certificado (DER ou PEM) ou um pacote PKCS#7 (.p7c, comum na Sectigo) com vários.
function certificadosDe(buf) {
  const txt = buf.subarray(0, 64).toString('latin1');
  if (txt.includes('-----BEGIN CERTIFICATE')) {
    return (buf.toString('latin1').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || []).map((p) => new crypto.X509Certificate(p));
  }
  try { return [new crypto.X509Certificate(buf)]; } catch { /* pode ser PKCS#7 */ }
  // PKCS#7: procura as SEQUENCEs (30 82 tt tt) que são certificados
  const lista = [];
  for (let i = 0; i + 4 < buf.length; i++) {
    if (buf[i] !== 0x30 || buf[i + 1] !== 0x82) continue;
    const tam = buf.readUInt16BE(i + 2) + 4;
    if (i + tam > buf.length || tam < 300) continue;
    try { lista.push(new crypto.X509Certificate(buf.subarray(i, i + tam))); i += tam - 1; } catch { /* não era */ }
  }
  return lista;
}

// O endereço do AIA vem do certificado do site: só endereços públicos (não deixa o site apontar para a rede interna).
let conferirAia = (url) => require('./url-segura').urlSegura(url);

async function baixarSimples(url, { timeoutMs = 15000, maxBytes = 1024 * 1024, saltos = 0 } = {}) {
  if (saltos > 3) throw new Error('redirecionamentos demais');
  await conferirAia(url);
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : httpMod;
    const req = mod.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; licitaok/1.0)' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(baixarSimples(new URL(res.headers.location, url).toString(), { timeoutMs, maxBytes, saltos: saltos + 1 }));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const partes = [];
      let tam = 0;
      res.on('data', (d) => { tam += d.length; if (tam > maxBytes) req.destroy(new Error('arquivo grande demais')); else partes.push(d); });
      res.on('end', () => resolve(Buffer.concat(partes)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
    req.on('error', reject);
  });
}

/** Certificado que o servidor apresenta (sem validar: só para ler o AIA). */
async function certificadoDoSite(host, porta, { legado = false, proxy = false, timeoutMs = 15000 } = {}) {
  // proxy: o site só aceita conexão do Brasil, então o certificado também é lido pelo túnel.
  const socket = proxy ? await require('./proxy-br').conectar(host, porta) : null;
  return new Promise((resolve, reject) => {
    const s = tls.connect({ ...(socket ? { socket } : { host, port: porta }), servername: host, rejectUnauthorized: false, ...(legado ? opcoesLegado() : {}) }, () => {
      const cert = s.getPeerCertificate(true);
      s.end();
      resolve(cert);
    });
    s.setTimeout(timeoutMs, () => s.destroy(new Error('tempo esgotado')));
    s.on('error', reject);
  });
}

function urlsAia(infoAccess) {
  if (!infoAccess) return [];
  return [].concat(infoAccess['CA Issuers - URI'] || []).filter((u) => /^https?:\/\//i.test(u));
}

let raizesExtras = [];
const raizes = () => [...tls.rootCertificates, ...raizesExtras];

let raizesX509 = null;
function fechaNumaRaiz(x509) {
  if (!raizesX509 || raizesX509.n !== raizes().length) {
    raizesX509 = { n: raizes().length, lista: raizes().map((r) => { try { return new crypto.X509Certificate(r); } catch { return null; } }).filter(Boolean) };
  }
  return raizesX509.lista.some((r) => { try { return x509.checkIssued(r); } catch { return false; } });
}

/** Busca os intermediários pelo AIA, subindo até 4 níveis ou até achar uma raiz conhecida. */
async function completarCadeia(host, porta, { legado = false, proxy = false } = {}) {
  const cert = await certificadoDoSite(host, porta, { legado, proxy });
  const pems = [];
  let aia = urlsAia(cert && cert.infoAccess);
  for (let nivel = 0; nivel < 4 && aia.length; nivel++) {
    let certs = [];
    for (const u of aia) {
      try { certs = certificadosDe(await baixarSimples(u)); if (certs.length) break; } catch { /* tenta o próximo */ }
    }
    if (!certs.length) break;
    // Só intermediários entram na lista: uma raiz (autoassinada) vinda do AIA NÃO é aceita, senão
    // qualquer site poderia trazer a própria raiz. A cadeia tem de fechar numa raiz que o Node já conhece.
    pems.push(...certs.filter((c) => c.issuer !== c.subject).map((c) => c.toString()));
    // segue subindo pelo primeiro que ainda não fecha numa raiz conhecida
    const x = certs.find((c) => !fechaNumaRaiz(c) && c.issuer !== c.subject);
    if (!x || certs.some((c) => fechaNumaRaiz(c))) break;
    const ia = x.infoAccess ? x.infoAccess.split('\n') : [];
    aia = ia.filter((l) => l.startsWith('CA Issuers - URI:')).map((l) => l.slice('CA Issuers - URI:'.length).trim());
  }
  if (!pems.length) throw new Error('não foi possível completar a cadeia do certificado pelo AIA');
  return pems;
}

function cabecalhosParaObjeto(h) {
  if (!h) return {};
  if (typeof h.forEach === 'function' && !Array.isArray(h)) { const o = {}; h.forEach((v, k) => { o[k] = v; }); return o; }
  return { ...h };
}

/**
 * Requisição pelo módulo https do Node, com as opções de TLS do site. Devolve um Response.
 * ajuste.proxy = true: a conexão sai pelo Brasil (src/sources/proxy-br.js), por um túnel até o site; o TLS continua
 * sendo verificado aqui, ponta a ponta com o site.
 */
async function requisitarNode(url, opts, ajuste, redirecoes = 0) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : httpMod;
  const tlsOpts = u.protocol === 'https:' ? {
    servername: u.hostname,
    ...(ajuste.ca ? { ca: [...raizes(), ...ajuste.ca] } : {}),
    ...(ajuste.legado ? opcoesLegado() : {}),
  } : {};
  let conexao = {};
  if (ajuste.proxy) {
    const bruto = await require('./proxy-br').conectar(u.hostname, Number(u.port) || (u.protocol === 'https:' ? 443 : 80), { signal: opts.signal });
    const sock = u.protocol === 'https:' ? tls.connect({ socket: bruto, ...tlsOpts }) : bruto;
    if (u.protocol === 'https:') sock.on('error', () => {}); // o erro chega pelo pedido
    conexao = { createConnection: () => sock };
    // Falhou (certificado, tempo...): fecha o túnel para não deixar conexão pendurada na saída pelo Brasil.
    conexao.fechar = () => { sock.destroy(); bruto.destroy(); };
  }
  return new Promise((resolve, reject) => {
    const { fechar, ...extra } = conexao;
    const lookup = opts.publico ? { lookup: require('./url-segura').lookupPublico } : {};
    const req = mod.request(u, { method: opts.method || 'GET', headers: cabecalhosParaObjeto(opts.headers), signal: opts.signal, ...lookup, ...tlsOpts, ...extra }, (res) => {
      const st = res.statusCode;
      if (st >= 300 && st < 400 && res.headers.location && (opts.redirect || 'follow') === 'follow') {
        res.resume();
        if (redirecoes >= 10) { reject(new Error('redirecionamentos demais')); return; }
        const prox = new URL(res.headers.location, url).toString();
        const mudaMetodo = st === 303 || ((st === 301 || st === 302) && (opts.method || 'GET') === 'POST');
        const novo = mudaMetodo ? { ...opts, method: 'GET', body: undefined } : opts;
        const hostProx = new URL(prox).host;
        const ajusteProx = ajuste.proxy ? { ...(ajustes.get(hostProx) || {}), proxy: true } : (ajustes.get(hostProx) || ajuste);
        resolve(requisitarNode(prox, novo, ajusteProx, redirecoes + 1));
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) [].concat(v).forEach((x) => headers.append(k, String(x)));
      const semCorpo = st === 204 || st === 304 || (opts.method || 'GET') === 'HEAD';
      // Alguns servidores comprimem mesmo sem o pedido dizer que aceita (o fetch abre sozinho; aqui, não).
      const abrir = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress }[String(res.headers['content-encoding'] || '').toLowerCase()];
      if (abrir && !semCorpo) { headers.delete('content-encoding'); headers.delete('content-length'); }
      const corpo = semCorpo ? null : Readable.toWeb(abrir ? pipeline(res, abrir(), () => {}) : res);
      if (semCorpo) res.resume();
      const resp = new Response(corpo, { status: st < 200 ? 200 : st, statusText: res.statusMessage || '', headers });
      Object.defineProperty(resp, 'url', { value: url });
      resolve(resp);
    });
    req.on('error', (e) => { if (fechar) fechar(); reject(e); });
    if (opts.body !== undefined && opts.body !== null) req.write(typeof opts.body === 'string' || Buffer.isBuffer(opts.body) ? opts.body : String(opts.body));
    req.end();
  });
}

let fetchBase = (...a) => fetch(...a);
// Endereço de usuário ou de terceiro (opts.publico, ver url-segura.js): o fetch não deixa conferir o IP na conexão, então
// vai pelo http/https do Node. O erro sai no mesmo formato do fetch, para valerem as correções de TLS.
function primeiraTentativa(url, opts, u) {
  if (!opts.publico || !/^https?:$/.test(u.protocol) || require('./url-segura')._emTeste()) return fetchBase(url, opts);
  return requisitarNode(url, opts, {}).catch((e) => {
    if (e && e.name === 'AbortError') throw e;
    throw Object.assign(new TypeError('fetch failed'), { cause: e });
  });
}

/**
 * Como fetch(), com os dois ajustes acima quando o site precisa. Erros de rede saem com o motivo.
 * Saída pelo Brasil (src/sources/proxy-br.js): usada direto quando a fonte/site pede; e, se o site responder 403/451 ou
 * derrubar a conexão, tentada uma vez. Se pelo Brasil funcionar, o site fica marcado e os próximos pedidos já saem por lá.
 */
// Sites cujo endereço sem "www" passou a ter certificado só para o "www" (pncp.gov.br desde 17/12/2026:
// ERR_TLS_CERT_ALTNAME_INVALID): os pedidos vão direto para o endereço que funciona.
const HOST_CERTO = { 'pncp.gov.br': 'www.pncp.gov.br' };
function hostCerto(url) {
  try {
    const u = new URL(url);
    if (!HOST_CERTO[u.hostname]) return url;
    u.hostname = HOST_CERTO[u.hostname];
    return u.toString();
  } catch { return url; }
}

async function buscar(url0, opts = {}) {
  const url = hostCerto(url0);
  let u;
  try { u = new URL(url); } catch { return fetchBase(url, opts); }
  const br = require('./proxy-br');
  if (!/^https?:$/.test(u.protocol)) return buscarDireto(url, opts, u);
  if (br.deveUsar(u.hostname)) {
    // Site marcado por ter respondido pelo Brasil uma vez: se agora o Brasil é que recusa, tenta direto e desmarca.
    if (!br.soAprendido(u.hostname) || !podeRepetir(opts)) return pelaSaidaBr(url, opts, u);
    let r0 = null;
    try { r0 = await pelaSaidaBr(url, opts, u); } catch { /* tenta direto */ }
    if (r0 && !bloqueado(r0.status)) return r0;
    const direto = await buscarDireto(url, opts, u).catch((e) => { if (r0) return null; throw e; });
    if (!direto) return r0;
    if (!bloqueado(direto.status)) { descartar(r0); br.esquecer(u.hostname, r0 ? `HTTP ${r0.status}` : 'sem resposta'); return direto; }
    if (!r0) return direto;
    descartar(direto);
    return r0;
  }
  let r;
  try {
    r = await buscarDireto(url, opts, u);
  } catch (e) {
    if (!podeRepetir(opts) || !br.vale(u.hostname, { erro: e })) throw e;
    let r2;
    try { r2 = await pelaSaidaBr(url, opts, u); } catch (e2) {
      // Mostra os dois motivos: sem o segundo, um defeito só da saída no Brasil ficava escondido (Teresina, dez/2026).
      if (e2 && e2.name !== 'AbortError' && e.message) e.message += `; pela saída no Brasil também falhou: ${e2.message}`;
      throw e;
    }
    if (!bloqueado(r2.status)) br.aprender(u.hostname, e.code || e.message);
    return r2;
  }
  if (bloqueado(r.status) && podeRepetir(opts) && br.vale(u.hostname, { status: r.status })) {
    try {
      const r2 = await pelaSaidaBr(url, opts, u);
      if (!bloqueado(r2.status)) {
        descartar(r);
        br.aprender(u.hostname, `HTTP ${r.status}`);
        return r2;
      }
      descartar(r2);
    } catch { /* fica com a resposta direta */ }
  }
  return r;
}

const bloqueado = (st) => st === 403 || st === 451;
function descartar(r) { try { if (r && r.body && r.body.cancel) r.body.cancel().catch(() => {}); } catch { /* nada */ } }
// Só repete pedidos cujo corpo pode ser reenviado (texto/bytes) e que não foram cancelados.
function podeRepetir(opts) {
  if (opts.signal && opts.signal.aborted) return false;
  const b = opts.body;
  return b === undefined || b === null || typeof b === 'string' || Buffer.isBuffer(b) || b instanceof URLSearchParams;
}

async function pelaSaidaBr(url, opts, u) {
  const o = opts.body instanceof URLSearchParams ? { ...opts, body: opts.body.toString() } : opts;
  let ajuste = ajustes.get(u.host) || {};
  for (;;) {
    try {
      const r = await requisitarNode(url, o, { ...ajuste, proxy: true });
      if (ajuste.ca || ajuste.legado) ajustes.set(u.host, ajuste);
      return r;
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      // As mesmas correções de TLS do acesso direto (cadeia incompleta, TLS antigo), uma vez cada.
      const novo = u.protocol === 'https:' && podeRepetir(opts) ? await corrigirTlsBr(e, u, ajuste) : null;
      if (novo) { ajuste = novo; continue; }
      const err = explicarNode(e, u.hostname);
      if (err && err.message && !/Brasil/.test(err.message)) err.message += ' (pela saída no Brasil)';
      throw err;
    }
  }
}

/** Ajuste de TLS que falta para o site abrir pela saída no Brasil; null se o erro for outro ou já tiver sido corrigido. */
async function corrigirTlsBr(e, u, ajuste) {
  const cod = String((e && e.code) || '');
  if (ehErroCadeia(cod) && !ajuste.ca) {
    try {
      return { ...ajuste, ca: await completarCadeia(u.hostname, Number(u.port) || 443, { legado: ajuste.legado, proxy: true }) };
    } catch { return null; }
  }
  if (!ajuste.legado && ehTlsAntigo(cod, e && e.message)) return { ...ajuste, legado: true };
  return null;
}

async function buscarDireto(url, opts, u) {
  const ajuste = ajustes.get(u.host);
  if (ajuste && u.protocol === 'https:') {
    try { return await requisitarNode(url, opts, ajuste); } catch (e) { throw explicarNode(e, u.hostname); }
  }
  try {
    return await primeiraTentativa(url, opts, u);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    const cod = codigoDe(e);
    const c = causa(e);
    if (u.protocol !== 'https:' || !c) throw explicar(e, url);
    const porta = Number(u.port) || 443;
    const legado = ehTlsAntigo(cod, c.message);
    let novo = null;
    try {
      if (ehErroCadeia(cod)) novo = { ca: await completarCadeia(u.hostname, porta) };
      else if (legado) {
        novo = { legado: true };
        // TLS antigo costuma vir junto com cadeia incompleta: tenta primeiro só o legado
      }
    } catch (e2) {
      throw explicar(e, url);
    }
    if (!novo) throw explicar(e, url);
    try {
      const r = await requisitarNode(url, opts, novo);
      ajustes.set(u.host, novo);
      return r;
    } catch (e3) {
      if (e3 && e3.name === 'AbortError') throw e3;
      const cod3 = String((e3 && e3.code) || '');
      // legado resolveu o TLS, mas a cadeia também está incompleta
      if (novo.legado && !novo.ca && ehErroCadeia(cod3)) {
        try {
          const comCa = { legado: true, ca: await completarCadeia(u.hostname, porta, { legado: true }) };
          const r = await requisitarNode(url, opts, comCa);
          ajustes.set(u.host, comCa);
          return r;
        } catch (e4) {
          if (e4 && e4.name === 'AbortError') throw e4;
          throw explicarNode(e4, u.hostname);
        }
      }
      throw explicarNode(e3, u.hostname);
    }
  }
}

function explicarNode(e, host) {
  if (!e || e.name === 'AbortError' || /^falha de conexão/.test(e.message)) return e;
  if (!e.code) return e;
  const err = new Error(`falha de conexão com ${host}: ${e.code}${e.message && e.message !== e.code ? ` (${e.message})` : ''}`);
  err.code = e.code;
  err.cause = e;
  return err;
}

module.exports = {
  hostCerto,
  buscar,
  requisitarNode,
  explicar,
  // para os testes
  _ajustes: ajustes,
  _setRaizesExtras(lista) { raizesExtras = lista || []; },
  _setConferirAia(fn) { conferirAia = fn || ((url) => require('./url-segura').urlSegura(url)); },
  _setFetchBase(fn) { fetchBase = fn || ((...a) => fetch(...a)); },
};
