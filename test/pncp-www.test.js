'use strict';
// pncp.gov.br (sem www) passou a ter certificado só para www.pncp.gov.br (17/12/2026): todo pedido vai para o www.
const test = require('node:test');
const assert = require('node:assert');
const { hostCerto } = require('../src/sources/rede');

test('pncp: pedidos para pncp.gov.br vão para www.pncp.gov.br', () => {
  assert.strictEqual(hostCerto('https://pncp.gov.br/api/search/?q=1&pagina=2'), 'https://www.pncp.gov.br/api/search/?q=1&pagina=2');
  assert.strictEqual(hostCerto('https://pncp.gov.br/api/pncp/v1/orgaos/1/compras/2026/3/arquivos'), 'https://www.pncp.gov.br/api/pncp/v1/orgaos/1/compras/2026/3/arquivos');
  assert.strictEqual(hostCerto('https://www.pncp.gov.br/app/editais/1/2026/3'), 'https://www.pncp.gov.br/app/editais/1/2026/3');
  assert.strictEqual(hostCerto('https://compras.gov.br/x'), 'https://compras.gov.br/x');
  assert.strictEqual(hostCerto('nao é url'), 'nao é url');
});
