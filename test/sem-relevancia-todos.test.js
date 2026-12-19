'use strict';
const test = require('node:test');
const assert = require('node:assert');
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

// Caso real (dez/2026): o edital foi marcado "sem relevância" para os dois CNPJs, mas um recálculo
// que tinha começado antes da marcação gravou de novo a nota 5 para um deles.
test('banco: recálculo que começou antes da marcação não grava nota em edital "sem relevância"', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const aderencia = require('../src/aderencia');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('SemRel', '{manutenção de software}') RETURNING id");
  const cnpj = async (n) => (await db.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2) RETURNING id', [c.id, `${s}${n}`.slice(-14)])).rows[0].id;
  const a = await cnpj(1);
  const b = await cnpj(2);
  const objeto = 'Fornecimento de registradores eletrônicos de ponto, software de gestão de ponto, manutenção e treinamento';
  const { rows: [l] } = await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao) VALUES ($1, '{pncp}', $2, 'Prefeitura', now()) RETURNING id`,
    [`semrel-${s}`, objeto]);
  // Perfil carregado ANTES da marcação (como num recálculo longo em andamento).
  const perfis = await aderencia.carregarPerfis(c.id);
  const nota = aderencia.calcularNota({ objeto, orgao_nome: 'Prefeitura', licitante: {} }, perfis[0].perfil);
  assert.ok(nota.nota >= 3); // era 5; desde a VERSAO_REGRA 7 a expressão espalhada ("software ... manutenção") vale 3
  // Marca para os dois CNPJs.
  for (const id of [a, b]) {
    await db.query('INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, objeto) VALUES ($1, $2, $3, $4)', [c.id, id, l.id, objeto]);
  }
  // O recálculo antigo termina e tenta gravar a nota 5 calculada com o perfil velho.
  for (const id of [a, b]) assert.strictEqual(await aderencia.gravar(db, l.id, id, c.id, nota), false);
  const { rows } = await db.query('SELECT cnpj_id FROM aderencias WHERE licitacao_id = $1', [l.id]);
  assert.deepStrictEqual(rows, []);

  // Nota antiga que sobrou de antes da correção: abrir o edital apaga a nota dos CNPJs marcados.
  await db.query('INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo) VALUES ($1, $2, $3, 5, $4, $5)',
    [l.id, a, c.id, ['manutenção de software'], 'antiga']);
  await aderencia.sincronizar(c.id, l.id, [{ id: a, nota: 5, motivo: 'antiga' }, { id: b, nota: 1, motivo: null }], new Set([a, b]));
  const { rows: depois } = await db.query('SELECT cnpj_id FROM aderencias WHERE licitacao_id = $1', [l.id]);
  assert.deepStrictEqual(depois, []);
  await db.pool.end?.();
});
