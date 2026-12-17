'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://x:x@localhost/x';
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

const BANCO = process.env.TEST_DATABASE_URL;
test('banco: Time de Licitação não mostra editais de CNPJ sem habilitação', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const S = require('../src/sala-time');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Acesso SA') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Rui', $2, 'x') RETURNING id, name, role, company_id", [c.id, `ac${s}@x.com`]);
  const { rows: [a, b] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social) VALUES ($1, '11111111000111', 'Alfa'), ($1, '22222222000122', 'Beta') RETURNING id", [c.id]);
  await db.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id, pode_editar) VALUES ($1, $2, false)', [u.id, a.id]);
  const { rows: [la, lb] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto) VALUES ($1, '{pncp}', 'Zeladoria alfa'), ($2, '{pncp}', 'Zeladoria beta') RETURNING id`, [`ac-a-${s}`, `ac-b-${s}`]);
  const { rows: [g] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Gil', $2, 'x') RETURNING id", [c.id, `gil${s}@x.com`]);
  await db.query("INSERT INTO favoritos (company_id, licitacao_id, cnpj_id, apelido, gerente_id) VALUES ($1, $2, $3, 'AP-ALFA', NULL), ($1, $4, $5, 'AP-BETA', $6)", [c.id, la.id, a.id, lb.id, b.id, g.id]);

  const UC = require('../src/usuarioCnpjs');
  assert.deepStrictEqual([...await UC.editaisOcultos(u)], [Number(lb.id)]);
  assert.strictEqual(await UC.nivelEdital(u, la.id), 'ver');
  assert.strictEqual(await UC.nivelEdital(u, lb.id), null);

  const busca = await S.buscarEditais(c.id, u, { acompanhados: true });
  assert.match(busca, /AP-ALFA/);
  assert.doesNotMatch(busca, /AP-BETA/);
  const ver = await S.verEdital(c.id, u, { id: lb.id });
  assert.ok(ver.erro && /SEM ACESSO/.test(ver.texto));
  assert.match(ver.texto, /empresa Beta; Gestor do Bid: Gil/);
  assert.doesNotMatch(ver.texto, /Zeladoria|AP-BETA/);
  const ctx = { acoes: [] };
  const p1 = await S.proporAcao(c.id, u, { tipo: 'mudar_situacao', id: lb.id, situacao: 'ganhou' }, ctx);
  assert.ok(p1.erro && /SEM ACESSO/.test(p1.texto));
  const p2 = await S.proporAcao(c.id, u, { tipo: 'mudar_situacao', id: la.id, situacao: 'ganhou' }, ctx);
  assert.ok(p2.erro && /leitura/.test(p2.texto));
  const r = await S.executar(c.id, u, { licitacao_id: la.id, tipo: 'mudar_situacao', parametros: { situacao: 'ganhou' } });
  assert.strictEqual(r.ok, false);
  await db.pool.end();
});
