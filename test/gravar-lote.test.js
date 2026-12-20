'use strict';
// Recálculo grava as notas em lote (2 consultas por lote de 1000), com a mesma regra de gravar() (dez/2026).
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');

test('banco: gravarLote insere, atualiza, apaga nota 1 e respeita "sem relevância"', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  const aderencia = require('../src/aderencia');
  await db.migrate();
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('Lote', '{notebook}') RETURNING id");
  const { rows: [e] } = await db.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2) RETURNING id', [c.id, `${s}`.slice(-14)]);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await db.query("INSERT INTO licitacoes (chave, fontes, objeto, data_publicacao) VALUES ($1, '{pncp}', 'Aquisição de notebooks', now()) RETURNING id", [`lote-${s}-${i}`])).rows[0].id);
  // Edital 2 já tinha nota (vai virar 1 e sair); edital 3 está marcado como sem relevância.
  await db.query("INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo) VALUES ($1, $2, $3, 4, '{}', 'antiga')", [ids[2], e.id, c.id]);
  await db.query('INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, objeto) VALUES ($1, $2, $3, $4)', [c.id, e.id, ids[3], 'x']);
  const n = (nota, extra = {}) => ({ nota, termos: ['notebook'], motivo: `nota ${nota}`, especiais: [], verificar: false, catalogo: [], ...extra });
  const gravados = await db.tx((cl) => aderencia.gravarLote(cl, e.id, c.id, [
    { id: ids[0], nota: n(4) },
    { id: ids[1], nota: n(1, { verificar: true, catalogo: ['Acompanhado: x'] }) },
    { id: ids[2], nota: n(1) },
    { id: ids[3], nota: n(5) },
  ]));
  assert.strictEqual(gravados, 2);
  const { rows } = await db.query('SELECT licitacao_id, nota, verificar, catalogo, termos FROM aderencias WHERE cnpj_id = $1 ORDER BY licitacao_id', [e.id]);
  assert.deepStrictEqual(rows.map((r) => [String(r.licitacao_id), r.nota, r.verificar, r.catalogo, r.termos]),
    [[String(ids[0]), 4, false, [], ['notebook']], [String(ids[1]), 1, true, ['Acompanhado: x'], ['notebook']]]);
  // Recálculo completo usa o lote e chega ao mesmo resultado.
  await db.query('DELETE FROM aderencias WHERE cnpj_id = $1', [e.id]);
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  const { rows: depois } = await db.query('SELECT licitacao_id, nota FROM aderencias WHERE cnpj_id = $1 ORDER BY licitacao_id', [e.id]);
  assert.deepStrictEqual(depois.map((r) => [String(r.licitacao_id), r.nota]), ids.slice(0, 3).map((id) => [String(id), 4]));
});

test('banco: ao subir com regra nova, as notas da lista são refeitas na hora', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  const aderencia = require('../src/aderencia');
  await db.migrate();
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('Inicio', '{governança de TI}') RETURNING id");
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, pontuado_ate, pontuado_assinatura) VALUES ($1, $2, now(), 'regra-antiga') RETURNING id", [c.id, `${s}`.slice(-14)]);
  const { rows: [l] } = await db.query("INSERT INTO licitacoes (chave, fontes, objeto, data_publicacao) VALUES ($1, '{pncp}', 'Consultoria em governança corporativa de planos de previdência', now()) RETURNING id", [`ini-${s}`]);
  // Nota 4 gravada pela regra antiga ("governança de TI" valia só "governança").
  await db.query("INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo) VALUES ($1, $2, $3, 4, '{governança de TI}', 'O objeto cita o produto/serviço \"governança de TI\".')", [l.id, e.id, c.id]);
  const mudou = await aderencia.aoIniciar({ log: () => {} });
  assert.ok(mudou >= 1);
  const { rows } = await db.query('SELECT nota FROM aderencias WHERE licitacao_id = $1 AND cnpj_id = $2', [l.id, e.id]);
  assert.deepStrictEqual(rows, []); // nota 1 = sem linha: some da lista na hora
  await aderencia.pontuar({ companyId: c.id }); // espera o recálculo em segundo plano terminar
});
