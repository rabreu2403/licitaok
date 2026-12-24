'use strict';
// S3: o limite diário de perguntas de IA não pode ser burlado com "Limpar conversa". Antes a contagem era
// feita sobre as mensagens e limpar punha user_id = NULL, zerando o limite. Agora conta num registro próprio.
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'teste';
const test = require('node:test');
const assert = require('node:assert');

test('banco: limite de IA conta por tipo/dia e "limpar conversa" não o zera',
  { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const IAlim = require('../src/ia-limite');
  const chat = require('../src/agente-chat');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('IAlim') RETURNING id");
  const { rows: [u] } = await db.query(
    "INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1,'U',$2,'x','member') RETURNING id", [c.id, `ialim${s}@t.br`]);
  assert.strictEqual(await IAlim.registrar(c.id, u.id, 'chat'), 1);
  assert.strictEqual(await IAlim.registrar(c.id, u.id, 'chat'), 2);
  assert.strictEqual(await IAlim.registrar(c.id, u.id, 'sala'), 1, 'sala é independente do chat');
  // "Limpar conversa" anonimiza as mensagens (user_id = NULL), mas não pode zerar o contador.
  await chat.limpar(c.id, 'alana', u.id);
  assert.strictEqual(await IAlim.registrar(c.id, u.id, 'chat'), 3, 'o contador tem de continuar de onde parou');
  await db.end?.();
});
