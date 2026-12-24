'use strict';
/**
 * Sinais vitais do Node.js e alertas (Plataforma > Desempenho), pedidos pelo Roberto em dez/2026:
 *  - Latência e vazão: tempo de resposta e requisições por minuto; atraso do event loop.
 *  - Memória: RSS (total do processo) e heap usado; uso que não volta depois da limpeza = possível vazamento.
 *  - CPU: do processo (sobre todos os núcleos) e da thread principal (tarefa síncrona pesada segura todo mundo).
 *  - Erros: respostas 5xx e exceções não tratadas (inclui unhandled promise rejection).
 *
 * src/desempenho.js entrega uma amostra por minuto; aqui ela é gravada (desempenho_minutos), comparada com os
 * limites e vira alerta (desempenho_alertas). O alerta abre quando a condição se repete por alguns minutos e
 * fecha depois de 5 minutos normais, para não abrir e fechar a cada pico. Aparece no menu Plataforma ("!") e, se
 * ligado na tela, vai por e-mail aos administradores da plataforma.
 */
const os = require('os');
const v8 = require('v8');
const path = require('path');
const db = { query: (...a) => require('./db').query(...a) };

const MIN = 60_000;
const DIAS_GUARDADOS = 35;
const NORMAIS_PARA_FECHAR = 5;
const HORAS_EXCECAO = 6; // o aviso de exceção não tratada fica visível por este tempo
const LIMITES = {
  latencia_ms: [1500, 4000], // 95% das respostas dos últimos 10 min (mínimo de 10 respostas), sem as conversas com os agentes
  lentas_min: 3, // com pouco uso, os 95% são a resposta mais lenta: uma página só não abre o alerta
  atraso_ms: [200, 1000], // p99 do event loop
  cpu_pct: 80, thread_pct: 80, minutos_cpu: 5, // picos prolongados
  heap_pct: 85, // do limite do V8: perto disso o processo cai por falta de memória
  erros_pct: 5, erros_min: 3, // 5xx em 10 min
  vazamento_horas: 6, vazamento_pct: 30, vazamento_mb: 50,
};
const TIPOS = {
  latencia: 'Respostas lentas', event_loop: 'Event loop atrasado', cpu: 'CPU alta', thread: 'Thread principal ocupada',
  heap: 'Memória perto do limite', vazamento: 'Possível vazamento de memória', erros: 'Erros 5xx', excecao: 'Exceção não tratada',
  pg_conexoes: 'Postgres: conexões no limite', pg_travas: 'Postgres: consultas travadas', pg_consulta: 'Postgres: consulta muito longa', pg_deadlock: 'Postgres: deadlock',
};

let ligado = false;
let processo = 'site';
let amostras = []; // últimos 10 minutos: { requisicoes, erros_5xx, duracoes, ... }
let pisos = []; // menor heap de cada hora: [{ hora, mb }]
const abertos = new Map(); // tipo -> { id, nivel, normais, inicio }

const heapLimiteMb = () => Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
const nucleos = () => (os.availableParallelism ? os.availableParallelism() : os.cpus().length);

function p95(lista) {
  if (!lista.length) return null;
  const o = [...lista].sort((a, b) => a - b);
  return o[Math.min(o.length - 1, Math.ceil(o.length * 0.95) - 1)];
}

/** Só o menor uso de cada hora conta: o heap sobe e desce o tempo todo, e o "piso" é o que sobra após a limpeza. */
function vazamento(horas) {
  const n = LIMITES.vazamento_horas;
  if (horas.length < n) return null;
  const h = horas.slice(-n).map((x) => x.mb);
  const sobe = h.every((v, i) => !i || v > h[i - 1]);
  const ganho = h[n - 1] - h[0];
  return sobe && ganho >= LIMITES.vazamento_mb && ganho >= (h[0] * LIMITES.vazamento_pct) / 100 ? { de: h[0], ate: h[n - 1], horas: n } : null;
}

/** Condições fora do normal agora. janela: amostras por minuto, da mais antiga à mais nova. Devolve [{ tipo, nivel, detalhe }]. */
function avaliar(janela, horas = [], limiteHeap = heapLimiteMb()) {
  const out = [];
  const ult = (n) => janela.slice(-n);
  const dez = ult(10);
  const duracoes = dez.flatMap((a) => a.duracoes || []);
  const lat = duracoes.length >= 10 ? p95(duracoes) : null;
  const acima = (limite) => duracoes.filter((d) => d > limite).length;
  const passou = (limite) => lat > limite && acima(limite) >= LIMITES.lentas_min;
  const [atencao, critico] = LIMITES.latencia_ms;
  if (passou(atencao)) {
    out.push({ tipo: 'latencia', nivel: passou(critico) ? 'critico' : 'atencao', detalhe: `95% das respostas dos últimos 10 minutos levaram até ${(lat / 1000).toFixed(1).replace('.', ',')} s (${acima(atencao)} de ${duracoes.length} respostas lentas).` });
  }
  const cinco = ult(5);
  const atrasados = cinco.filter((a) => a.atraso_p99 >= LIMITES.atraso_ms[0]);
  if (atrasados.length >= 3) {
    const pior = Math.max(...atrasados.map((a) => a.atraso_p99));
    out.push({ tipo: 'event_loop', nivel: pior >= LIMITES.atraso_ms[1] ? 'critico' : 'atencao', detalhe: `Atraso do event loop de até ${Math.round(pior)} ms em ${atrasados.length} dos últimos 5 minutos.` });
  }
  const seguidos = ult(LIMITES.minutos_cpu);
  if (seguidos.length === LIMITES.minutos_cpu) {
    if (seguidos.every((a) => a.cpu_pct >= LIMITES.cpu_pct)) out.push({ tipo: 'cpu', nivel: 'critico', detalhe: `CPU acima de ${LIMITES.cpu_pct}% por ${LIMITES.minutos_cpu} minutos seguidos.` });
    if (seguidos.every((a) => a.thread_pct >= LIMITES.thread_pct)) out.push({ tipo: 'thread', nivel: 'critico', detalhe: `Thread principal acima de ${LIMITES.thread_pct}% por ${LIMITES.minutos_cpu} minutos: alguma tarefa síncrona pesada está segurando o site.` });
  }
  const tres = ult(3);
  if (tres.length === 3 && tres.every((a) => a.heap_mb >= (limiteHeap * LIMITES.heap_pct) / 100)) {
    out.push({ tipo: 'heap', nivel: 'critico', detalhe: `Heap em ${tres[2].heap_mb} MB, de um limite de ${limiteHeap} MB. Ao chegar no limite o app reinicia.` });
  }
  const v = vazamento(horas);
  if (v) out.push({ tipo: 'vazamento', nivel: 'atencao', detalhe: `O mínimo de memória só subiu nas últimas ${v.horas} horas: de ${v.de} para ${v.ate} MB, mesmo depois da limpeza.` });
  const req = dez.reduce((s, a) => s + a.requisicoes, 0);
  const err = dez.reduce((s, a) => s + a.erros_5xx, 0);
  if (err >= LIMITES.erros_min && err / req >= LIMITES.erros_pct / 100) {
    out.push({ tipo: 'erros', nivel: err / req >= 0.2 ? 'critico' : 'atencao', detalhe: `${err} de ${req} respostas com erro 5xx nos últimos 10 minutos.` });
  }
  return out;
}

async function avisarPorEmail(tipo, detalhe) {
  const { rows: [cfg] } = await db.query('SELECT alerta_email FROM desempenho_config WHERE id = 1');
  if (!cfg || !cfg.alerta_email) return;
  const email = require('./email');
  const link = `${require('./alertas').appUrl()}/plataforma/desempenho`;
  const { rows } = await db.query('SELECT email FROM users WHERE is_platform_admin AND active');
  for (const u of rows) {
    await email.enviar({
      para: u.email, assunto: `LicitaOK: ${TIPOS[tipo]}`, tipo: 'alerta_desempenho',
      html: email.html({ titulo: TIPOS[tipo], paragrafos: [email.esc(detalhe)], botao: { href: link, texto: 'Ver o desempenho' }, rodape: 'Para não receber estes avisos, desligue o e-mail em Plataforma > Desempenho.' }),
      texto: `${TIPOS[tipo]}\n${detalhe}\n${link}`,
    });
  }
}

async function atualizarAlertas(condicoes) {
  const porTipo = new Map(condicoes.map((c) => [c.tipo, c]));
  for (const [tipo, a] of [...abertos]) {
    if (tipo === 'excecao') {
      if (Date.now() - a.inicio < HORAS_EXCECAO * 60 * MIN) continue;
    } else if (porTipo.has(tipo)) { a.normais = 0; continue; } else if (++a.normais < NORMAIS_PARA_FECHAR) continue;
    abertos.delete(tipo);
    await db.query('UPDATE desempenho_alertas SET fim = now() WHERE id = $1', [a.id]);
  }
  for (const c of condicoes) {
    const a = abertos.get(c.tipo);
    if (a && (a.nivel === 'critico' || c.nivel === a.nivel)) continue;
    if (a) { // piorou: atualiza o mesmo alerta
      a.nivel = c.nivel;
      await db.query('UPDATE desempenho_alertas SET nivel = $2, detalhe = $3 WHERE id = $1', [a.id, c.nivel, c.detalhe]);
      continue;
    }
    const { rows: [r] } = await db.query('INSERT INTO desempenho_alertas (tipo, nivel, detalhe) VALUES ($1, $2, $3) RETURNING id, inicio', [c.tipo, c.nivel, c.detalhe]);
    abertos.set(c.tipo, { id: r.id, nivel: c.nivel, normais: 0, inicio: new Date(r.inicio).getTime() });
    avisarPorEmail(c.tipo, c.detalhe).catch((e) => console.error('[vitais] e-mail do alerta:', e.message));
  }
}

// Quanto a hospedagem segurou o processador desde a última amostra. Vale para o contêiner inteiro: só o site grava.
let contidoAntes = null;
function contidoNoMinuto() {
  if (processo !== 'site') return null;
  const agora = require('./cgroup').contidoMs();
  const d = agora === null || contidoAntes === null ? null : Math.max(0, agora - contidoAntes);
  contidoAntes = agora;
  return d;
}

/** Uma amostra por minuto, de src/desempenho.js. */
async function receber(a) {
  if (!ligado) return;
  if (processo === 'site') {
    amostras.push(a);
    if (amostras.length > 10) amostras.shift();
    const hora = Math.floor(Date.now() / (60 * MIN));
    const ultima = pisos[pisos.length - 1];
    if (ultima && ultima.hora === hora) ultima.mb = Math.min(ultima.mb, a.heap_mb); else pisos.push({ hora, mb: a.heap_mb });
    if (pisos.length > 24) pisos.shift();
  }
  try {
    await db.query(
      `INSERT INTO desempenho_minutos (processo, requisicoes, erros_5xx, latencia_p95, atraso_p99, atraso_max, cpu_pct, thread_pct, rss_mb, heap_mb, gc_ms, gc_max_ms, contido_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [processo, a.requisicoes, a.erros_5xx, p95(a.duracoes || []), a.atraso_p99, a.atraso_max, a.cpu_pct, a.thread_pct, a.rss_mb, a.heap_mb, a.gc_ms, a.gc_max_ms, contidoNoMinuto()]);
    // A hora atual ainda não terminou: o mínimo dela só vale para a conta do vazamento quando fechar.
    if (processo !== 'site') return;
    const doBanco = await require('./postgres-saude').amostrar().catch((e) => { console.error('[vitais] Postgres:', e.message); return []; });
    await atualizarAlertas([...avaliar(amostras, pisos.slice(0, -1)), ...doBanco]);
  } catch (e) { console.error('[vitais] amostra do minuto:', e.message); }
}

/** Onde a exceção aconteceu, sem o texto da mensagem (que pode trazer dado de usuário; ele fica só no console). */
function resumoExcecao(e, origem) {
  const tipo = [(e && e.name) || typeof e, e && e.code].filter(Boolean).join(' ');
  const raiz = path.join(__dirname, '..');
  const linha = String((e && e.stack) || '').split('\n').find((l) => l.includes(__dirname) || (l.includes(raiz) && !l.includes('node_modules')));
  const onde = linha ? (/([^\s(]+:\d+):\d+\)?$/.exec(linha.trim()) || [])[1] : null;
  return `${origem === 'unhandledRejection' ? 'Promise rejeitada sem tratamento' : 'Exceção sem tratamento'}: ${tipo}${onde ? ` em ${onde.replace(`${raiz}${path.sep}`, '')}` : ''}. O app reiniciou.`;
}

/** O Node encerra o processo numa exceção não tratada. Continua assim: aqui só se registra antes (até 2 s). */
let caindo = false;
function aoFalhar(e, origem) {
  console.error(`[${origem}]`, e);
  if (caindo) return;
  caindo = true;
  const sair = () => process.exit(1);
  setTimeout(sair, 2000);
  const detalhe = processo === 'coleta' ? resumoExcecao(e, origem).replace('O app reiniciou', 'A coleta reiniciou') : resumoExcecao(e, origem);
  db.query("INSERT INTO desempenho_alertas (tipo, nivel, detalhe) VALUES ('excecao', 'critico', $1)", [detalhe]).then(sair, sair);
}

/** Uma promise rejeitada sem tratamento (p.ex. num handler de evento do WhatsApp) NÃO deixa o processo em
 *  estado indefinido como uma exceção síncrona: registra-se no console e segue, em vez de derrubar o site. */
function aoRejeitar(e) {
  console.error('[unhandledRejection]', e);
}

async function retomar() {
  await db.query("UPDATE desempenho_alertas SET fim = now() WHERE fim IS NULL AND (tipo <> 'excecao' OR inicio < now() - make_interval(hours => $1))", [HORAS_EXCECAO]);
  const { rows } = await db.query("SELECT id, nivel, inicio, detalhe, inicio > now() - interval '10 minutes' AS nova FROM desempenho_alertas WHERE fim IS NULL ORDER BY id DESC");
  if (!rows.length) return;
  abertos.set('excecao', { id: rows[0].id, nivel: 'critico', normais: 0, inicio: new Date(rows[0].inicio).getTime() });
  if (rows.length > 1) await db.query('UPDATE desempenho_alertas SET fim = now() WHERE id = ANY($1)', [rows.slice(1).map((r) => r.id)]);
  if (rows[0].nova) await avisarPorEmail('excecao', rows[0].detalhe);
}

async function limparAntigas() {
  await db.query(`DELETE FROM desempenho_minutos WHERE em < now() - interval '${DIAS_GUARDADOS} days'`);
  await db.query(`DELETE FROM desempenho_postgres WHERE em < now() - interval '${DIAS_GUARDADOS} days'`);
  await db.query("DELETE FROM desempenho_alertas WHERE fim < now() - interval '180 days'");
  await require('./sources/edicoes-lidas').limpar();
  await db.query("DELETE FROM diag_consultas WHERE criado_em < now() - interval '90 days'");
  await db.query("DELETE FROM ia_perguntas_dia WHERE dia < current_date - 30");
}

function iniciar({ coleta = false } = {}) {
  if (ligado) return;
  ligado = true;
  processo = coleta ? 'coleta' : 'site';
  process.on('uncaughtException', aoFalhar); // exceção síncrona: estado indefinido -> registra e reinicia
  process.on('unhandledRejection', aoRejeitar); // rejeição sem tratamento: registra e segue, sem derrubar o processo
  if (coleta) return;
  retomar().catch((e) => console.error('[vitais] retomar alertas:', e.message));
  const limpar = () => limparAntigas().catch((e) => console.error('[vitais] limpeza:', e.message));
  setTimeout(limpar, 11 * MIN).unref();
  setInterval(limpar, 24 * 60 * MIN).unref();
}

/** Middleware: alertas abertos para o "!" do menu. Só memória, sem consulta ao banco. */
function contador(req, res, next) {
  res.locals.desempenhoAlertas = req.user && req.user.is_platform_admin ? abertos.size : 0;
  next();
}

/** Série e resumo por período para a tela. p = { intervalo, passo } de src/componentes.js. */
async function resumo(p) {
  const [{ rows }, { rows: alertas }, { rows: [cfg] }, { rows: [u] }] = await Promise.all([
    db.query(`SELECT processo, (floor(extract(epoch FROM em) / $2::int) * $2::int)::bigint AS passo, count(*)::int AS minutos,
                     sum(requisicoes)::int AS requisicoes, max(requisicoes)::int AS req_pico, sum(erros_5xx)::int AS erros_5xx,
                     max(atraso_p99) AS atraso_p99, max(atraso_max) AS atraso_max,
                     avg(cpu_pct) AS cpu_media, max(cpu_pct) AS cpu_max, max(thread_pct) AS thread_max, sum(contido_ms) AS contido_ms, max(contido_ms) AS contido_max,
                     max(rss_mb)::int AS rss_max, max(heap_mb)::int AS heap_max, min(heap_mb)::int AS heap_min, sum(gc_ms) AS gc_ms, max(gc_max_ms) AS gc_max
                FROM desempenho_minutos WHERE em > now() - $1::interval GROUP BY 1, 2 ORDER BY 2`, [p.intervalo, p.passo]),
    db.query('SELECT tipo, nivel, detalhe, inicio, fim FROM desempenho_alertas WHERE fim IS NULL OR inicio > now() - $1::interval ORDER BY fim IS NULL DESC, id DESC LIMIT 50', [p.intervalo]),
    db.query('SELECT alerta_email FROM desempenho_config WHERE id = 1'),
    db.query("SELECT * FROM desempenho_minutos WHERE processo = 'site' ORDER BY em DESC LIMIT 1"),
  ]);
  return {
    site: rows.filter((r) => r.processo === 'site'), coleta: rows.filter((r) => r.processo === 'coleta'), ultima: u || null,
    alertas: alertas.map((a) => ({ ...a, titulo: TIPOS[a.tipo] || a.tipo })), alertaEmail: !!(cfg && cfg.alerta_email),
    emailConfigurado: require('./email').configurado(), limites: LIMITES, heapLimiteMb: heapLimiteMb(), nucleos: nucleos(),
  };
}

async function salvarConfig(alertaEmail, userId) {
  await db.query('UPDATE desempenho_config SET alerta_email = $1, atualizado_em = now(), atualizado_por = $2 WHERE id = 1', [!!alertaEmail, userId || null]);
}

module.exports = { iniciar, receber, avaliar, vazamento, atualizarAlertas, resumoExcecao, contador, resumo, salvarConfig, limparAntigas, nucleos, LIMITES, TIPOS, abertos };
