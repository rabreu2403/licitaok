'use strict';
const test = require('node:test');
const assert = require('node:assert');
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

// Caso real (dez/2026): havia 6 editais "A avaliar"; ao marcar um como "sem relevância", o recálculo
// completo apagava todas as notas do CNPJ antes de começar e os outros 5 sumiram da lista até ele terminar.
test('banco: recálculo do zero não tira da lista, no meio do cálculo, editais que continuam com nota', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const aderencia = require('../src/aderencia');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('Recalc', '{plataforma de turismo,manutenção de software hospitalar}') RETURNING id");
  const { rows: [{ id: cnpj }] } = await db.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2) RETURNING id', [c.id, `${s}9`.slice(-14)]);
  const lic = async (n, objeto) => (await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao) VALUES ($1, '{pncp}', $2, 'Hospital', now()) RETURNING id`,
    [`recalc-${s}-${n}`, objeto])).rows[0].id.toString();
  const fica = await lic(1, 'Manutenção de software hospitalar com suporte técnico');
  const sai = await lic(2, 'Contratação de plataforma de turismo SaaS');
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  const notas = async () => (await db.query('SELECT licitacao_id FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = ANY($2::bigint[]) ORDER BY licitacao_id', [cnpj, [fica, sai]])).rows.map((r) => String(r.licitacao_id));
  assert.deepStrictEqual(await notas(), [fica, sai].sort((a, b) => Number(a) - Number(b)));

  // Marca o de turismo e recalcula; no meio do cálculo, o outro edital tem que continuar com nota.
  await db.query('INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, objeto) VALUES ($1, $2, $3, $4)', [c.id, cnpj, sai, 'Contratação de plataforma de turismo SaaS']);
  await db.query('DELETE FROM aderencias WHERE licitacao_id = $1', [sai]);
  const original = db.query.bind(db);
  let noMeio = null;
  db.query = async (sql, params) => {
    if (noMeio === null && /FROM licitacoes l LEFT JOIN orgaos o/.test(sql) && /busca_simples @@/.test(sql)) noMeio = await notas();
    return original(sql, params);
  };
  try { await aderencia.pontuar({ companyId: c.id, recalcular: true }); } finally { db.query = original; }
  assert.deepStrictEqual(noMeio, [fica], 'o edital sumiu da lista durante o recálculo');
  assert.deepStrictEqual(await notas(), [fica]);

  // Nota que deixou de valer (perfil mudou) é apagada no fim do recálculo.
  await db.query("UPDATE companies SET palavras_chave = '{plataforma de turismo}' WHERE id = $1", [c.id]);
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  assert.deepStrictEqual(await notas(), []);
  await db.end?.();
});
