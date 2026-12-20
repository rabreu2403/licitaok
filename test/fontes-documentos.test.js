'use strict';
const test = require('node:test');
const assert = require('node:assert');
const FD = require('../src/fontes-documentos');

// fetch falso: responde por URL.
function comRespostas(mapa, fn) {
  const orig = global.fetch;
  const pedidos = [];
  global.fetch = async (url) => {
    pedidos.push(String(url));
    const r = Object.entries(mapa).find(([k]) => String(url).startsWith(k));
    if (!r) return new Response('nao achei', { status: 404 });
    const corpo = typeof r[1] === 'string' ? r[1] : JSON.stringify(r[1]);
    return new Response(corpo, { status: 200 });
  };
  return fn(pedidos).finally(() => { global.fetch = orig; });
}

const ARQS = [
  { sequencialDocumento: 1, url: 'https://www.pncp.gov.br/a/1', titulo: 'EDITAL_ANS_116_2026_E_ANEXOS.zip', tipoDocumentoNome: 'Edital', tipoDocumentoId: 2 },
  { sequencialDocumento: 2, url: 'https://www.pncp.gov.br/a/2', titulo: '30/2026.pdf', tipoDocumentoNome: 'Mapa de Riscos' },
  { sequencialDocumento: 4, url: 'https://www.pncp.gov.br/a/4', titulo: '140/2026.pdf', tipoDocumentoNome: 'Termo de Referência', tipoDocumentoId: 4 },
];
const API = 'https://www.pncp.gov.br/api/pncp/v1/orgaos/03589068000146/compras/2026/116/arquivos';

test('identifica a compra no PNCP venha o registro do PNCP ou do Compras.gov.br', () => {
  const esperado = { cnpj: '03589068000146', ano: 2026, seq: 116 };
  assert.deepStrictEqual(FD.idPncp({ raw: { orgaoEntidade: { cnpj: '03589068000146' }, anoCompra: 2026, sequencialCompra: 116 } }), esperado);
  assert.deepStrictEqual(FD.idPncp({ raw: { orgaoEntidadeCnpj: '03589068000146', anoCompraPncp: 2026, sequencialCompraPncp: 116 } }), esperado);
  assert.deepStrictEqual(FD.idPncp({ raw: {}, numero_controle_pncp: '03589068000146-1-000116/2026' }), esperado);
  assert.deepStrictEqual(FD.idPncp({ raw: {}, link: 'https://www.pncp.gov.br/app/editais/03589068000146/2026/116' }), esperado);
  assert.deepStrictEqual(FD.idPncp({ raw: {}, objeto: 'Aviso. Íntegra no PNCP nº 03589068000146-1-000116/2026.' }), esperado);
  assert.strictEqual(FD.idPncp({ raw: {}, link: 'https://www.in.gov.br/web/dou/-/aviso' }), null);
});

test('PNCP: usa a API de arquivos com o Tipo de cada documento', () => comRespostas({ [API]: ARQS }, async () => {
  const r = await FD.localizar({ raw: { orgaoEntidadeCnpj: '03589068000146', anoCompraPncp: 2026, sequencialCompraPncp: 116 }, fontes: ['pncp', 'comprasgov'] });
  assert.strictEqual(r.origem, 'PNCP');
  assert.deepStrictEqual(r.lista.map((a) => a.tipoInformado), ['Edital', 'Mapa de Riscos', 'Termo de Referência']);
}));

test('PNCP: aceita a resposta no formato { documentos }', () => comRespostas({ [API]: { documentos: ARQS } }, async () => {
  const r = await FD.localizar({ raw: {}, numero_controle_pncp: '03589068000146-1-000116/2026' });
  assert.strictEqual(r.lista.length, 3);
}));

test('DOU: acha o número do PNCP na página do aviso', () => comRespostas({
  'https://www.in.gov.br/web/dou/-/aviso-1': '<p>PREGÃO ELETRÔNICO Nº 116/2026. Edital no PNCP: 03589068000146-1-000116/2026</p>',
  [API]: ARQS,
}, async () => {
  const r = await FD.localizar({ raw: {}, fontes: ['dou'], link: 'https://www.in.gov.br/web/dou/-/aviso-1' });
  assert.match(r.origem, /PNCP/);
  assert.strictEqual(r.lista.length, 3);
}));

test('DOU: segue o endereço citado no aviso quando não há número do PNCP', () => comRespostas({
  'https://www.in.gov.br/web/dou/-/aviso-2': '<p>O Edital poderá ser obtido em www.prefeitura.sp.gov.br/licitacoes/pe-12-2026.</p>',
  'https://www.prefeitura.sp.gov.br/licitacoes/pe-12-2026': '<a href="/arq/edital-pe12.pdf">Edital PE 12/2026</a> <a href="/arq/anexo1.pdf">Anexo I - Termo de Referência</a> <a href="/contato">Contato</a>',
}, async () => {
  const r = await FD.localizar({ raw: {}, fontes: ['dou'], link: 'https://www.in.gov.br/web/dou/-/aviso-2' });
  assert.match(r.origem, /prefeitura\.sp\.gov\.br/);
  assert.deepStrictEqual(r.lista.map((a) => a.url), ['https://www.prefeitura.sp.gov.br/arq/edital-pe12.pdf', 'https://www.prefeitura.sp.gov.br/arq/anexo1.pdf']);
  assert.match(r.lista[1].titulo, /Termo de Referência/);
}));

test('Página web: pega os links de PDF/ZIP da página da licitação', () => comRespostas({
  'https://camara.mg.gov.br/licitacao/9': '<a href="https://cdn.x.com/f/9.zip">Edital e anexos</a><a href="download.php?id=7">Baixar Termo de Referência</a><a href="/noticias">Notícias sobre o edital</a>',
}, async () => {
  const r = await FD.localizar({ raw: {}, fontes: ['camara-mg'], link: 'https://camara.mg.gov.br/licitacao/9' });
  assert.strictEqual(r.origem, 'página da licitação na fonte');
  assert.deepStrictEqual(r.lista.map((a) => a.url), ['https://cdn.x.com/f/9.zip', 'https://camara.mg.gov.br/licitacao/download.php?id=7']);
}));

test('sem PNCP nem página: avisa para anexar na etapa 1', async () => {
  const r = await FD.localizar({ raw: {}, fontes: ['web'] });
  assert.strictEqual(r.lista.length, 0);
  assert.match(r.aviso, /não tem número do PNCP/);
});

test('PNCP sem arquivos e página sem documentos: aviso diz onde procurou', () => comRespostas({
  [API]: [],
  'https://cnetmobile.estaleiro.serpro.gov.br/x': '<html>app</html>',
}, async () => {
  const r = await FD.localizar({ raw: {}, numero_controle_pncp: '03589068000146-1-000116/2026', link: 'https://www.pncp.gov.br/app/editais/03589068000146/2026/116', link_origem: 'https://cnetmobile.estaleiro.serpro.gov.br/x', fontes: ['comprasgov'] });
  assert.strictEqual(r.lista.length, 0);
  assert.match(r.aviso, /no PNCP nem na página da fonte/);
}));
