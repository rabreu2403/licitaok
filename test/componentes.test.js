'use strict';
// Monitor de desempenho por componente (src/componentes.js) e sinais vitais/alertas (src/vitais.js).
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const C = require('../src/componentes');
const V = require('../src/vitais');

const minuto = (o = {}) => ({ requisicoes: 5, erros_5xx: 0, duracoes: [100, 100], atraso_p99: 20, cpu_pct: 5, thread_pct: 5, heap_mb: 130, ...o });
const janela = (n, o) => Array.from({ length: n }, () => minuto(o));
const tipos = (l) => l.map((x) => x.tipo);

test('percentil: estimado pela faixa e nunca acima do máximo', () => {
  const faixas = new Array(C.FAIXAS.length + 1).fill(0);
  faixas[3] = 90; faixas[7] = 10; // 90 medidas entre 50 e 100 ms, 10 entre 1 e 2,5 s
  const p = C.percentil({ faixas, max_ms: 2000 });
  assert.ok(p > 1000 && p <= 2000, String(p));
  assert.ok(C.percentil({ faixas, max_ms: 2000 }, 0.5) <= 100);
  assert.equal(C.percentil({ faixas: faixas.map(() => 0), max_ms: 0 }), null);
});

test('situação: tempo, erros, poucas medidas e serviço externo', () => {
  const def = { limites: [100, 1000] };
  assert.equal(C.avaliar(def, { n: 10, erros: 0, p95: 50 }), 'ok');
  assert.equal(C.avaliar(def, { n: 10, erros: 0, p95: 500 }), 'atencao');
  assert.equal(C.avaliar(def, { n: 10, erros: 0, p95: 5000 }), 'critico');
  assert.equal(C.avaliar(def, { n: 1, erros: 0, p95: 5000 }), 'poucos');
  assert.equal(C.avaliar(def, { n: 10, erros: 4, p95: 50 }), 'critico');
  assert.equal(C.avaliar({ ...def, externo: true }, { n: 10, erros: 4, p95: 50 }), 'atencao');
  assert.equal(C.avaliar(def, null), 'sem_dados');
});

test('consulta vira nome sem dado nenhum dela; o próprio monitor e transações ficam de fora', () => {
  assert.equal(C.nomeConsulta("SELECT * FROM licitacoes WHERE objeto = 'segredo'"), 'Ler licitacoes');
  assert.equal(C.nomeConsulta('SELECT extract(epoch FROM created_at) FROM users'), 'Ler users');
  assert.equal(C.nomeConsulta('INSERT INTO "session" (sid) VALUES ($1)'), 'Gravar session');
  assert.equal(C.nomeConsulta('BEGIN'), null);
  assert.equal(C.nomeConsulta('SELECT 1 FROM desempenho_componentes'), null);
});

test('alertas: normal não abre; cada pilar abre com a condição repetida', () => {
  assert.deepEqual(V.avaliar(janela(10), [], 2000), []);
  assert.deepEqual(tipos(V.avaliar(janela(10, { duracoes: [2000, 2000] }), [], 2000)), ['latencia']);
  assert.deepEqual(V.avaliar([...janela(9), minuto({ atraso_p99: 3000, cpu_pct: 99, thread_pct: 99 })], [], 2000), [], 'um pico só não alerta');
  assert.deepEqual(tipos(V.avaliar(janela(3, { atraso_p99: 300 }), [], 2000)), ['event_loop']);
  assert.deepEqual(tipos(V.avaliar(janela(5, { cpu_pct: 85, thread_pct: 90 }), [], 2000)), ['cpu', 'thread']);
  assert.deepEqual(tipos(V.avaliar(janela(3, { heap_mb: 1800 }), [], 2000)), ['heap']);
  assert.deepEqual(tipos(V.avaliar(janela(10, { erros_5xx: 1 }), [], 2000)), ['erros']);
});

test('respostas lentas: só alerta com 3 ou mais acima do limite, em cada nível', () => {
  const nivel = (...lentas) => (V.avaliar([minuto({ duracoes: [...Array(9).fill(100), ...lentas] })], [], 2000)[0] || {}).nivel;
  assert.equal(nivel(9000), undefined, 'uma página lenta só');
  assert.equal(nivel(9000, 9000), undefined);
  assert.equal(nivel(2000, 2000, 2000), 'atencao');
  assert.equal(nivel(2000, 2000, 9000), 'atencao', 'uma muito lenta não torna crítico');
  assert.equal(nivel(9000, 9000, 9000), 'critico');
  assert.deepEqual(V.avaliar([minuto({ duracoes: [...Array(97).fill(100), 9000, 9000, 9000] })], [], 2000), [], 'poucas entre muitas');
});

test('respostas lentas: a conversa com os agentes não conta; as outras respostas contam', () => {
  const { EventEmitter } = require('node:events');
  const D = require('../src/desempenho');
  const original = V.receber;
  let recebido;
  V.receber = (a) => { recebido = a; };
  try {
    const pedir = (method, originalUrl, statusCode = 200) => {
      const res = Object.assign(new EventEmitter(), { statusCode });
      D.medir({ method, originalUrl }, res, () => {});
      res.emit('finish');
    };
    pedir('POST', '/time/alana/chat');
    pedir('POST', '/time/sala/mensagens?x=1', 500);
    D.amostrar();
    assert.deepEqual([recebido.requisicoes, recebido.erros_5xx, recebido.duracoes.length], [2, 1, 0], 'volume e erros continuam contando');
    for (const [m, u] of [['GET', '/time'], ['GET', '/time/alana/chat'], ['GET', '/time/sala/mensagens'], ['POST', '/time/alana/chat/limpar'], ['POST', '/a-verificar/1/decidir']]) pedir(m, u);
    D.amostrar();
    assert.equal(recebido.duracoes.length, 5);
  } finally { V.receber = original; }
});

test('vazamento: só quando o mínimo de cada hora sobe sem parar', () => {
  const h = (l) => l.map((mb, hora) => ({ hora, mb }));
  assert.ok(V.vazamento(h([100, 120, 140, 160, 180, 200])));
  assert.equal(V.vazamento(h([100, 120, 140, 130, 180, 200])), null, 'a limpeza devolveu memória');
  assert.equal(V.vazamento(h([100, 101, 102, 103, 104, 105])), null, 'crescimento pequeno');
});

test('exceção: registra tipo e lugar, nunca a mensagem', () => {
  const r = V.resumoExcecao(new TypeError('maria@exemplo.com'), 'unhandledRejection');
  assert.match(r, /TypeError/);
  assert.match(r, /componentes\.test\.js:\d+/);
  assert.doesNotMatch(r, /maria/);
});

test('Postgres: diferença entre leituras e alertas', () => {
  const P = require('../src/postgres-saude');
  const l = { commits: 10, desfeitas: 0, cache: 100, disco: 10, deadlocks: 1, temp: 0 };
  assert.equal(P.diferenca(null, l), null);
  assert.equal(P.diferenca(l, { ...l, commits: 5 }), null, 'banco reiniciado');
  assert.equal(P.diferenca(l, { ...l, commits: 25 }).commits, 15);
  const m = (o) => ({ conexoes: 5, maximo: 100, esperando: 0, mais_longa_s: 1, dif: { deadlocks: 0 }, ...o });
  assert.deepEqual(P.avaliar([m(), m(), m()]), []);
  assert.deepEqual(P.avaliar([m({ esperando: 1 }), m(), m({ esperando: 1 })]), []);
  assert.deepEqual(tipos(P.avaliar(Array(3).fill(m({ conexoes: 90, esperando: 2, mais_longa_s: 900, dif: { deadlocks: 1 } })))), ['pg_conexoes', 'pg_travas', 'pg_consulta', 'pg_deadlock']);
});

test('medidas gravadas somam no banco, o painel lê e a tela renderiza', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  await db.query('DELETE FROM desempenho_componentes');
  await db.query('DELETE FROM desempenho_alertas');
  C.iniciar();
  for (const ms of [100, 200, 300]) C.registrar('ia', 'parecer', ms);
  C.registrarNavegador({ tela: '/licitacoes/123', carga: '1500', trava: '-1', erros: 'time.js:12,../../x.js:1,inventado.js:3' });
  C.registrarNavegador({ tela: '/<script>', carga: 'abc', trava: '80' });
  await require('../src/postgres-saude').amostrar();
  await require('../src/postgres-saude').amostrar();
  await C.gravar();
  C.registrar('ia', 'parecer', 9000, true);
  await assert.rejects(C.medir('ia', 'chat_alana', async () => { throw new Error('x'); }), /x/);
  await db.query('SELECT count(*) FROM fontes'); // medida pela conexão do pool
  await assert.rejects(db.query('SELECT coluna_que_nao_existe FROM fontes'));

  const r = await C.painel('1h');
  const comp = (id) => r.grupos.flatMap((g) => g.componentes).find((c) => c.id === id);
  const parecer = comp('ia').itens.find((i) => i.item === 'parecer');
  assert.deepEqual([parecer.n, parecer.erros, parecer.max], [4, 1, 9000]);
  assert.equal(comp('ia').itens.find((i) => i.item === 'chat_alana').erros, 1);
  const fontes = comp('banco').itens.find((i) => i.item === 'Ler fontes');
  assert.ok(fontes.n >= 2 && fontes.erros === 1);

  assert.deepEqual(comp('navegador').itens.map((i) => [i.item, i.max]), [['Página do edital', 1500]]);
  assert.deepEqual(comp('navegador_travas').itens.map((i) => i.max), [80]);
  assert.deepEqual(comp('navegador_erros').itens.map((i) => i.item), ['time.js, linha 12']);
  assert.ok(r.postgres.total.conexoes >= 1 && r.postgres.total.transacoes !== null);

  // Alerta abre uma vez, não duplica, e fecha depois de 5 minutos normais.
  const cond = [{ tipo: 'cpu', nivel: 'critico', detalhe: 'CPU acima de 80%' }];
  await V.atualizarAlertas(cond);
  await V.atualizarAlertas(cond);
  const lista = async () => (await db.query('SELECT fim FROM desempenho_alertas')).rows;
  assert.equal((await lista()).length, 1);
  for (let i = 0; i < 4; i++) await V.atualizarAlertas([]);
  assert.equal((await lista())[0].fim, null);
  const ejs = require('ejs');
  const html = await ejs.renderFile(require('path').join(__dirname, '..', 'views', 'desempenho.ejs'), {
    ...require('../src/format'), r: await C.painel('24h'), agora: require('../src/desempenho').situacao(), tempo: C.tempo,
    user: null, path: '/plataforma/desempenho', flash: [], csrf: 'x', versaoEstaticos: '1', allowSignup: false,
  });
  assert.match(html, /CPU alta/);
  assert.match(html, /Parecer do edital/);
  await V.atualizarAlertas([]);
  assert.ok((await lista())[0].fim);
  await db.pool.end();
});
