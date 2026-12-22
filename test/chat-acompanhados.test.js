'use strict';
// A Alana (e os outros agentes) não achava no chat o edital acompanhado "EMATER" (pedido do Roberto, 2026-12-21).
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

test('chat do agente: acha o edital da pergunta pelo apelido ou pela sigla do órgão', () => {
  const Chat = require('../src/agente-chat');
  const t = Chat.termos('qual horario da licitação da Emater?');
  assert.deepStrictEqual(t, ['emater']);
  assert.strictEqual(Chat.pontos({ apelido: 'EMATER', orgao_nome: 'Empresa de Assistência Técnica e Extensão Rural do DF' }, t), 3);
  assert.strictEqual(Chat.pontos({ apelido: 'Dados', sigla: 'EMATER' }, t), 3);
  assert.strictEqual(Chat.pontos({ apelido: 'UEL', orgao_nome: 'Universidade Estadual de Londrina' }, t), 0);
  assert.strictEqual(Chat.pontos({ apelido: 'CAESB – Dados' }, Chat.termos('e a Caesb?')), 3);
});

test('datas sem fuso do PNCP são horário de Brasília', () => {
  const { toDate } = require('../src/sources/http');
  assert.strictEqual(toDate('2026-12-21T09:00').toISOString(), '2026-12-21T12:00:00.000Z');
  assert.strictEqual(toDate('2026-12-21T09:00:00').toISOString(), '2026-12-21T12:00:00.000Z');
  assert.strictEqual(toDate('2026-12-21 09:00:00.5').toISOString(), '2026-12-21T12:00:00.500Z');
  assert.strictEqual(toDate('2026-12-21').toISOString(), '2026-12-21T03:00:00.000Z');
  assert.strictEqual(toDate('2026-12-21T09:00:00Z').toISOString(), '2026-12-21T09:00:00.000Z');
  assert.strictEqual(toDate('2026-12-21T09:00:00-03:00').toISOString(), '2026-12-21T12:00:00.000Z');
  assert.strictEqual(toDate('lixo'), null);
});

test('banco: chat do agente recebe os acompanhados com apelido, sigla e hora de Brasília', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const Chat = require('../src/agente-chat');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Acomp SA') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Bia', $2, 'x', 'admin') RETURNING id, name, role, company_id", [c.id, `ac${s}@x.com`]);
  const cnpjOrgao = String(s).slice(-14).padStart(14, '0');
  await db.query("INSERT INTO orgaos (cnpj, nome, sigla) VALUES ($1, 'Empresa de Assistência Técnica e Extensão Rural do DF', 'EMATER') ON CONFLICT (cnpj) DO UPDATE SET sigla = 'EMATER'", [cnpjOrgao]);
  const ins = async (objeto, orgao, cnpj, enc) => (await db.query(
    "INSERT INTO licitacoes (chave, objeto, orgao_nome, orgao_cnpj, uf, data_encerramento) VALUES ($1, $2, $3, $4, 'DF', $5) RETURNING id",
    [`t:${s}:${objeto}`, objeto, orgao, cnpj, enc])).rows[0].id;
  const outros = [];
  for (let i = 0; i < 45; i++) outros.push(await ins(`Outro ${i}`, 'Prefeitura X', null, new Date(Date.now() + (i + 1) * 3600e3)));
  const em = await ins('Fábrica de software', 'Empresa de Assistência Técnica e Extensão Rural do DF', cnpjOrgao, '2026-12-21T12:00:00Z');
  for (const id of outros) await db.query("INSERT INTO favoritos (company_id, licitacao_id, status) VALUES ($1, $2, 'em_analise')", [c.id, id]);
  await db.query("INSERT INTO favoritos (company_id, licitacao_id, status, apelido) VALUES ($1, $2, 'vai_participar', 'Fábrica DF')", [c.id, em]);
  const lista = await Chat.acompanhados(c.id, u, 'qual horário da licitação da Emater?');
  assert.strictEqual(lista.length, 40);
  assert.strictEqual(lista[0].id, Number(em));
  assert.strictEqual(lista[0].sigla_orgao, 'EMATER');
  assert.strictEqual(lista[0].situacao, 'Vai participar');
  assert.match(lista[0].encerramento_propostas, /21\/12\/2026,? 09:00/);
  const ctx = await Chat.retrato(c.id, 'alana', u, 'e a Emater?');
  assert.match(ctx, /Editais acompanhados pela empresa/);
  assert.match(ctx, /"sigla_orgao":"EMATER"/);
});

test('fim', { skip: !BANCO && 'sem banco' }, async () => { await require('../src/db').pool.end(); });
