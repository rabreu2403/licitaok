'use strict';
// P11: o vetor de um edital só é refeito quando o TEXTO muda. Antes, qualquer mudança de updated_at (ex.:
// licitante.salvar marca todos os editais do órgão) refazia o vetor e gastava a Voyage à toa.
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
process.env.VOYAGE_API_KEY = process.env.VOYAGE_API_KEY || 'teste';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const sem = require('../src/semantica');

function vetorFalso(texto) {
  const v = new Array(sem.DIM).fill(0);
  for (const w of String(texto).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/)) {
    if (w.length < 4) continue;
    const h = crypto.createHash('md5').update(w).digest();
    for (let k = 0; k < 3; k++) v[h.readUInt16BE(k * 2) % sem.DIM] += 1;
  }
  v[0] += 0.3;
  return v;
}
const fetchFalso = (contador) => async (url, opts) => {
  contador.n++;
  const corpo = JSON.parse(opts.body);
  return { ok: true, status: 200, json: async () => ({ data: corpo.input.map((t, i) => ({ index: i, embedding: vetorFalso(t) })) }) };
};
// Simula "vetor mais antigo que a última mudança do edital", para forçar a reavaliação.
const envelhecerVetor = (db, id) => db.query("UPDATE licitacoes_vetor SET criado_em = now() - interval '1 hour' WHERE licitacao_id = $1", [id]);

test('banco: P11 — o vetor só é refeito quando o texto do edital muda',
  { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const { rows: [l] } = await db.query(
    "INSERT INTO licitacoes (chave, objeto, data_publicacao, data_encerramento, updated_at) VALUES ($1, 'aquisição de software de gestão', now(), now() + interval '10 days', now()) RETURNING id",
    [`hash-${Date.now()}`]);

  const c1 = { n: 0 };
  assert.strictEqual(await sem.vetorizarEditais({ fetch: fetchFalso(c1), prazoMs: 30000 }), 1, 'primeira vez: 1 vetor novo');
  assert.strictEqual(c1.n, 1);
  const { rows: [v1] } = await db.query('SELECT texto_hash FROM licitacoes_vetor WHERE licitacao_id = $1', [l.id]);
  assert.ok(v1.texto_hash, 'hash do texto foi gravado');

  await envelhecerVetor(db, l.id);
  const c2 = { n: 0 };
  assert.strictEqual(await sem.vetorizarEditais({ fetch: fetchFalso(c2), prazoMs: 30000 }), 0, 'texto igual: nenhum vetor refeito');
  assert.strictEqual(c2.n, 0, 'texto igual não deve chamar a Voyage');

  await envelhecerVetor(db, l.id);
  await db.query("UPDATE licitacoes SET objeto = 'aquisição de notebooks e impressoras', updated_at = now() WHERE id = $1", [l.id]);
  const c3 = { n: 0 };
  assert.strictEqual(await sem.vetorizarEditais({ fetch: fetchFalso(c3), prazoMs: 30000 }), 1, 'texto mudou: 1 vetor refeito');
  assert.strictEqual(c3.n, 1);
  const { rows: [v3] } = await db.query('SELECT texto_hash FROM licitacoes_vetor WHERE licitacao_id = $1', [l.id]);
  assert.notStrictEqual(v3.texto_hash, v1.texto_hash, 'o hash mudou junto com o texto');
  await db.end?.();
});
