'use strict';
// P4: a busca de editais da Sala do Time trocou um OR entre colunas de tabelas diferentes (que impedia o índice
// de l.busca e varria a tabela toda) por l.id IN (UNION de condições indexáveis). Este teste prova que o
// conjunto de editais encontrados é EXATAMENTE o mesmo, para vários tipos de termo.
const BANCO = process.env.TEST_DATABASE_URL;
const test = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');

const COMPANY = 1;
// Predicado antigo (OR) e novo (UNION), montados como no código, para comparar o conjunto de ids.
function orSql(temDigito) {
  return `SELECT l.id FROM licitacoes l
     LEFT JOIN favoritos f ON f.company_id = ${COMPANY} AND f.licitacao_id = l.id
     LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj
    WHERE (l.busca @@ websearch_to_tsquery('portuguese', $1) OR f.apelido ILIKE $2 OR o.sigla ILIKE $3
           OR l.numero ILIKE $2 OR l.numero_controle_pncp = $1${temDigito ? ' OR l.id = $4' : ''})
    ORDER BY l.id`;
}
function unionSql(temDigito) {
  const ramos = [
    `SELECT id FROM licitacoes WHERE busca @@ websearch_to_tsquery('portuguese', $1)`,
    `SELECT licitacao_id AS id FROM favoritos WHERE company_id = ${COMPANY} AND apelido ILIKE $2`,
    `SELECT id FROM licitacoes WHERE numero ILIKE $2`,
    `SELECT id FROM licitacoes WHERE numero_controle_pncp = $1`,
    `SELECT l2.id FROM licitacoes l2 JOIN orgaos o2 ON o2.cnpj = l2.orgao_cnpj WHERE o2.sigla ILIKE $3`,
  ];
  if (temDigito) ramos.push(`SELECT $4::bigint AS id`);
  return `SELECT l.id FROM licitacoes l WHERE l.id IN (${ramos.join(' UNION ')}) ORDER BY l.id`;
}

test('banco: a busca da Sala do Time encontra os mesmos editais com UNION e com o OR antigo',
  { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const c = new Client({ connectionString: BANCO });
  await c.connect();
  try {
    await c.query(`CREATE TEMP TABLE orgaos (cnpj text, sigla text)`);
    await c.query(`CREATE TEMP TABLE licitacoes (id bigserial primary key, orgao_cnpj text, numero text,
                     numero_controle_pncp text, busca tsvector)`);
    await c.query(`CREATE TEMP TABLE favoritos (company_id int, licitacao_id bigint, apelido text)`);
    await c.query(`INSERT INTO orgaos VALUES ('111','PREF-SP'), ('222','TJSP')`);
    await c.query(`INSERT INTO licitacoes (orgao_cnpj, numero, numero_controle_pncp, busca) VALUES
      ('111','90001/2026','PNCP-ABC', to_tsvector('portuguese','aquisição de canetas esferográficas')),
      ('222','90002/2026','PNCP-XYZ', to_tsvector('portuguese','serviço de limpeza predial')),
      ('111','77777/2025','PNCP-DEF', to_tsvector('portuguese','merenda escolar'))`);
    await c.query(`INSERT INTO favoritos VALUES (${COMPANY}, 2, 'Contrato Limpeza'), (99, 3, 'caneta')`);

    for (const termo of ['caneta', 'canetas', 'Limpeza', 'TJSP', '90001', 'PNCP-DEF', '2', 'inexistente-xyz']) {
      const semCuringa = termo.replace(/[%_\\]/g, '');
      const temDigito = /^\d+$/.test(termo);
      const params = [termo, `%${semCuringa}%`, semCuringa];
      if (temDigito) params.push(Number(termo));
      const or = (await c.query(orSql(temDigito), params)).rows.map((r) => Number(r.id));
      const un = (await c.query(unionSql(temDigito), params)).rows.map((r) => Number(r.id));
      assert.deepStrictEqual(un, or, `termo "${termo}": UNION e OR devem achar os mesmos ids`);
    }
  } finally {
    await c.end();
  }
});
