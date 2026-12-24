'use strict';
// Monitor da marca no INPI.
// Fonte: a Revista da Propriedade Industrial (RPI), publicada toda terça-feira em
// https://revistas.inpi.gov.br/rpi/. A seção V (Marcas) sai em XML compactado (txt/RM<número>.zip).
// Cada RPI nova é baixada uma vez, procuramos os processos monitorados e guardamos os despachos.
// A busca de processos do INPI (pePI) exige login e captcha, por isso não é usada aqui.
const zlib = require('zlib');
// P13: inflar o XML (dezenas de MB) de forma assíncrona roda na threadpool do libuv, fora da thread do site.
const inflateRaw = require('util').promisify(zlib.inflateRaw);
// db é carregado sob demanda (o módulo também é usado nos testes, sem banco).
const db = { query: (...a) => require('./db').query(...a) };

const BASE = 'https://revistas.inpi.gov.br';
const RPI_REFERENCIA = { numero: 2917, data: Date.UTC(2026, 11, 1) }; // RPI 2917 = terça 01/12/2026
const SEMANA = 7 * 24 * 3600 * 1000;
const MAX_POR_RODADA = 12;

let rodando = null;
let ultimaRodada = null; // { inicio, fim, msg, erro }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function baixar(url, { tentativas = 3, timeoutMs = 120000, binario = false } = {}) {
  let ultimo;
  for (let i = 0; i < tentativas; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; licitaok-inpi/1.0)' }, signal: ctrl.signal });
      if (res.status === 404) { const e = new Error('ainda não publicada (HTTP 404)'); e.naoPublicada = true; throw e; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return binario ? Buffer.from(await res.arrayBuffer()) : await res.text();
    } catch (e) {
      ultimo = e;
      if (e.naoPublicada) break;
      await sleep(2000 * 2 ** i);
    } finally { clearTimeout(t); }
  }
  throw ultimo;
}

// Lê o primeiro arquivo .xml de um .zip (usa o diretório central, que sempre traz os tamanhos).
async function xmlDoZip(zip) {
  let fim = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { fim = i; break; }
  }
  if (fim < 0) throw new Error('arquivo .zip inválido');
  const total = zip.readUInt16LE(fim + 10);
  let p = zip.readUInt32LE(fim + 16);
  for (let k = 0; k < total; k++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) break;
    const metodo = zip.readUInt16LE(p + 10);
    const tamComp = zip.readUInt32LE(p + 20);
    const nLen = zip.readUInt16LE(p + 28), xLen = zip.readUInt16LE(p + 30), cLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const nome = zip.slice(p + 46, p + 46 + nLen).toString('latin1');
    p += 46 + nLen + xLen + cLen;
    if (!/\.xml$/i.test(nome)) continue;
    const ini = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const dados = zip.slice(ini, ini + tamComp);
    if (metodo === 0) return dados;
    if (metodo === 8) return inflateRaw(dados);
    throw new Error(`compressão ${metodo} não suportada`);
  }
  throw new Error('nenhum XML dentro do .zip');
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const entidades = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENT[e] !== undefined ? ENT[e] : m;
});
const attr = (tag, nome) => { const m = new RegExp(`${nome}="([^"]*)"`).exec(tag); return m ? entidades(m[1]) : ''; };

function codificacao(xml) {
  const m = /encoding="([^"]+)"/i.exec(xml.slice(0, 200).toString('latin1'));
  return m && /8859|latin/i.test(m[1]) ? 'latin1' : 'utf8';
}

// Procura os processos no XML da RPI (sem converter o XML inteiro em texto, que pode passar de 50 MB).
function procurar(xml, numeros) {
  const enc = codificacao(xml);
  const cab = xml.slice(0, 300).toString(enc);
  const dataTxt = /<revista[^>]*data="(\d{2})\/(\d{2})\/(\d{4})"/.exec(cab);
  const data = dataTxt ? `${dataTxt[3]}-${dataTxt[2]}-${dataTxt[1]}` : null;
  const achados = [];
  for (const numero of numeros) {
    const agulha = Buffer.from(`<processo numero="${numero}"`);
    let i = xml.indexOf(agulha);
    while (i >= 0) {
      let f = xml.indexOf('</processo>', i);
      if (f < 0) f = xml.length;
      const bloco = xml.slice(i, f).toString(enc);
      const antes = achados.length;
      const re = /<despacho\b([^>]*?)(\/>|>([\s\S]*?)<\/despacho>)/g;
      let m;
      while ((m = re.exec(bloco))) {
        const compl = m[3] ? /<texto-complementar>([\s\S]*?)<\/texto-complementar>/.exec(m[3]) : null;
        achados.push({ processo: numero, codigo: attr(m[1], 'codigo'), nome: attr(m[1], 'nome'), complemento: compl ? entidades(compl[1]).trim() : null });
      }
      if (achados.length === antes) achados.push({ processo: numero, codigo: '', nome: 'Processo citado na RPI', complemento: null });
      i = xml.indexOf(agulha, f);
    }
  }
  return { data, achados };
}

// Despachos que pedem atenção (prazo para o titular agir ou risco ao pedido).
const ATENCAO = /exig|oposi[cç][aã]o(?! de terceiros)|indefer|sobrest|arquiv|nulidade|recurso|caduc|anula|cancelad|extin|notifica|of[ií]cio/i;
function exigeAcao(d) {
  const t = `${d.nome} ${d.complemento || ''}`;
  if (/publica[cç][aã]o de pedido/i.test(d.nome)) return false;
  return ATENCAO.test(t);
}

// Orientação geral (não substitui a leitura do despacho na RPI).
function orientacao(d) {
  const n = String(d.nome || '');
  if (/publica[cç][aã]o de pedido/i.test(n)) return 'Pedido publicado. Terceiros têm 60 dias para apresentar oposição. Nada a fazer agora.';
  if (/exig/i.test(n)) return 'Há uma exigência: responda pelo e-INPI dentro do prazo (em geral 60 dias da publicação), senão o pedido pode ser arquivado.';
  if (/oposi/i.test(n)) return 'Alguém apresentou oposição: você pode se manifestar pelo e-INPI em até 60 dias da publicação.';
  if (/sobrest/i.test(n)) return 'Exame suspenso, normalmente aguardando outro processo. Acompanhe.';
  if (/indefer/i.test(n)) return 'Pedido indeferido: cabe recurso em até 60 dias da publicação.';
  if (/arquiv/i.test(n)) return 'Pedido arquivado: confira o motivo e se ainda cabe restauração ou recurso.';
  if (/deferimento/i.test(n)) return 'Pedido deferido: pague a taxa de concessão no prazo (em geral 60 dias), senão o pedido é arquivado.';
  if (/concess/i.test(n)) return 'Registro concedido. A marca vale por 10 anos a partir da concessão.';
  return 'Leia o despacho na RPI para ver se há prazo a cumprir.';
}

function rpiEstimada(agora = Date.now()) {
  return RPI_REFERENCIA.numero + Math.floor((agora - RPI_REFERENCIA.data) / SEMANA);
}

async function ultimaPublicada() {
  try {
    const html = await baixar(`${BASE}/rpi/`, { tentativas: 2, timeoutMs: 30000 });
    const nums = [...html.matchAll(/RM(\d{4,5})\.zip/g)].map((m) => Number(m[1]));
    if (nums.length) return Math.max(...nums);
  } catch (e) { console.warn('[inpi] página da RPI indisponível, usando a data:', e.message); }
  return rpiEstimada();
}

async function lerRpi(numero, numeros) {
  const zip = await baixar(`${BASE}/txt/RM${numero}.zip`, { binario: true });
  return procurar(await xmlDoZip(zip), numeros);
}

async function verificar({ log = console.log } = {}) {
  if (rodando) return rodando;
  rodando = (async () => {
    const inicio = new Date();
    try {
      const { rows: procs } = await db.query('SELECT numero, rpi_inicial FROM inpi_processos');
      if (!procs.length) { ultimaRodada = { inicio, fim: new Date(), msg: 'nenhum processo monitorado' }; return ultimaRodada; }
      const primeira = Math.min(...procs.map((p) => p.rpi_inicial || rpiEstimada()));
      const ultima = await ultimaPublicada();
      const { rows: lidas } = await db.query(
        "SELECT numero FROM inpi_rpi_lidas WHERE numero BETWEEN $1 AND $2 AND (erro IS NULL OR lida_em > now() - interval '12 hours')",
        [primeira, ultima]);
      const feitas = new Set(lidas.map((r) => r.numero));
      const pendentes = [];
      for (let n = ultima; n >= primeira && pendentes.length < MAX_POR_RODADA; n--) if (!feitas.has(n)) pendentes.push(n);
      pendentes.reverse();
      let novos = 0;
      for (const n of pendentes) {
        const alvo = procs.filter((p) => !p.rpi_inicial || p.rpi_inicial <= n).map((p) => p.numero);
        try {
          const { data, achados } = await lerRpi(n, alvo);
          for (const a of achados) {
            const r = await db.query(
              `INSERT INTO inpi_movimentos (processo, rpi, data_rpi, codigo, nome, complemento, exige_acao)
               VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (processo, rpi, codigo) DO NOTHING RETURNING id`,
              [a.processo, n, data, a.codigo, a.nome, a.complemento, exigeAcao(a)]);
            if (r.rowCount) {
              novos++;
              await db.query('UPDATE inpi_processos SET situacao = $2, situacao_rpi = $3 WHERE numero = $1 AND (situacao_rpi IS NULL OR situacao_rpi <= $3)', [a.processo, a.nome, n]);
            }
          }
          await db.query(`INSERT INTO inpi_rpi_lidas (numero, data_rpi, achados, erro, lida_em) VALUES ($1,$2,$3,NULL,now())
                          ON CONFLICT (numero) DO UPDATE SET data_rpi = EXCLUDED.data_rpi, achados = EXCLUDED.achados, erro = NULL, lida_em = now()`,
            [n, data, achados.length]);
          log(`[inpi] RPI ${n}: ${achados.length} despacho(s) dos processos monitorados`);
        } catch (e) {
          await db.query(`INSERT INTO inpi_rpi_lidas (numero, erro, lida_em) VALUES ($1,$2,now())
                          ON CONFLICT (numero) DO UPDATE SET erro = EXCLUDED.erro, lida_em = now()`, [n, String(e.message).slice(0, 300)]);
          console.warn(`[inpi] RPI ${n}: ${e.message}`);
        }
      }
      ultimaRodada = { inicio, fim: new Date(), msg: pendentes.length ? `${pendentes.length} RPI(s) lida(s), ${novos} movimentação(ões) nova(s)` : `nada novo (última RPI: ${ultima})` };
    } catch (e) {
      ultimaRodada = { inicio, fim: new Date(), erro: e.message };
      console.error('[inpi] falha:', e);
    } finally { rodando = null; }
    return ultimaRodada;
  })();
  return rodando;
}

function iniciar() {
  const tick = () => verificar().catch((e) => console.error('[inpi]', e));
  setTimeout(tick, 2 * 60_000);
  setInterval(tick, 6 * 3600_000); // a cada 6 horas; cada RPI só é baixada uma vez
}

async function pendentes() {
  const { rows: [r] } = await db.query('SELECT count(*)::int AS n, bool_or(exige_acao) AS acao FROM inpi_movimentos WHERE ciente_em IS NULL');
  return { n: r.n, acao: !!r.acao };
}

// Middleware: alerta no item "Plataforma" do menu para o administrador da plataforma.
async function contador(req, res, next) {
  res.locals.inpiPendentes = 0;
  if (!req.user || !req.user.is_platform_admin || !require('./middleware').ehPagina(req)) return next();
  try {
    const p = await pendentes();
    res.locals.inpiPendentes = p.n;
    res.locals.inpiAcao = p.acao;
  } catch (e) { console.warn('[inpi] contador:', e.message); }
  next();
}

const estado = () => ({ rodando: !!rodando, ultimaRodada });

module.exports = { verificar, iniciar, contador, pendentes, estado, procurar, xmlDoZip, exigeAcao, orientacao, rpiEstimada, BASE };
