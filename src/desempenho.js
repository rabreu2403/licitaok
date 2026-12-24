'use strict';
/**
 * Medição contínua do desempenho do próprio servidor (dez/2026, "app travando"), vista em GET /diag/processo.
 *
 *  - Atraso do servidor (event loop): quanto tempo o Node ficou ocupado sem poder atender ninguém. Acima de
 *    ~200 ms o site já parece lento; segundos = "travado". Causas típicas: ler PDF, cálculos longos em JS.
 *  - Memória do processo e conexões do banco (em uso, livres, pedidos esperando conexão).
 *  - Páginas lentas: as requisições mais demoradas da última hora (sem dados de usuário: só método, caminho e tempo).
 *
 * Guarda uma amostra por minuto das últimas 3 horas, só em memória (some ao reiniciar).
 */
const { monitorEventLoopDelay, PerformanceObserver } = require('perf_hooks');
const componentes = require('./componentes');
const vitais = require('./vitais');

const MINUTOS_GUARDADOS = 180;
const LENTA_MS = 1500;
const LENTAS_GUARDADAS = 40;

const atraso = monitorEventLoopDelay({ resolution: 20 });
let ligado = false;
const amostras = []; // [{ em, atraso_ms: { p50, p99, max }, memoria_mb: {...}, banco: {...}, requisicoes, lentas }]
let lentas = []; // [{ em, metodo, caminho, ms, status }]
const novoMinuto = () => ({ requisicoes: 0, lentas: 0, erros_5xx: 0, gc_ms: 0, gc_max_ms: 0 });
let minuto = novoMinuto();
let duracoes = []; // tempos (ms) das respostas do minuto, sem as conversas com os agentes, para src/vitais.js
let cpuAntes = process.cpuUsage();
let emAntes = performance.now();
let ocupacaoAntes = performance.eventLoopUtilization();
// O que está rodando em segundo plano (ex.: coleta de cada fonte), para ligar um atraso alto à sua causa.
const tarefas = new Map(); // nome -> início
let tarefasNoMinuto = new Set();
function tarefa(nome) {
  tarefas.set(nome, Date.now());
  tarefasNoMinuto.add(nome);
  return () => tarefas.delete(nome);
}

const mb = (b) => Math.round(b / 1048576);
const ms = (ns) => Math.round(ns / 1e6);

function estadoBanco() {
  try {
    const { pool } = require('./db');
    return { conexoes: pool.totalCount, livres: pool.idleCount, esperando: pool.waitingCount, maximo: pool.options.max };
  } catch { return null; }
}

function memoria() {
  const m = process.memoryUsage();
  return { rss: mb(m.rss), heap_usado: mb(m.heapUsed), heap_total: mb(m.heapTotal), externa: mb(m.external), buffers: mb(m.arrayBuffers) };
}

/** CPU do minuto: do processo (sobre todos os núcleos) e da thread principal, em %. */
function cpuDoMinuto() {
  const cpu = process.cpuUsage(cpuAntes);
  const passou = performance.now() - emAntes;
  const thread = performance.eventLoopUtilization(ocupacaoAntes).utilization * 100;
  cpuAntes = process.cpuUsage();
  emAntes = performance.now();
  ocupacaoAntes = performance.eventLoopUtilization();
  const um = (n) => Math.round(Math.min(100, n) * 10) / 10;
  return { cpu_pct: um(((cpu.user + cpu.system) / 1000 / passou / vitais.nucleos()) * 100), thread_pct: um(thread) };
}

function amostrar() {
  const cpu = cpuDoMinuto();
  const mem = memoria();
  vitais.receber({
    requisicoes: minuto.requisicoes, erros_5xx: minuto.erros_5xx, duracoes, atraso_p99: atraso.percentile(99) / 1e6, atraso_max: atraso.max / 1e6,
    ...cpu, rss_mb: mem.rss, heap_mb: mem.heap_usado, gc_ms: minuto.gc_ms, gc_max_ms: minuto.gc_max_ms,
  });
  duracoes = [];
  amostras.push({
    em: new Date().toISOString(),
    atraso_ms: { p50: ms(atraso.percentile(50)), p99: ms(atraso.percentile(99)), max: ms(atraso.max) },
    memoria_mb: mem,
    ...cpu,
    banco: estadoBanco(),
    ...minuto,
    gc_ms: Math.round(minuto.gc_ms),
    gc_max_ms: Math.round(minuto.gc_max_ms),
    tarefas: [...new Set([...tarefasNoMinuto, ...tarefas.keys()])],
  });
  if (amostras.length > MINUTOS_GUARDADOS) amostras.shift();
  componentes.registrar('servidor', 'Servidor ocupado', atraso.max / 1e6);
  atraso.reset();
  minuto = novoMinuto();
  tarefasNoMinuto = new Set();
  const corte = Date.now() - 3600_000;
  lentas = lentas.filter((l) => l.t > corte);
}

function iniciar() {
  if (ligado) return;
  ligado = true;
  atraso.enable();
  // Pausas da coleta de lixo (memória): se o atraso alto coincide com gc alto, a causa é memória, não processamento.
  try {
    new PerformanceObserver((lista) => {
      for (const e of lista.getEntries()) { minuto.gc_ms += e.duration; if (e.duration > minuto.gc_max_ms) minuto.gc_max_ms = e.duration; }
    }).observe({ entryTypes: ['gc'] });
  } catch { /* sem observador de gc */ }
  setInterval(amostrar, 60_000).unref();
}

// Conversas com os agentes: a resposta espera a IA escrever (uns 5 s), o que não é lentidão do site. Ficam fora do
// alerta "Respostas lentas"; o tempo delas continua no monitor, em Inteligência artificial e no Time de Licitação.
const esperaIA = (metodo, url) => metodo === 'POST' && /^\/time\/(sala\/mensagens|[^/]+\/chat)\/?$/.test(String(url).split('?')[0]);

/** Middleware: mede cada requisição e guarda as lentas (só o caminho, sem a query string). */
function medir(req, res, next) {
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const d = Number(process.hrtime.bigint() - t0) / 1e6;
    if (/^\/(static|diag|desempenho)\//.test(req.originalUrl)) return; // arquivos e diagnóstico não são uso do app
    minuto.requisicoes++;
    if (res.statusCode >= 500) minuto.erros_5xx++;
    if (duracoes.length < 5000 && !esperaIA(req.method, req.originalUrl)) duracoes.push(d);
    if (d < LENTA_MS) return;
    minuto.lentas++;
    lentas.push({ t: Date.now(), em: new Date().toISOString(), metodo: req.method, caminho: String(req.originalUrl || req.url).split('?')[0].slice(0, 200), ms: Math.round(d), status: res.statusCode });
    if (lentas.length > LENTAS_GUARDADAS * 3) lentas = lentas.sort((a, b) => b.ms - a.ms).slice(0, LENTAS_GUARDADAS);
  });
  // 'close' vem também quando a pessoa desiste de esperar e fecha a página: esse tempo conta.
  res.on('close', () => componentes.registrarRequisicao(req, res, Number(process.hrtime.bigint() - t0) / 1e6));
  next();
}

function situacao() {
  return {
    sobre: 'Atraso do servidor = tempo em que o Node ficou ocupado sem atender ninguém (acima de 200 ms já parece lento). Uma amostra por minuto, últimas 3 horas, só em memória.',
    no_ar_desde: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    processadores: (require('os').availableParallelism || (() => require('os').cpus().length))(),
    carga_media: require('os').loadavg().map((n) => Math.round(n * 100) / 100),
    agora: {
      atraso_ms: { p50: ms(atraso.percentile(50)), p99: ms(atraso.percentile(99)), max: ms(atraso.max) },
      memoria_mb: memoria(),
      banco: estadoBanco(),
      tarefas: [...tarefas].map(([nome, desde]) => ({ nome, desde: new Date(desde).toISOString() })),
    },
    paginas_lentas_ultima_hora: [...lentas].sort((a, b) => b.ms - a.ms).slice(0, LENTAS_GUARDADAS).map(({ t, ...l }) => l),
    por_minuto: [...amostras].reverse(),
  };
}

module.exports = { iniciar, medir, situacao, amostrar, tarefa };
