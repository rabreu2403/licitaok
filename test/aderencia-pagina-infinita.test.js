'use strict';
// P10: o recálculo de aderência não pode entrar em laço infinito quando >1000 editais têm o MESMO
// updated_at. O cursor em Date truncava os microssegundos e a mesma página de 1000 se repetia para sempre.
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');

test('banco: recálculo com >1000 editais de mesmo updated_at termina e pontua todos',
  { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar', timeout: 60000 }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const aderencia = require('../src/aderencia');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('P10', '{notebook}') RETURNING id");
  const { rows: [{ id: cnpj }] } = await db.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2) RETURNING id', [c.id, `${s}1`.slice(-14)]);
  // 2500 editais com updated_at idêntico (até os microssegundos): com o bug, a 1ª página de 1000 se repetia.
  await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, updated_at)
     SELECT 'p10-' || $1 || '-' || g, '{pncp}', 'notebook corporativo', 'Orgao', now(),
            date_trunc('day', now()) + interval '123456 microseconds'
       FROM generate_series(1, 2500) g`, [s]);
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM aderencias WHERE cnpj_id = $1', [cnpj]);
  assert.strictEqual(n, 2500, `esperava 2500 notas gravadas (todos os editais visitados), veio ${n}`);
  await db.end?.();
});
