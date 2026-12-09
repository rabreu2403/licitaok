'use strict';
// Tema escuro: no escuro --pri é cor de TEXTO clara. Fundo verde-mata usa --fundo-marca; texto sobre o limão usa --sobre-lima.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

for (const f of ['style.css', 'ajuda.css']) {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  test(`${f}: nenhum fundo com var(--pri) (use var(--fundo-marca))`, () => {
    const ruins = css.split('\n').filter((l) => /background(-color)?:\s*var\(--pri\)/.test(l));
    assert.deepStrictEqual(ruins, []);
  });
  test(`${f}: texto sobre o limão usa var(--sobre-lima)`, () => {
    const ruins = css.split('\n').filter((l) => /background:\s*var\(--lima\)/.test(l) && /(^|[^-])color:\s*var\(--pri\)/.test(l));
    assert.deepStrictEqual(ruins, []);
  });
}

test('tema-escuro.css: regras com :where() para não vencer variações como .nota-circ.n5', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'tema-escuro.css'), 'utf8');
  const ruins = css.split('\n').filter((l) => /(^|[\s,])\[data-tema="escuro"\]\s/.test(l));
  assert.deepStrictEqual(ruins, []);
});
