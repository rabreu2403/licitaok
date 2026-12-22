'use strict';
// Desempenho do cálculo das notas e da lista "compatíveis" (20/12/2026).
const test = require('node:test');
const assert = require('node:assert');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://x:x@localhost/x';
const BANCO = process.env.TEST_DATABASE_URL;

test('calcularCedendo devolve a vez ao site no meio do cálculo e mantém a ordem', async () => {
  const { calcularCedendo } = require('../src/aderencia');
  let cedeu = false;
  setImmediate(() => { cedeu = true; });
  const out = await calcularCedendo([1, 2, 3, 4], (x) => { const t = Date.now(); while (Date.now() - t < 6); return x * 2; });
  assert.deepStrictEqual(out, [2, 4, 6, 8]);
  assert.ok(cedeu, 'o site deveria ser atendido no meio do cálculo');
});

test('caches de raiz e tokens devolvem o mesmo que antes', () => {
  const { raiz, tokens } = require('../src/aderencia');
  assert.strictEqual(raiz('Computadores'), 'computador');
  assert.strictEqual(raiz('Computadores'), 'computador');
  assert.deepStrictEqual([...tokens('governança de TI')], ['governanca', 'tecnologia', 'informacao']);
  assert.ok(Object.isFrozen(tokens('governança de TI')));
  const longo = 'manutenção '.repeat(30);
  assert.strictEqual(tokens(longo).length, 30);
});

test('compatíveis: WHERE parte das notas (e acompanhados) da empresa', () => {
  const { whereCompleto } = require('../src/routes/licitacoes');
  const a = whereCompleto({ compat: '1', aderencia_min: '3', abertas: '1' }, 7, [], { acompanhados: true });
  assert.match(a.where, /l\.id IN \(SELECT ac\.licitacao_id FROM aderencias ac WHERE ac\.company_id = \$1 AND ac\.nota >= \$2 UNION SELECT fc\.licitacao_id FROM favoritos fc/);
  const b = whereCompleto({ compat: '1', aderencia_min: '4' }, 7, []);
  assert.match(b.where, /l\.id IN \(SELECT ac\.licitacao_id FROM aderencias ac WHERE ac\.company_id = \$1 AND ac\.nota >= \$2\)/);
  assert.doesNotMatch(b.where, /favoritos fc/);
  assert.deepStrictEqual(b.values, [7, 4]);
  const c = whereCompleto({ q: 'notebook' }, 7, []);
  assert.doesNotMatch(c.where, /FROM aderencias/); // sem "compatíveis", as notas não limitam a busca
});

test('banco: tela padrão traz os mesmos editais com o filtro pelo índice', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  const { whereCompleto } = require('../src/routes/licitacoes');
  const { ACOMPANHADO_SQL } = require('../src/busca');
  await db.migrate();
  const s = `${Date.now()}`;
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Indice') RETURNING id");
  const { rows: [e] } = await db.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2) RETURNING id', [c.id, s.slice(-14).padStart(14, '3')]);
  const lic = async (k) => (await db.query(
    "INSERT INTO licitacoes (chave, objeto, data_encerramento) VALUES ($1, 'x', now() + interval '5 days') RETURNING id", [`idx-${s}-${k}`])).rows[0].id;
  const l4 = await lic(1); const l2 = await lic(2); const lAcomp = await lic(3); const lDesc = await lic(4); await lic(5);
  await db.query('INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota) VALUES ($1, $3, $4, 4), ($2, $3, $4, 2)', [l4, l2, e.id, c.id]);
  await db.query("INSERT INTO favoritos (company_id, licitacao_id, status) VALUES ($1, $2, 'em_analise'), ($1, $3, 'descartada')", [c.id, lAcomp, lDesc]);
  const { where, values } = whereCompleto({ compat: '1', aderencia_min: '3', abertas: '1' }, c.id, [], { acompanhados: true });
  values.push(c.id);
  const { rows } = await db.query(
    `SELECT l.id, ${ACOMPANHADO_SQL} AS acompanhado FROM licitacoes l
       LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = $${values.length} ${where} ORDER BY l.id`, values);
  assert.deepStrictEqual(rows.map((r) => [String(r.id), r.acompanhado]), [[String(l4), false], [String(lAcomp), true]]);
});

test('numerosAno acha o número N/ANO como a expressão regular antiga', () => {
  const { numerosAno } = require('../src/diarios');
  const casos = ['PE 055/2026', 'PE0366/26/2026', '08182/202/2026', '12626 | Processo 409/2026', '0/2026', '155/2026', '55/20261', '55 / 2026', 'sem número'];
  for (const [n, ano] of [['55', '2026'], ['26', '2026'], ['202', '2026'], ['409', '2026'], ['0', '2026']]) {
    const re = new RegExp(`(^|[^0-9])0*${n}\\s*/\\s*${ano}([^0-9]|$)`);
    for (const x of casos) assert.strictEqual(numerosAno(x).includes(`${n}/${ano}`), re.test(x), `${n}/${ano} em "${x}"`);
  }
  assert.deepStrictEqual(numerosAno('PE0366/26/2026'), ['366/26', '26/2026']);
  assert.strictEqual(numerosAno(null), null);
});

test('banco: schema sem função própria em índice (Publish do Replit); coleta preenche numeros_ano', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  // Banco de desenvolvimento que rodou a versão anterior: tem a função e o índice que quebravam o Publish.
  await db.migrate();
  await db.query(`CREATE OR REPLACE FUNCTION licitaok_numeros_ano(t text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT '{}'::text[] $f$`);
  await db.query('CREATE INDEX IF NOT EXISTS licitacoes_numeros_ano_idx ON licitacoes USING GIN (licitaok_numeros_ano(numero))');
  await db.migrate(); // npm run migrate no Shell do Replit, antes do Publish
  const { rows: idx } = await db.query("SELECT indexname FROM pg_indexes WHERE tablename = 'licitacoes' AND indexdef ~ 'licitaok_'");
  assert.deepStrictEqual(idx, []);
  const { rows: fn } = await db.query("SELECT 1 FROM pg_proc WHERE proname = 'licitaok_numeros_ano'");
  assert.deepStrictEqual(fn, []);
  const sync = require('../src/sync');
  const chave = `num-${Date.now()}`;
  await sync.upsertBatch([{ chave, fonte: 'pncp', numero: 'PE 055/2026', objeto: 'x' }]);
  const { rows: [l] } = await db.query('SELECT numeros_ano FROM licitacoes WHERE chave = $1', [chave]);
  assert.deepStrictEqual(l.numeros_ano, ['55/2026']);
  const { rows: achou } = await db.query("SELECT 1 FROM licitacoes WHERE chave = $1 AND numeros_ano @> ARRAY['55/2026']::text[]", [chave]);
  assert.strictEqual(achou.length, 1);
});
