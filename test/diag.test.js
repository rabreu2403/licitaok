'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const diag = require('../src/diag');

test('SQL livre: só um comando de leitura', () => {
  for (const ok of ['select 1', 'SELECT * FROM licitacoes WHERE id = $1;', 'with x as (select 1) select * from x', 'explain select 1', '(select 1) union (select 2)',
    "select 'delete from users; drop table x' as texto", 'select 1 -- ; drop table x']) {
    assert.doesNotThrow(() => diag.validarSql(ok, 10), ok);
  }
  for (const ruim of ['delete from users', 'update users set role = 1', 'drop table users', 'select 1; drop table users', 'insert into x values (1)',
    "select set_config('role', 'x', true)", 'select "set_config"($$role$$, $$x$$, true)', 'select pg_terminate_backend(1)', 'select pg_sleep(30)',
    'select pg_advisory_lock(1)', "select lo_import('/etc/passwd')", 'select * into nova from users', 'select U&"\\0073et_config"(1)',
    // Função proibida escondida no que parecia texto ou comentário (dez/2026).
    "select E'\\'', set_config('role','none',true), E'\\''", "select '--', set_config('role','none',true)", "select '/*', set_config('role','none',true), '*/'",
    'select 1 as "\'", set_config(\'role\',\'none\',true) as "\'"', "select U&'x'", "select * from ts_stat('select 1')", "select 'sem fim", 'select 1 /* sem fim',
    'grant all on users to public', 'set role postgres', 'copy users to stdout', 'vacuum', '']) {
    assert.throws(() => diag.validarSql(ruim, 10), ruim);
  }
});

test('SQL livre ganha limite de linhas (menos EXPLAIN)', () => {
  assert.match(diag.validarSql('select 1', 50).sql, /LIMIT 51$/);
  assert.strictEqual(diag.validarSql('explain select 1', 50).explain, true);
});

test('colunas sensíveis ficam escondidas', () => {
  for (const [t, c, tipo] of [['users', 'password_hash', 'text'], ['users', 'email', 'text'], ['users', 'name', 'text'], ['users', 'whatsapp', 'text'],
    ['session', 'sess', 'json'], ['whatsapp_auth', 'valor', 'text'], ['senha_resets', 'id', 'integer'], ['documentos', 'conteudo', 'bytea'],
    ['emails_enviados', 'para', 'text'], ['qualquer', 'api_key', 'text'], ['qualquer', 'token', 'text']]) {
    assert.strictEqual(diag.colunaVisivel(t, c, tipo), false, `${t}.${c}`);
  }
  for (const [t, c, tipo] of [['users', 'id', 'integer'], ['users', 'company_id', 'integer'], ['users', 'must_change_password', 'boolean'],
    ['companies', 'name', 'text'], ['licitacoes', 'objeto', 'text'], ['aderencias', 'nota', 'smallint']]) {
    assert.strictEqual(diag.colunaVisivel(t, c, tipo), true, `${t}.${c}`);
  }
});

test('token: desligada sem secret ou com secret curto', () => {
  const config = require('../src/config');
  const antes = config.diagToken;
  try {
    config.diagToken = '';
    assert.strictEqual(diag.tokenConfere(''), false);
    config.diagToken = 'curto';
    assert.strictEqual(diag.tokenConfere('curto'), false);
    config.diagToken = 'x'.repeat(40);
    assert.strictEqual(diag.tokenConfere('x'.repeat(40)), true);
    assert.strictEqual(diag.tokenConfere('y'.repeat(40)), false);
  } finally { config.diagToken = antes; }
});
