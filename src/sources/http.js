'use strict';
// Cliente HTTP com timeout e novas tentativas (as APIs públicas oscilam bastante).
const { AsyncLocalStorage } = require('async_hooks');
const { buscar } = require('./rede');

// Cabeçalhos próprios da fonte que está sendo coletada (config.cabecalhos, ex.: "User-Agent" de navegador para um
// site que bloqueia robôs). A revisão do modelo de acesso pela IA (src/revisao-acesso-ia.js) pode ajustá-los, e eles
// valem para todos os pedidos dos adaptadores durante a coleta, sem mexer em cada adaptador.
const contexto = new AsyncLocalStorage();
function cabecalhosValidos(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return {};
  const out = {};
  for (const [k, v] of Object.entries(c)) {
    if (/^[A-Za-z0-9-]{1,60}$/.test(k) && v != null && String(v).length <= 1000) out[k] = String(v);
  }
  return out;
}
/**
 * Roda fn() com os cabeçalhos da fonte valendo para todos os pedidos (getText, getJson, postForm, getBuffer).
 * Fonte com config.proxy_br = true: todos os pedidos dela saem pelo Brasil (src/sources/proxy-br.js).
 */
function comFonte(fonte, fn) {
  return require('./proxy-br').comFonte(fonte, () => contexto.run({ cabecalhos: cabecalhosValidos(fonte && fonte.config && fonte.config.cabecalhos) }, fn));
}
const daFonte = () => (contexto.getStore() || {}).cabecalhos || {};

// Como res.text(), com limite de tamanho (e sem o BOM no começo, como o text() faz).
async function corpoTexto(res, maxBytes) {
  if (typeof res.body === 'undefined' || !res.headers || !res.headers.get) return res.text(); // respostas falsas dos testes
  return new TextDecoder('utf-8').decode(await require('./url-segura').lerCorpo(res, maxBytes));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, opts) {
  const text = await getText(url, { ...opts, accept: 'application/json' });
  return text ? JSON.parse(text) : null;
}

// POST de formulário (application/x-www-form-urlencoded) com resposta JSON. Usado por diários que só
// entregam a lista de matérias assim (ex.: DODF).
async function postForm(url, campos, opts = {}) {
  const text = await getText(url, {
    ...opts,
    accept: 'application/json',
    method: 'POST',
    body: new URLSearchParams(campos).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', ...(opts.headers || {}) },
  });
  return text ? JSON.parse(text) : null;
}

// "This operation was aborted" não diz nada: troca pelo motivo real (o site demorou mais que o limite).
function tempoEsgotado(url, ms) {
  let host = url;
  try { host = new URL(url).hostname; } catch { /* mantém a URL */ }
  return new Error(`tempo esgotado: ${host} não respondeu em ${Math.round(ms / 1000)} s (timeout)`);
}

// publico: true = endereço que veio de usuário ou de página de terceiro (só endereços públicos, ver url-segura.js; o erro
// não repete o conteúdo da resposta). maxBytes: para de baixar ao passar do tamanho.
async function getText(url, { retries = 3, timeoutMs = 45000, accept = '*/*', method = 'GET', body = undefined, headers = {}, publico = false, maxBytes = 100 * 1024 * 1024 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await (publico ? require('./url-segura').buscarPublico : buscar)(url, {
        method,
        body,
        headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; licitaok-sync/1.0)', ...headers, ...daFonte() },
        signal: ctrl.signal,
      });
      if (res.status === 204) return null; // sem conteúdo
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) {
        const body = await corpoTexto(res, 1024 * 1024).catch(() => '');
        const err = new Error(publico ? `HTTP ${res.status}` : `HTTP ${res.status}: ${body.slice(0, 300)}`);
        err.fatal = true;
        throw err;
      }
      return await corpoTexto(res, maxBytes);
    } catch (e) {
      lastErr = e.name === 'AbortError' ? tempoEsgotado(url, timeoutMs) : e;
      if (e.fatal || attempt === retries) break;
      await sleep(1500 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// Baixa um arquivo (PDF, página...) como bytes. Retorna { buf, tipo } (tipo = content-type sem parâmetros).
async function getBuffer(url, { timeoutMs = 45000, maxBytes = 25 * 1024 * 1024, publico = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await (publico ? require('./url-segura').buscarPublico : buscar)(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; licitaok/1.0)', ...daFonte() }, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await require('./url-segura').lerCorpo(res, maxBytes);
    return { buf, tipo: String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
  } finally {
    clearTimeout(timer);
  }
}

const pad = (n) => String(n).padStart(2, '0');
function ymd(d, sep = '') {
  return `${d.getFullYear()}${sep}${pad(d.getMonth() + 1)}${sep}${pad(d.getDate())}`;
}
function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}
// Data/hora sem fuso ("2026-12-21T09:00", "2026-12-21 09:00:00", "2026-12-21"), como mandam o PNCP e o Compras.gov,
// está no horário de Brasília. Sem isso o servidor (em UTC) gravava 3 h a mais: 09:00 aparecia como 06:00.
const SEM_FUSO = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;
function toDate(v) {
  if (!v) return null;
  const m = typeof v === 'string' ? SEM_FUSO.exec(v.trim()) : null;
  const d = m ? new Date(`${m[1]}T${m[2] || '00:00'}-03:00`) : new Date(v);
  return isNaN(d.getTime()) ? null : d;
}
function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
// Retorna o primeiro valor não vazio entre vários caminhos ("a.b.c").
function pick(obj, ...paths) {
  for (const p of paths) {
    const v = p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

module.exports = { comFonte, cabecalhosValidos, postForm, tempoEsgotado, getBuffer, getJson, getText, sleep, ymd, addDays, toDate, toNum, pick };
