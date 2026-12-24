'use strict';
// Diário que falha sempre é tentado menos vezes (src/espera-falhas.js).
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const { falhasSeguidas, horasDeEspera, proximaTentativa } = require('../src/espera-falhas');
const { avaliar } = require('../src/saude-fontes');

const H = 3600 * 1000;
const agora = Date.UTC(2026, 11, 24, 12, 0);
const doe = { slug: 'doe-ba', tipo: 'doe', ativo: true, config: {}, created_at: new Date(agora - 900 * H) };
const run = (h, status = 'erro') => ({ status, started_at: new Date(agora - h * H).toISOString(), recebidos: 0, mensagem: status === 'erro' ? 'HTTP 503' : null });
const erros = (n, h0) => Array.from({ length: n }, (_, i) => run(h0 + i));

test('conta as falhas seguidas sem as interrompidas', () => {
  assert.strictEqual(falhasSeguidas([run(0, 'running'), run(1), run(2, 'interrompida'), run(3), run(4, 'ok'), run(5)]), 2);
  assert.strictEqual(falhasSeguidas([]), 0);
});

test('a espera cresce com as falhas e só vale para diários', () => {
  assert.deepStrictEqual([3, 4, 7, 8, 11, 12, 99].map((n) => horasDeEspera(doe, n)), [0, 3, 3, 6, 6, 12, 12]);
  assert.strictEqual(horasDeEspera({ tipo: 'pncp' }, 50), 0);
});

test('próxima tentativa', () => {
  assert.strictEqual(proximaTentativa(doe, erros(3, 1), agora), null);
  assert.ok(proximaTentativa(doe, erros(4, 1), agora) > new Date(agora));
  assert.strictEqual(proximaTentativa(doe, erros(4, 2.9), agora), null, 'folga de 10 min para a rodada de hora em hora');
  assert.ok(proximaTentativa(doe, erros(15, 11), agora));
  assert.strictEqual(proximaTentativa(doe, erros(15, 12), agora), null);
  assert.strictEqual(proximaTentativa(doe, [run(1, 'ok'), ...erros(15, 2)], agora), null);
});

test('o aviso continua "falhou" durante a espera, e não vira "coleta parada"', () => {
  const p = avaliar(doe, erros(15, 11), { agora, intervaloMin: 60 });
  assert.match(p.titulo, /Falhou nas últimas 15/);
  assert.match(p.detalhe, /a cada 12 horas/);
  assert.strictEqual(avaliar(doe, erros(15, 16), { agora, intervaloMin: 60 }).titulo, 'Coleta parada');
});

test('banco: a rodada automática pula quem está em espera; a manual, não', { skip: !BANCO && 'sem TEST_DATABASE_URL' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const { ESTADOS } = require('../src/sources/doe');
  const sync = require('../src/sync');
  const slug = `espera-${Date.now()}`;
  let coletas = 0;
  ESTADOS['T-ESPERA'] = { uf: 'BA', nome: 'Teste', site: 'x', async *publicacoes() { coletas++; throw new Error('HTTP 503'); } }; // eslint-disable-line require-yield
  const { rows: [f] } = await db.query("INSERT INTO fontes (slug, nome, tipo, ativo, config) VALUES ($1, 'Teste espera', 'doe', true, '{\"diario\":\"T-ESPERA\"}') RETURNING *", [slug]);
  try {
    const rodar = (agendada) => sync.runSync({ sources: [slug], agendada, log: () => {} });
    // falhas de antes de o app subir: a versão nova tenta logo
    for (let i = 12; i > 0; i--) await db.query("INSERT INTO sync_runs (fonte, status, started_at, finished_at) VALUES ($1, 'erro', now() - make_interval(hours => $2), now())", [slug, i]);
    await rodar(true);
    assert.strictEqual(coletas, 1);
    await rodar(true);
    assert.strictEqual(coletas, 1, 'já tentou nesta execução: espera');
    await rodar(false);
    assert.strictEqual(coletas, 2);
  } finally {
    delete ESTADOS['T-ESPERA'];
    await db.query('DELETE FROM sync_runs WHERE fonte = $1', [slug]);
    await db.query('DELETE FROM fontes WHERE id = $1', [f.id]);
    await db.pool.end();
  }
});
