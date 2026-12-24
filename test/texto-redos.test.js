'use strict';
// Garante que a extração de texto de HTML não trava a thread com entrada grande e malformada (ReDoS).
// O /<tag>[\s\S]*?<\/tag>/ antigo era O(n^2): numa página com muitas tags abertas e não fechadas o
// tempo explodia (medido: 400 KB ~ 17 s), parando o processo inteiro (Node single-thread).
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'teste';
const test = require('node:test');
const assert = require('node:assert');
const { stripHtml, removerBlocos } = require('../src/sources/text');
const { textoUtil } = require('../src/catalogo');

test('texto: HTML enorme e malformado não trava (sem ReDoS)', () => {
  const grande = '<nav>z'.repeat(40000) + '<h1>w'.repeat(40000); // ~480 KB, muitas tags sem fechar
  const ini = Date.now();
  const t1 = textoUtil(grande);
  const t2 = stripHtml('<script>' + 'x'.repeat(400000)); // bloco sem fechamento
  const ms = Date.now() - ini;
  assert.strictEqual(typeof t1, 'string');
  assert.strictEqual(typeof t2, 'string');
  assert.ok(ms < 3000, `demorou ${ms} ms (esperado < 3000; indício de ReDoS)`);
});

test('texto: removerBlocos/stripHtml tiram o bloco e seu conteúdo', () => {
  assert.strictEqual(removerBlocos('A<script>mau()</script>B', ['script']).replace(/\s+/g, ''), 'AB');
  assert.strictEqual(stripHtml('oi<style>.x{color:red}</style> mundo'), 'oi mundo');
  assert.strictEqual(stripHtml('<p>Olá</p><script>roubar()</script><p>mundo</p>'), 'Olá mundo');
});
