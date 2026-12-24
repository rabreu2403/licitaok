'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { separarAvisos } = require('../src/sources/diario-texto');
const doe = require('../src/sources/doe');

// Trecho real do Diário Oficial de Curitiba de 30/11/2026 (texto do Querido Diário), com cabeçalho de página repetido.
const CAB = 'DIÁRIO OFICIAL ELETRÔNICO\nATOS DO MUNICÍPIO DE CURITIBA\nNº 221 - ANO XV\nCURITIBA, SEGUNDA-FEIRA, 30 DE NOVEMBRO DE 2026\n';
const TEXTO = `${CAB}Página 4
SECRETARIA MUNICIPAL DA SAÚDE - SMS
AVISO DE LICITAÇÃO - PREGÃO ELETRÔNICO
PROCESSO: PREGÃO ELETRÔNICO Nº 089/2026 – SMS.
OBJETO: AQUISIÇÃO DE COLCHÕES HOSPITALARES E PARA MACA DE AMBULÂNCIA PARA SECRETARIA
MUNICIPAL DA SAÚDE – EXCLUSIVO PARA MICROEMPRESAS.
ENVIO DE PROPOSTA: a partir da publicação do edital, ou seja, do dia 30/11/2026 até às 09h30min. do dia 10/12/2026.
O EDITAL ESTÁ À DISPOSIÇÃO DOS INTERESSADOS NO PORTAL DE COMPRAS DA PREFEITURA MUNICIPAL DE
CURITIBA: www.e-compras.curitiba.pr.gov.br. Valor estimado R$ 120.500,00.
Secretaria Municipal da Saúde, 30 de novembro de 2026.
${CAB}Página 5
EXTRATO DE CONTRATO Nº 55/2026
Contratada: Fulano Ltda. Objeto: fornecimento de pregão eletrônico 12/2026, valor R$ 10,00 e outras coisas mais.
${CAB}Página 6
FUNDAÇÃO DE AÇÃO SOCIAL - FAS
AVISO DE LICITAÇÃO - PREGÃO ELETRÔNICO
A URBS torna público, para conhecimento dos interessados, que fará realizar Licitação, PREGÃO ELETRÔNICO FUC Nº 027/2026.
OBJETO: Fornecimento de transformador, kit reparos e outros itens.
HOMOLOGAÇÃO
Fica homologado o pregão eletrônico 11/2026 em favor de Empresa X Ltda, conforme processo administrativo.
${CAB}Página 7
`;

test('Diário em texto: separa os avisos, tira cabeçalhos e acha o órgão', () => {
  const avisos = separarAvisos(TEXTO, { base: 'x' });
  assert.strictEqual(avisos.length, 2);
  assert.strictEqual(avisos[0].orgao, 'SECRETARIA MUNICIPAL DA SAÚDE - SMS');
  assert.match(avisos[0].texto, /COLCHÕES HOSPITALARES/);
  assert.doesNotMatch(avisos[0].texto, /EXTRATO DE CONTRATO|ATOS DO MUNICÍPIO/);
  assert.strictEqual(avisos[1].orgao, 'FUNDAÇÃO DE AÇÃO SOCIAL - FAS');
  assert.doesNotMatch(avisos[1].texto, /homologado/);
  // o id é estável (a mesma edição baixada de novo não duplica)
  assert.deepStrictEqual(separarAvisos(TEXTO, { base: 'x' }).map((a) => a.id), avisos.map((a) => a.id));
});

test('Capitais pelo Querido Diário: registradas no conector doe e normalizadas como municipais', () => {
  const qd = require('../src/sources/municipios/querido-diario');
  for (const k of Object.keys(qd.CAPITAIS)) assert.ok(doe.ESTADOS[k], k);
  const cur = doe.ESTADOS['PR-CURITIBA'];
  const [a] = separarAvisos(TEXTO, { base: 'x' });
  const item = { id: a.id, title: a.titulo, excerpt: a.texto, date: '2026-11-30T12:00:00-03:00', orgao: a.orgao, link: 'https://data.queridodiario.ok.org.br/4106902/x.pdf' };
  assert.ok(doe.anunciaLicitacao(item.title, item.excerpt));
  const n = doe.normalize(item, { slug: 'doc-curitiba', config: { diario: 'PR-CURITIBA' } }, cur);
  assert.strictEqual(n.esfera, 'Municipal');
  assert.strictEqual(n.municipio, 'Curitiba');
  assert.strictEqual(n.uf, 'PR');
  assert.strictEqual(n.modalidade_id, 6);
  assert.strictEqual(n.valor_estimado, 120500);
  assert.strictEqual(n.orgao_nome, 'SECRETARIA MUNICIPAL DA SAÚDE - SMS');
  assert.strictEqual(n.data_publicacao.toISOString().slice(0, 10), '2026-11-30');
});

test('Capitais pelo Querido Diário: lê as edições do período e não derruba a coleta se um arquivo falhar', async () => {
  const http = require('../src/sources/http');
  const orig = { getJson: http.getJson, getText: http.getText };
  const urls = [];
  http.getJson = async (url) => { urls.push(url); return { gazettes: [{ date: '2026-11-30', edition: '221', txt_url: 'https://t/1.txt', url: 'https://t/1.pdf' }, { date: '2026-12-01', edition: '222', txt_url: 'https://t/2.txt', url: 'https://t/2.pdf' }] }; };
  http.getText = async (url) => { if (url.endsWith('2.txt')) throw new Error('HTTP 404'); return TEXTO; };
  delete require.cache[require.resolve('../src/sources/municipios/querido-diario')];
  try {
    const qd = require('../src/sources/municipios/querido-diario');
    const logs = [];
    const lotes = [];
    for await (const l of qd.ADAPTADORES['PR-CURITIBA'].publicacoes({ de: new Date(2026, 10, 29), ate: new Date(2026, 11, 2), log: (m) => logs.push(m) })) lotes.push(l);
    assert.match(urls[0], /territory_ids=4106902&published_since=2026-11-29&published_until=2026-12-02/);
    assert.strictEqual(lotes.length, 1);
    assert.strictEqual(lotes[0][0].link, 'https://t/1.pdf');
    assert.ok(logs.some((m) => /falhou/.test(m)));
  } finally {
    Object.assign(http, orig);
    delete require.cache[require.resolve('../src/sources/municipios/querido-diario')];
  }
});

test('BH: percorre o sumário e limpa o HTML do ato', () => {
  const bh = doe.ESTADOS['MG-BELO-HORIZONTE'];
  const sumario = [{ tipo: 'O', filhos: [{ tipo: 'A', id: 1, categoria: { nome_categoria: 'LICITAÇÃO' } }, { tipo: 'O', filhos: [{ tipo: 'A', id: 2 }] }] }];
  assert.deepStrictEqual(bh.atosDoSumario(sumario).map((a) => a.id), [1, 2]);
  assert.strictEqual(bh.textoDoHtml('<p>AVISO DE LICITA&Ccedil;&Atilde;O</p><p>Preg&atilde;o n&ordm; 5</p>'), 'AVISO DE LICITAÇÃO\nPregão nº 5');
});

test('Salvador: lê o JSON do atributo data-page', () => {
  const html = '<div id="app" data-page="{&quot;props&quot;:{&quot;publicacoes&quot;:[{&quot;id&quot;:6649,&quot;tipo_ato&quot;:&quot;aviso&quot;}]}}"></div>';
  assert.deepStrictEqual(doe.ESTADOS['BA-SALVADOR'].propsDaPagina(html).publicacoes, [{ id: 6649, tipo_ato: 'aviso' }]);
});

test('Manaus e João Pessoa: acham os PDFs do dia nas páginas de edições', () => {
  const m = doe.ESTADOS['AM-MANAUS'].cadernosDaPagina('<a href="https://dom.manaus.am.gov.br/pdf/2026/dezembro/DOM%206448%2001.12.2026%20CAD%202.pdf">x</a>');
  assert.deepStrictEqual(m, [{ url: 'https://dom.manaus.am.gov.br/pdf/2026/dezembro/DOM%206448%2001.12.2026%20CAD%202.pdf', data: '2026-12-01', rotulo: 'nº 6448 cad 2' }]);
  const jp = doe.ESTADOS['PB-JOAO-PESSOA'].edicoesDaPagina('<h4><a href="/doe-jp/edicao-1147-2026/">01/12/2026 | Edição 1147/2026</a>\n</h4>\n <a href="https://www.joaopessoa.pb.gov.br/wp-content/uploads/2026/12/2026_Diario_1147_01-12.pdf" class="btn">');
  assert.deepStrictEqual(jp, [{ url: 'https://www.joaopessoa.pb.gov.br/wp-content/uploads/2026/12/2026_Diario_1147_01-12.pdf', data: '2026-12-01', rotulo: 'Edição 1147/2026' }]);
});

test('João Pessoa: usa a API do site e só vai à página se a API falhar', async (t) => {
  const http = require('../src/sources/http');
  const pdf = 'https://www.joaopessoa.pb.gov.br/wp-content/uploads/2026/12/2026_Diario_1161_23-12.pdf';
  const pedidos = [];
  let api = true;
  t.mock.method(http, 'getJson', async (url) => {
    pedidos.push(url);
    if (!api) throw new Error('HTTP 403');
    if (url.includes('/doe-jp?')) return url.includes('2026-12-23') ? [{ id: 7, title: { rendered: 'Edi&ccedil;&atilde;o 1161/2026' } }] : [];
    return [{ id: 8, post: 7, mime_type: 'application/pdf', source_url: pdf }, { id: 9, post: 7, mime_type: 'image/jpeg', source_url: 'https://x/capa.jpg' }];
  });
  t.mock.method(http, 'getText', async () => { throw new Error('redirecionamentos demais'); });
  const baixados = [];
  t.mock.method(http, 'getBuffer', async (url) => { baixados.push(url); return { buf: require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'diario.pdf')) }; });
  const coletar = async () => { const l = []; for await (const x of doe.ESTADOS['PB-JOAO-PESSOA'].publicacoes({ de: new Date(2026, 11, 22), ate: new Date(2026, 11, 23), log: () => {} })) l.push(...x); return l; };
  const itens = await coletar();
  assert.ok(itens.length && itens.every((i) => i.link === pdf));
  assert.deepStrictEqual(baixados, [pdf]);
  assert.ok(pedidos.some((u) => u.startsWith('https://www.joaopessoa.pb.gov.br/wp-json/wp/v2/media?parent=7&')));
  api = false;
  await assert.rejects(coletar(), /HTTP 403/);
});

test('Fortaleza: lê as edições da busca', () => {
  const r = { list: { entries: [{ entry: { id: 'a4e9', name: '30112026 - 18447.pdf', isFile: true, nrDiarioOficial: '18447', dataPublicacao: '2026-11-30T00:00:00' } }] } };
  assert.deepStrictEqual(doe.ESTADOS['CE-FORTALEZA'].edicoesDaBusca(r), [{ id: 'a4e9', nome: '30112026 - 18447.pdf', numero: '18447', data: '2026-11-30' }]);
});

test('Teresina: acha o PDF pela data da linha da tabela', () => {
  const html = '<tr><td width="10%">4391</td><td width="15%">01/12/2026</td><td><ul><li><a href="http://dom.pmt.pi.gov.br/admin/upload/DOM4391-01122026-ASSINADO.pdf" title="x">DOM4391-01122026</a></li></ul></td></tr>';
  assert.deepStrictEqual(doe.ESTADOS['PI-TERESINA'].pdfsPorLinha(html, 'https://dom.pmt.pi.gov.br/'), [
    { url: 'http://dom.pmt.pi.gov.br/admin/upload/DOM4391-01122026-ASSINADO.pdf', data: '2026-12-01', rotulo: 'DOM4391-01122026' },
  ]);
});

test('São Luís: separa as matérias do texto da edição', async () => {
  const sl = doe.ESTADOS['MA-SAO-LUIS'];
  const txt = 'DIARIO OFICIAL\nTotal de publicacoes: 2\n\n32. AVISO DE LICITAÇÃO - PREGÃO ELETRÔNICO Nº 90/2026\nCategoria: Aviso\nOrgao: CPL\nResumo: Objeto: aquisição de material.\n\n33. EXTRATO\nCategoria: Extrato\nOrgao: SEMUS\nResumo: CONTRATANTE X';
  assert.deepStrictEqual(sl.materiasDoTexto(txt).map((m) => [m.n, m.categoria, m.orgao]), [[32, 'Aviso', 'CPL'], [33, 'Extrato', 'SEMUS']]);
  const http = require('../src/sources/http');
  const orig = { getJson: http.getJson, getText: http.getText };
  http.getJson = async () => ({ editions: [{ id: 184, edition_number: 'Edição nº 281', edition_date: '2026-12-01T00:00:00.000Z' }] });
  http.getText = async () => txt;
  try {
    const itens = [];
    for await (const b of sl.publicacoes({ de: new Date(2026, 11, 1), ate: new Date(2026, 11, 1) })) itens.push(...b);
    assert.deepStrictEqual(itens.map((i) => i.id), ['slz-184-32', 'slz-184-33']);
  } finally { Object.assign(http, orig); }
});
