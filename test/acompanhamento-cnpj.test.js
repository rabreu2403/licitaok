'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@localhost/x';
const UC = require('../src/usuarioCnpjs');

const membro = { id: 7, role: 'member', company_id: 1 };
const admin = { id: 1, role: 'admin', company_id: 1 };

test('acompanhamento por CNPJ: nível de acesso do usuário', () => {
  assert.strictEqual(UC.nivel(membro, 10, null), null, 'CNPJ não habilitado: não vê');
  assert.strictEqual(UC.nivel(membro, 10, { pode_editar: false }), 'ver');
  assert.strictEqual(UC.nivel(membro, 10, { pode_editar: true }), 'editar');
  assert.strictEqual(UC.nivel(membro, null, null), 'editar', 'acompanhamento sem CNPJ continua aberto');
  assert.strictEqual(UC.nivel(admin, 10, null), 'editar', 'administrador vê e edita todos');
});

test('acompanhamento por CNPJ: filtro SQL sempre usa o parâmetro do usuário', () => {
  const m = UC.filtroSql(membro, 'f', 3);
  assert.match(m, /f\.cnpj_id IS NULL/);
  assert.match(m, /usuario_cnpjs/);
  assert.match(m, /\$3/);
  assert.match(UC.filtroSql(admin, 'f', 2), /\$2/);
  assert.doesNotMatch(UC.filtroSql(admin, 'f', 2), /usuario_cnpjs/);
});
