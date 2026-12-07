'use strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x@localhost/x';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const SH = require('../src/status-historico');

test('histórico da situação: não grava quando a situação não mudou', async () => {
  const chamadas = [];
  const q = { query: async (...a) => { chamadas.push(a); return { rows: [] }; } };
  await SH.registrar(q, 1, 10, { id: 2, name: 'Ana' }, 'em_analise', 'em_analise');
  assert.strictEqual(chamadas.length, 0);
  await SH.registrar(q, 1, 10, { id: 2, name: 'Ana' }, 'em_analise', 'descartada');
  assert.strictEqual(chamadas.length, 1);
  assert.deepStrictEqual(chamadas[0][1], [1, 10, 'em_analise', 'descartada', 2, 'Ana', null]);
});

test('histórico da situação: tabela no schema e gravação na rota que muda a situação', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../src/schema.sql'), 'utf8');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS favoritos_status_historico/);
  const rota = fs.readFileSync(path.join(__dirname, '../src/routes/licitacoes.js'), 'utf8');
  assert.match(rota, /statusHistorico\.registrar\(db, req\.user\.company_id, Number\(req\.params\.id\), req\.user, ant\.antes, status\)/);
});
