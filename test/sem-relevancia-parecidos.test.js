'use strict';
const test = require('node:test');
const assert = require('node:assert');
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

// Caso real (03/12/2026): o edital da CETESB de locação de notebooks foi marcado "sem relevância", mas outro
// edital com o mesmo objeto continuou na lista com nota 5 até o recálculo completo (minutos) terminar.
test('banco: marcar "sem relevância" tira na hora da lista os editais parecidos já pontuados', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const aderencia = require('../src/aderencia');
  const s = Date.now();
  const { rows: [c] } = await db.query(
    "INSERT INTO companies (name, palavras_chave, palavras_combinadas, palavras_excluir) VALUES ('Parecidos', '{suporte técnico}', '{manutenção & sistema & informática}', '{equipamentos}') RETURNING id");
  const { rows: [{ id: k }] } = await db.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2) RETURNING id', [c.id, `${s}`.slice(-14)]);
  const objeto = 'Contratação de serviços de locação de equipamentos de informática notebooks, incluindo a instalação, manutenção, sistema operacional e instalação de software básico padronizado, para atendimento da Companhia Ambiental do Estado de São Paulo – CETESB.';
  const lic = async (n, obj) => (await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao) VALUES ($1, '{comprasgov}', $2, 'CETESB', now()) RETURNING id`,
    [`parec-${s}-${n}`, obj])).rows[0].id;
  const a = await lic(1, objeto);
  const b = await lic(2, `${objeto} Conforme Termo de Referência - Anexo 1. `);
  const outro = await lic(3, 'Contratação de serviços de manutenção de sistema de informática e suporte técnico');
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  const notas = async () => new Map((await db.query('SELECT licitacao_id, nota FROM aderencias WHERE cnpj_id = $1', [k])).rows.map((r) => [Number(r.licitacao_id), r.nota]));
  let n = await notas();
  assert.strictEqual(n.get(Number(b)), 5, 'a combinação prevalece sobre a palavra excluída');
  assert.strictEqual(n.get(Number(outro)), 5);
  // Marca o primeiro como sem relevância (como a rota faz) e reaplica.
  await db.query('INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, objeto) VALUES ($1, $2, $3, $4)', [c.id, k, a, objeto]);
  await db.query('DELETE FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = $2', [k, a]);
  assert.ok(await aderencia.reaplicar(c.id) >= 1);
  n = await notas();
  assert.ok(!n.has(Number(b)), 'o edital parecido sai da lista na hora');
  assert.strictEqual(n.get(Number(outro)), 5, 'edital diferente mantém a nota');
});
