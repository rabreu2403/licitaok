'use strict';
// Petronect (fonte ia-petronect, tipo api): esfera no padrão do Perfil e itens como informação complementar.
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');
const api = require('../src/sources/api');
const licitante = require('../src/licitante');

const RAW = {
  OPPORT_NUM: '7004690144', OPPORT_TYPE: 'LDNT', STATUS_DESC: 'Publicado', DESC_DETAIL: '',
  COMPANY_DESC: 'PETROBRAS TRANSPORTE S.A - TRANSPETRO', OPPORT_DESCR: 'Serviços de desenvolvimento e atendim...',
  DESC_OBJ_CONTRAT: 'Serviços de desenvolvimento e atendimento especializado em Sistemas com ênfase em Recursos Humanos na Transpetro',
  REGIONS: [{ REGION: 'RJ', COUNTRY: 'BR' }], START_DATE: '2026-11-11', DOU_PUBL_DATE: '2026-11-11', OPEN_DATE: '2026-12-11', END_DATE: '2026-12-11',
  ITEMS: [
    { ITEM_DESC: 'VALOR TOTAL DA PPU', FAMILY_DESCR: 'Fábrica de software TI' },
    { ITEM_DESC: 'VALOR TOTAL DA PPU', FAMILY_DESCR: '' },
  ],
};
const FONTE = {
  slug: 'ia-petronect',
  config: {
    url: 'https://www.petronect.com.br/sap/opu/odata/SAP/YPCON_GET_XML_SRV/getXMLSet(\'01\')/EvXml/$value',
    itens: 'TAB', esfera: 'federal', plataforma: 'Petronect',
    link: 'https://www.petronect.com.br/busca_intr.html?search={OPPORT_NUM}',
    campos: {
      id: 'OPPORT_NUM', numero: 'OPPORT_NUM', uf: 'REGIONS.0.REGION', objeto: ['DESC_OBJ_CONTRAT', 'OPPORT_DESCR'],
      orgao_nome: 'COMPANY_DESC', data_abertura: 'OPEN_DATE', data_encerramento: 'END_DATE',
      data_publicacao: ['DOU_PUBL_DATE', 'START_DATE'],
      informacao_complementar: ['DESC_DETAIL', 'ITEMS.*.FAMILY_DESCR', 'ITEMS.*.ITEM_DESC'],
    },
  },
};

test('Petronect: esfera "federal" vira "Federal" e os itens entram na informação complementar', () => {
  assert.strictEqual(api.validar(FONTE.config), null);
  const n = api.normalizar(RAW, FONTE);
  assert.strictEqual(n.esfera, 'Federal');
  assert.strictEqual(n.informacao_complementar, 'Fábrica de software TI; VALOR TOTAL DA PPU');
  assert.strictEqual(n.uf, 'RJ');
  assert.ok(n.data_encerramento instanceof Date);
});

test('caminho com "*" percorre a lista; sem lista devolve undefined', () => {
  assert.deepStrictEqual(api.caminho(RAW, 'ITEMS.*.FAMILY_DESCR'), ['Fábrica de software TI']);
  assert.strictEqual(api.caminho(RAW, 'NADA.*.X'), undefined);
});

test('Perfil do licitante não depende de maiúsculas na esfera', () => {
  const pref = { classificacoes: [], esferas: ['Federal', 'Estadual'], administracoes: ['Indireta'] };
  assert.strictEqual(licitante.dentroDoPerfil({ classificacao: null, esfera: 'federal', administracao: null }, pref), true);
  assert.strictEqual(licitante.dentroDoPerfil({ classificacao: null, esfera: 'municipal', administracao: null }, pref), false);
});

const PN = require('../src/sources/petronect');

test('Conector Petronect: link para a lista pública, horários de Brasília, CNPJ, itens e anexos', () => {
  const it = { ...RAW, COMPANY: '905', START_HOUR: '12:00:00', END_HOUR: '12:00:00', OPEN_HOUR: '12:00:00',
    SUB_STATUS: '', NAT_COVERAGE: 'N', ANEXOS: [{ DESCRIPTION: 'EDITAL 7004690144.pdf', PHIO_OBJID: 'X' }],
    HEADER: { YPCON_MODALITY_NAME: 'Licitação, Lei 13.303, Art. 28, CAPUT' } };
  const n = PN.normalizar(it, { slug: 'ia-petronect' });
  // Mesma chave da antiga fonte tipo api (não duplica).
  assert.strictEqual(n.chave, api.normalizar(RAW, FONTE).chave);
  assert.strictEqual(n.link, PN.LISTA);
  assert.ok(!/busca_intr/.test(n.link));
  assert.strictEqual(n.orgao_cnpj, '02709449000159');
  assert.strictEqual(n.esfera, 'Federal');
  assert.strictEqual(n.modalidade, 'Licitação, Lei 13.303, Art. 28, CAPUT');
  assert.strictEqual(n.data_encerramento.toISOString(), '2026-12-11T15:00:00.000Z');
  assert.match(n.informacao_complementar, /Itens: Fábrica de software TI\./);
  assert.doesNotMatch(n.informacao_complementar, /VALOR TOTAL DA PPU/);
  assert.match(n.informacao_complementar, /Anexos no portal: EDITAL 7004690144\.pdf/);
  assert.match(n.informacao_complementar, /procure o número 7004690144/);
  assert.deepStrictEqual(PN.anexos({ raw: it }), ['EDITAL 7004690144.pdf']);
  assert.ok(PN.ehPetronect({ fontes: ['ia-petronect'] }));
  assert.ok(!PN.ehPetronect({ fontes: ['pncp'], plataforma: null }));
});

test('Conector Petronect: lê o feed e busca só os cabeçalhos que faltam', async () => {
  const urlSegura = require('../src/sources/url-segura');
  const original = urlSegura.requisitar;
  const pedidos = [];
  urlSegura.requisitar = async (url) => {
    pedidos.push(url);
    if (url === PN.FEED) return { status: 200, texto: JSON.stringify({ TAB: [{ ...RAW, OPPORT_NUM: '1' }, { ...RAW, OPPORT_NUM: '2' }] }) };
    return { status: 200, texto: JSON.stringify({ d: { Data: JSON.stringify({ TAB: { YPCON_MODALITY_NAME: 'Pregão Eletrônico' } }) } }) };
  };
  delete require.cache[require.resolve('../src/sources/petronect')];
  try {
    const P = require('../src/sources/petronect');
    const db = { query: async () => ({ rows: [{ numero: '1', h: { YPCON_MODALITY_NAME: 'Licitação' } }] }) };
    const lotes = [];
    for await (const l of P.fetchAll({ fonte: { slug: 'ia-petronect', config: {} }, db, log: () => {} })) lotes.push(...l);
    assert.strictEqual(lotes.length, 2);
    assert.strictEqual(pedidos.filter((u) => /headerInfoSet/.test(u)).length, 1);
    assert.strictEqual(lotes[0].modalidade, 'Licitação');
    assert.strictEqual(lotes[1].modalidade, 'Pregão Eletrônico');
  } finally {
    urlSegura.requisitar = original;
    delete require.cache[require.resolve('../src/sources/petronect')];
  }
});

test('Conector Petronect: não pede application/json (o portal responde 406) e explica a página de erro', async () => {
  const urlSegura = require('../src/sources/url-segura');
  const original = urlSegura.requisitar;
  const feitos = [];
  // Como o portal faz desde 04/12/2026: o feed é text/plain; quem só aceita JSON cai na página de erro, com status 200.
  urlSegura.requisitar = async (url, o) => {
    feitos.push(o);
    if (url !== PN.FEED) return { status: 200, url, texto: JSON.stringify({ d: { Data: JSON.stringify({ TAB: {} }) } }) };
    if (o.accept === 'application/json' || (o.cabecalhos || {}).Accept === 'application/json') {
      return { status: 200, url: 'https://www.petronect.com.br/irj/erros/petronect/erro_406.html', texto: '<!DOCTYPE html>' };
    }
    return { status: 200, url, texto: JSON.stringify({ TAB: [RAW] }) };
  };
  delete require.cache[require.resolve('../src/sources/petronect')];
  try {
    const P = require('../src/sources/petronect');
    const coletar = async (config) => {
      const itens = [];
      for await (const l of P.fetchAll({ fonte: { slug: 'ia-petronect', config }, db: { query: async () => ({ rows: [] }) }, log: () => {} })) itens.push(...l);
      return itens;
    };
    assert.strictEqual((await coletar({ cabecalhos: { 'User-Agent': 'X' } })).length, 1);
    assert.ok(feitos.every((o) => o.cabecalhos['User-Agent'] === 'X')); // cabeçalhos da fonte valem
    await assert.rejects(coletar({ cabecalhos: { Accept: 'application/json' } }), /HTTP 406 .*página de erro/);
  } finally {
    urlSegura.requisitar = original;
    delete require.cache[require.resolve('../src/sources/petronect')];
  }
});
