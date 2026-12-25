'use strict';
// Layout do app por usuário (Minha conta > Layout do app): opções separadas para computador e celular.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ejs = require('ejs');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const L = require('../src/layout');

const pedido = (ua) => ({ get: () => ua });
const PC = pedido('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140');
const CEL = pedido('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148');

test('sem escolha: padrão, sem classes e sem "Mais"', () => {
  const t = L.paraTela({ role: 'admin', layout: null }, false);
  assert.strictEqual(t.classes, '');
  assert.deepStrictEqual(t.itens.map((i) => i.id), ['licitacoes', 'favoritos', 'perfil', 'documentos', 'time', 'usuarios', 'ajuda']);
  assert.ok(t.itens.every((i) => !i.desktop.mais && !i.celular.mais));
  assert.strictEqual(L.telaInicial({ layout: null }, PC), '/licitacoes');
});

test('formulário: valores inválidos viram padrão; ordem e itens desmarcados por aparelho', () => {
  const l = L.doForm({ desktop_menu: 'lateral', desktop_texto: '"><script>', desktop_inicio: 'constructor', desktop_ordem: ['time', 'time', 'x', 'licitacoes'], desktop_mostrar: 'time',
    celular_menu: 'lateral', celular_inicio: 'favoritos' });
  assert.strictEqual(l.desktop.menu, 'lateral');
  assert.strictEqual(l.desktop.texto, 'normal');
  assert.strictEqual(l.desktop.inicio, 'licitacoes');
  assert.deepStrictEqual(l.desktop.ordem.slice(0, 2), ['time', 'licitacoes']);
  assert.strictEqual(l.desktop.ordem.length, L.MENU.length);
  assert.deepStrictEqual(l.desktop.ocultos, ['licitacoes'], 'só os que estavam no formulário');
  assert.strictEqual(l.celular.menu, 'topo', 'lateral só existe no computador');
  assert.strictEqual(L.telaInicial({ layout: l }, PC), '/licitacoes');
  assert.strictEqual(L.telaInicial({ layout: l }, CEL), '/favoritos');
  assert.strictEqual(L.telaInicial({ layout: { celular: { menu: 'blocos' } } }, CEL), '/inicio');
});

test('barra do rodapé: só 4 itens; os outros vão para "Mais" só no celular', async () => {
  const user = { name: 'Ana', company_name: 'X', role: 'user', layout: { celular: { menu: 'rodape', ocultos: ['perfil'] } } };
  const layoutApp = L.paraTela(user, false);
  assert.strictEqual(layoutApp.classes, 'lc-menu-rodape');
  assert.deepStrictEqual(layoutApp.itens.filter((i) => i.celular.mais).map((i) => i.id), ['perfil', 'ajuda']);
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'partials', 'header.ejs'), { user, layoutApp, path: '/time', csrf: 't', flash: [], ajudaNovas: 2 });
  assert.match(html, /<html lang="pt-BR" class="lc-menu-rodape">/);
  assert.match(html, /<details class="menu-mais so-c">/);
  assert.match(html, /class="bolinha so-c"/);
  assert.strictEqual(html.match(/href="\/ajuda"/g).length, 2, 'no menu (computador) e em Mais (celular)');
  assert.strictEqual(html.match(/href="\/time"/g).length, 1);
});

test('banco: grava, lê e volta ao padrão', { skip: !BANCO && 'sem TEST_DATABASE_URL' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Layout') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'L', $2, 'x', 'member') RETURNING id", [c.id, `layout-${Date.now()}@x.com`]);
  const ler = async () => (await db.query('SELECT layout FROM users WHERE id = $1', [u.id])).rows[0].layout;
  try {
    const l = L.doForm({ desktop_menu: 'trilho', celular_menu: 'gaveta' });
    await L.gravar(u.id, l); assert.deepStrictEqual(await ler(), l);
    await L.gravar(u.id, null); assert.strictEqual(await ler(), null);
  } finally {
    await db.query('DELETE FROM companies WHERE id = $1', [c.id]);
    await db.pool.end();
  }
});
