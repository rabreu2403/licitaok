'use strict';
const test = require('node:test');
const assert = require('node:assert');
require('../src/sources/url-segura')._permitirInternos(true); // estes testes trocam o fetch por um falso
const Module = require('module');

const orig = Module._load;
Module._load = function (r, ...a) { if (/[\\/]db$/.test(r) || r === './db') return { query: async () => ({ rows: [] }) }; return orig.call(this, r, ...a); };
const AL = require('../src/arquivos-licitacao');
Module._load = orig;

test('separa perguntas e respostas, Edital e Termo de Referência', () => {
  assert.strictEqual(AL.tipoDoArquivo('Edital', 'Edital PE 5/2026'), 'edital');
  assert.strictEqual(AL.tipoDoArquivo('Termo de Referência', 'TR'), 'tr');
  assert.strictEqual(AL.tipoDoArquivo(null, 'Resposta ao pedido de esclarecimento sobre o Termo de Referência'), 'qa');
  assert.strictEqual(AL.tipoDoArquivo('Outros', 'Impugnação - Empresa X'), 'qa');
  assert.strictEqual(AL.tipoDoArquivo(null, 'Errata do edital nº 1'), 'qa');
  assert.strictEqual(AL.tipoDoArquivo(null, 'Minuta de contrato'), 'anexo');
});

test('guardar: registro do Compras.gov.br usa o PNCP e guarda Edital e TR pelo Tipo', async () => {
  const queries = [];
  const linha = { id: 7, raw: { orgaoEntidadeCnpj: '03589068000146', anoCompraPncp: 2026, sequencialCompraPncp: 116 }, fontes: ['pncp', 'comprasgov'], arquivos_em: null };
  const fakeDb = {
    query: async (sql, p) => { queries.push([sql, p]); return { rows: /FROM licitacoes WHERE id/.test(sql) ? [linha] : [] }; },
    tx: async (fn) => fn({ query: async (sql, p) => { queries.push([sql, p]); return { rows: [] }; } }),
  };
  const o = Module._load;
  Module._load = function (r, ...a) { if (r === './db') return fakeDb; return o.call(this, r, ...a); };
  delete require.cache[require.resolve('../src/arquivos-licitacao')];
  const AL2 = require('../src/arquivos-licitacao');
  Module._load = o;
  const pdf = (t) => Buffer.from(`%PDF-1.4 ${t}`);
  const API = 'https://www.pncp.gov.br/api/pncp/v1/orgaos/03589068000146/compras/2026/116/arquivos';
  const resp = {
    [API]: JSON.stringify([
      { sequencialDocumento: 1, url: 'https://www.pncp.gov.br/f/1', titulo: 'EDITAL_ANS_116_2026.pdf', tipoDocumentoNome: 'Edital' },
      { sequencialDocumento: 2, url: 'https://www.pncp.gov.br/f/2', titulo: '30/2026.pdf', tipoDocumentoNome: 'Mapa de Riscos' },
      { sequencialDocumento: 3, url: 'https://www.pncp.gov.br/f/3', titulo: '22/2026.pdf', tipoDocumentoNome: 'Estudo Técnico Preliminar' },
      { sequencialDocumento: 4, url: 'https://www.pncp.gov.br/f/4', titulo: '140/2026.pdf', tipoDocumentoNome: 'Termo de Referência' },
    ]),
    'https://www.pncp.gov.br/f/1': pdf('edital'), 'https://www.pncp.gov.br/f/2': pdf('riscos'), 'https://www.pncp.gov.br/f/3': pdf('etp'), 'https://www.pncp.gov.br/f/4': pdf('tr'),
  };
  const of = global.fetch;
  global.fetch = async (u) => (resp[String(u)] ? new Response(resp[String(u)], { status: 200 }) : new Response('', { status: 404 }));
  try {
    const r = await AL2.guardar(7, { forcar: true });
    assert.strictEqual(r.baixados.length, 4);
    const ins = queries.filter(([s]) => /INSERT INTO licitacao_arquivos/.test(s)).map(([, p]) => [p[1], p[2], p[5] !== null]);
    assert.deepStrictEqual(ins.filter(([, , g]) => g).map(([t, ti]) => [t, ti]), [['edital', 'EDITAL_ANS_116_2026.pdf'], ['tr', '140/2026.pdf']]);
    assert.ok(queries.some(([s, p]) => /arquivos_origem=\$2/.test(s) && p[1] === 'PNCP'));
  } finally {
    global.fetch = of;
  }
});
