'use strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');
const { calcularNota } = require('../src/aderencia');
const perfil = require('../src/perfil');
const pncp = require('../src/sources/pncp');
const dou = require('../src/sources/dou');
const web = require('../src/sources/web');
const { plataformaTagger } = require('../src/sync');
const { detectarModalidade } = require('../src/sources/text');
const whatsapp = require('../src/whatsapp');
const catalogo = require('../src/catalogo');

const P = { palavras: ['notebook', 'manutenção predial', 'suprimentos informática'], excluir: ['pavimentação'], ufs: [], cnaes: ['Comércio varejista de equipamentos de informática'] };

test('aderência: 5 para produto composto no objeto', () => {
  assert.strictEqual(calcularNota({ objeto: 'Contratação de empresa para manutenção predial preventiva' }, P).nota, 5);
});
test('aderência: 4 para produto de uma palavra (com plural)', () => {
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de notebooks para escolas' }, P).nota, 4);
});
test('aderência: 5 para dois produtos', () => {
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de notebooks e suprimentos de informática' }, P).nota, 5);
});
test('aderência: 3 só nas informações complementares', () => {
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de equipamentos diversos', informacao_complementar: 'inclui notebook' }, P).nota, 3);
});
test('aderência: CNAE sozinho não seleciona, 1 sem relação, 1 com exclusão', () => {
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de equipamentos de informática diversos' }, P).nota, 1);
  assert.strictEqual(calcularNota({ objeto: 'Gêneros alimentícios para merenda' }, P).nota, 1);
  assert.strictEqual(calcularNota({ objeto: 'Notebook e pavimentação asfáltica' }, P).nota, 1);
});
test('aderência: fora da UF de interesse cai 1 ponto', () => {
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de notebooks', uf: 'AM' }, { ...P, ufs: ['SP'] }).nota, 3);
});
test('CNPJ: validação e extração', () => {
  assert.ok(perfil.cnpjValido('00.000.000/0001-91'));
  assert.ok(!perfil.cnpjValido('11.111.111/1111-11'));
  assert.deepStrictEqual(perfil.extrairCnpjs('a 00.000.000/0001-91\n33000167000101'), ['00000000000191', '33000167000101']);
});
test('CNAE -> palavras sugeridas', () => {
  const s = perfil.sugerirPalavras([{ descricao: 'Comércio varejista especializado de equipamentos e suprimentos de informática' }]);
  assert.ok(s.length && s.every((x) => !/comércio|varejista/.test(x)), s.join('|'));
});
test('PNCP normalize', () => {
  const n = pncp.normalize({ numeroControlePNCP: '1-1-1/2026', anoCompra: 2026, sequencialCompra: 7, objetoCompra: 'X', modalidadeId: 6,
    orgaoEntidade: { cnpj: '123', razaoSocial: 'ORG', esferaId: 'M' }, unidadeOrgao: { ufSigla: 'SP', municipioNome: 'Santos' }, valorTotalEstimado: 10.5,
    dataEncerramentoProposta: '2026-12-01T10:00:00' });
  assert.strictEqual(n.chave, '1-1-1/2026');
  assert.strictEqual(n.link, 'https://www.pncp.gov.br/app/editais/123/2026/7');
  assert.strictEqual(n.esfera, 'Municipal');
  assert.strictEqual(n.modalidade, 'Pregão - Eletrônico');
});
test('Plataforma: marca Licitar Digital pelo link de origem', () => {
  const tag = plataformaTagger([{ slug: 'licitardigital', tipo: 'plataforma', ativo: true, config: { dominios: ['licitardigital.com.br'] } }]);
  assert.deepStrictEqual(tag({ fontes: ['pncp'], link_origem: 'https://app.licitardigital.com.br/x' }).fontes, ['pncp', 'licitardigital']);
});
test('DOU: extrai resultados do HTML', () => {
  const html = '<script id="_br_com_seatecnologia_in_buscadou_BuscaDouPortlet_params" type="application/json">{"jsonArray":[{"urlTitle":"aviso-1","title":"AVISO DE LICITAÇÃO PREGÃO ELETRÔNICO Nº 90012/2026","content":"Objeto: aquisição de notebooks. Valor R$ 1.234,56","pubDate":"27/11/2026","hierarchyStr":"Ministério X/Secretaria Y"}]}</script>';
  const it = dou.normalize(dou.extrairResultados(html)[0], 'dou');
  assert.strictEqual(it.modalidade_id, 6);
  assert.strictEqual(it.valor_estimado, 1234.56);
  assert.strictEqual(it.orgao_nome, 'Ministério X');
  assert.strictEqual(it.link, 'https://www.in.gov.br/web/dou/-/aviso-1');
});
test('Web: RSS e HTML', () => {
  const rss = web.parseFeed('<rss><channel><item><title>Pregão 10/2026</title><link>https://a.gov.br/1</link><description><![CDATA[<p>Edital</p>]]></description></item></channel></rss>');
  assert.strictEqual(rss[0].link, 'https://a.gov.br/1');
  const links = web.parseHtmlLinks('<a href="/ed/2">Aviso de licitação - Pregão Eletrônico 2/2026</a>', 'https://b.gov.br/lista');
  assert.strictEqual(links[0].link, 'https://b.gov.br/ed/2');
  assert.strictEqual(detectarModalidade('CONCORRÊNCIA ELETRÔNICA 3').modalidade_id, 4);
});
test('WhatsApp: normaliza telefone', () => {
  assert.strictEqual(whatsapp.normalizarTelefone('(11) 98888-7777'), '5511988887777');
  assert.strictEqual(whatsapp.normalizarTelefone('123'), null);
});
test('Site: termos frequentes', () => {
  const t = catalogo.termosFrequentes(catalogo.textoUtil('<title>Acme Notebooks</title><h2>Notebooks corporativos</h2><p>Venda de notebooks e impressoras</p><footer>contato</footer>'));
  assert.strictEqual(t[0], 'notebooks');
});

// ---- Correção: editais de credenciamento sem relação não podem ter nota alta ----
const PG = { palavras: ['desenvolvimento de projetos', 'oficinas', 'gestão de sistemas', 'software'], excluir: [], cnaes: ['Desenvolvimento de programas de computador sob encomenda'] };
test('aderência: credenciamento sem relação com palavras genéricas fica ≤ 2', () => {
  for (const objeto of [
    'Credenciamento de oficineiros para desenvolvimento de oficinas culturais de capoeira',
    'Credenciamento de pessoas jurídicas para fornecimento de 1.500 refeições (café da manhã)',
    'Credenciamento de profissionais de saúde para atendimento nos hospitais universitários',
    'Credenciamento de empresas para serviços de georreferenciamento de imóveis rurais',
  ]) assert.ok(calcularNota({ objeto }, PG).nota <= 2, objeto);
});
test('aderência: termo específico ainda dá nota alta', () => {
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de licenças de software de gestão' }, PG).nota, 4);
  assert.strictEqual(calcularNota({ objeto: 'Contratação de manutenção predial e notebooks' }, P).nota, 5);
});
test('aderência: explica o motivo da nota', () => {
  assert.match(calcularNota({ objeto: 'Aquisição de notebooks para escolas' }, P).motivo, /notebook/);
  assert.match(calcularNota({ objeto: 'Credenciamento para oficinas de capoeira' }, PG).motivo, /genéricas/);
});
test('aprendizado: edital parecido com um rejeitado recebe nota 1; termo fraco perde força', () => {
  const { radicais } = require('../src/aderencia');
  const rej = 'Aquisição de software para gestão hospitalar do hospital universitário';
  const perfil = { ...PG, rejeitados: [{ objeto: rej, radicais: radicais(rej) }] };
  const r = calcularNota({ objeto: 'Aquisição de software de gestão hospitalar para hospital universitário' }, perfil);
  assert.strictEqual(r.nota, 1);
  assert.match(r.motivo, /sem relevância/);
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de licenças de software antivírus' }, perfil).nota, 4);
  const fraco = { ...PG, genericas: new Set([require('../src/aderencia').raiz('software')]) };
  assert.ok(calcularNota({ objeto: 'Aquisição de licenças de software antivírus' }, fraco).nota <= 2);
});

// ---- Perfil do licitante ----
const licitante = require('../src/licitante');
test('licitante: classifica pela natureza jurídica da Receita', () => {
  const c = (descricao, nome, esferaPncp) => licitante.classificar({ nome, esferaPncp, receita: { natureza_descricao: descricao } });
  assert.deepStrictEqual(licitante.rotulo(c('Empresa Pública', 'EMPRESA BRASILEIRA DE PESQUISA AGROPECUARIA', 'Federal')), 'Empresa Pública · Federal · Indireta');
  assert.strictEqual(licitante.rotulo(c('Sociedade de Economia Mista', 'PETROLEO BRASILEIRO S A PETROBRAS', null)), 'Sociedade de Economia Mista · Federal · Indireta');
  assert.strictEqual(licitante.rotulo(c('Órgão Público do Poder Judiciário Federal', 'TRIBUNAL REGIONAL DO TRABALHO DA 2A REGIAO', 'Federal')), 'Órgão Público · Federal · Direta');
  assert.strictEqual(licitante.rotulo(c('Serviço Social Autônomo', 'SERVICO SOCIAL DA INDUSTRIA - SESI', null)), 'Serviço Social Autônomo (Sistema S) · Paraestatal · Não integra (Terceiro Setor)');
  assert.strictEqual(licitante.rotulo(c('Autarquia Federal', 'UNIVERSIDADE FEDERAL DE ALFENAS', 'Federal')), 'Autarquia · Federal · Indireta');
  assert.strictEqual(licitante.rotulo(c('Órgão Público do Poder Executivo Municipal', 'MUNICIPIO DE CAMPINAS', 'Municipal')), 'Órgão Público · Municipal · Direta');
});
test('licitante: classificação provisória pelo nome', () => {
  assert.strictEqual(licitante.rotulo(licitante.classificar({ nome: 'BANCO NACIONAL DE DESENVOLVIMENTO ECONOMICO E SOCIAL', esferaPncp: 'Federal' })), 'Empresa Pública · Federal · Indireta');
  assert.strictEqual(licitante.rotulo(licitante.classificar({ nome: 'SERVICO NACIONAL DE APRENDIZAGEM INDUSTRIAL' })), 'Serviço Social Autônomo (Sistema S) · Paraestatal · Não integra (Terceiro Setor)');
  assert.strictEqual(licitante.classificar({ nome: 'PREFEITURA MUNICIPAL DE SANTOS', esferaPncp: 'Municipal' }).administracao, 'Direta');
  assert.strictEqual(licitante.classificar({ nome: 'HOSPITAL XPTO' }).classificacao, null);
});
test('licitante: fora do perfil recebe nota 1; desconhecido não penaliza', () => {
  const pf = { ...P, licitante: { classificacoes: [], esferas: ['Federal'], administracoes: ['Direta'] } };
  const fora = calcularNota({ objeto: 'Aquisição de notebooks', licitante: { classificacao: 'Empresa Pública', esfera: 'Federal', administracao: 'Indireta' } }, pf);
  assert.strictEqual(fora.nota, 1);
  assert.match(fora.motivo, /fora do perfil/);
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de notebooks', licitante: { classificacao: 'Órgão Público', esfera: 'Federal', administracao: 'Direta' } }, pf).nota, 4);
  assert.strictEqual(calcularNota({ objeto: 'Aquisição de notebooks', licitante: {} }, pf).nota, 4);
});

// ---- Palavras especiais ----
test('palavra especial + produto confirmado = 5+ com estrela', () => {
  const pe = { ...P, especiais: ['escolas', 'ata nacional'] };
  const r = calcularNota({ objeto: 'Aquisição de notebooks para escolas' }, pe);
  assert.strictEqual(r.nota, 5);
  assert.deepStrictEqual(r.especiais, ['escolas']);
  assert.strictEqual(r.verificar, false);
  assert.match(r.motivo, /5\+/);
  // também vale com o produto só nas informações complementares (nota 3) e fora da UF
  const r2 = calcularNota({ objeto: 'Aquisição de equipamentos para escolas', informacao_complementar: 'inclui notebook', uf: 'AM' }, { ...pe, ufs: ['SP'] });
  assert.strictEqual(r2.nota, 5);
});
test('palavra especial sem produto confirmado = A ser verificado', () => {
  const pe = { ...P, especiais: ['escolas'] };
  const r = calcularNota({ objeto: 'Reforma de telhados das escolas municipais' }, pe);
  assert.strictEqual(r.verificar, true);
  assert.strictEqual(r.nota, 1);
  assert.match(r.motivo, /A ser verificado/);
  // exclusão continua valendo
  assert.strictEqual(calcularNota({ objeto: 'Pavimentação no entorno das escolas' }, pe).verificar, false);
});

test('filtros de lista aceitam várias opções e buscas salvas antigas', () => {
  const { limparParams, montarWhere } = require('../src/busca');
  const p = limparParams({ uf: ['sp', 'RJ', 'XX'], modalidade: ['6', '8', '999'], esfera: ['Federal', 'Municipal'], fonte: 'pncp', administracao: '' });
  assert.deepEqual(p.uf, ['SP', 'RJ']);
  assert.deepEqual(p.modalidade, ['6', '8']);
  assert.deepEqual(p.esfera, ['Federal', 'Municipal']);
  assert.deepEqual(p.fonte, ['pncp']); // valor único (busca salva antiga) vira lista
  assert.equal(p.administracao, undefined);
  const { where, values } = montarWhere(p);
  assert.match(where, /THEN '8E' ELSE l\.modalidade_id::text END\) = ANY\(\$\d+::text\[\]\)/); // '8E' = Dispensa Eletrônica
  assert.match(where, /l\.fontes && \$\d+::text\[\]/);
  assert.ok(values.some((v) => Array.isArray(v) && v.includes('Municipal')));
});

test('combinações de palavras: todas as partes em qualquer parte do texto', () => {
  const { parseCombinacoes, radicais } = require('../src/aderencia');
  assert.deepEqual(parseCombinacoes('switch&gerenciável &  PoE\n\n  merenda & agricultura  familiar \nSWITCH & gerenciável & poe\nlimpeza & materiais'),
    ['switch & gerenciável & PoE', 'merenda & agricultura familiar', 'limpeza & materiais']);
  const base = { palavras: ['switch'], excluir: [], ufs: [], cnaes: [], especiais: [], combinacoes: ['switch & gerenciável & PoE'] };
  const casa = calcularNota({ objeto: 'Aquisição de switches gerenciáveis de 24 portas', informacao_complementar: 'Alimentação PoE+ em todas as portas', uf: 'SP' }, base);
  assert.equal(casa.nota, 5);
  assert.equal(casa.especiais.length, 0); // nota 5 comum, sem estrela
  assert.match(casa.motivo, /Nota 5: combinação "switch & gerenciável & PoE"/);
  const falta = calcularNota({ objeto: 'Aquisição de switches gerenciáveis de 24 portas', uf: 'SP' }, base);
  assert.notEqual(falta.nota, 5);
  assert.equal(falta.especiais.length, 0);
  // Vale mesmo sem produto/serviço confirmado.
  const semProduto = calcularNota({ objeto: 'Rede com equipamento gerenciável PoE e switch', uf: 'SP' }, { ...base, palavras: ['notebook'] });
  assert.equal(semProduto.nota, 5);
  assert.equal(semProduto.verificar, false);
  // Combinação prevalece sobre a palavra excluída, e a explicação diz isso.
  const sobre = calcularNota({ objeto: 'Switch gerenciável PoE para a marinha', uf: 'SP' }, { ...base, excluir: ['marinha'] });
  assert.equal(sobre.nota, 5);
  assert.match(sobre.motivo, /A combinação prevaleceu sobre a palavra excluída "marinha"/);
  // Exemplo do Roberto: "Saas & Taxone" contra a palavra excluída "saas".
  const saas = calcularNota({ objeto: 'Contratação de solução SaaS Taxone para apuração de tributos', uf: 'SP' },
    { ...base, palavras: [], combinacoes: ['Saas & Taxone'], excluir: ['saas'] });
  assert.equal(saas.nota, 5);
  assert.match(saas.motivo, /prevaleceu sobre a palavra excluída "saas"/);
  // Sem combinação, a exclusão continua valendo.
  assert.equal(calcularNota({ objeto: 'Switch gerenciável para a marinha', uf: 'SP' }, { ...base, excluir: ['marinha'] }).nota, 1);
  // Edital parecido com um marcado como sem relevância continua com nota 1.
  const rej = { ...base, rejeitados: [{ objeto: 'Switch gerenciável PoE para a marinha', radicais: radicais('Switch gerenciável PoE para a marinha') }] };
  assert.equal(calcularNota({ objeto: 'Switch gerenciável PoE para a marinha', uf: 'SP' }, rej).nota, 1);
});

test('palavra inteira: "SAP" casa "Sistema SAP." mas não "SAPATO"', () => {
  const { radicais, contem, raiz, formas, prefixQuery } = require('../src/aderencia');
  for (const t of ['Sistema SAP.', 'Sistema SAP,', 'Sistema SAP ', 'licença do sap']) assert.ok(contem(radicais(t), 'SAP'), t);
  for (const t of ['Sistema SAPATO ', 'sapatos de segurança', 'SAPUCAIA']) assert.ok(!contem(radicais(t), 'SAP'), t);
  // Plural, gênero e acento continuam tolerados, sempre palavra inteira.
  const pares = [['notebooks', 'notebook'], ['computadores', 'computador'], ['gerenciáveis', 'gerenciável'], ['escolas', 'escola'],
    ['manutenções', 'manutenção'], ['switches', 'switch'], ['MERENDA', 'merenda'], ['papéis', 'papel']];
  for (const [a, b] of pares) assert.equal(raiz(a), raiz(b), `${a} ~ ${b}`);
  assert.notEqual(raiz('notebook'), raiz('note'));
  assert.ok(!contem(radicais('Aquisição de notebooks'), 'note'));
  // Consulta SQL só com palavras inteiras (sem ":*").
  assert.ok(!prefixQuery(['sap']).includes(':*'));
  assert.ok(formas('computador').includes('computadores'));
  assert.ok(formas('manutenção').includes('manutencoes'));
  assert.equal(prefixQuery(['sap', 'erp'], '&'), '(sap | saps) & (erp | erps)');
  // Exclusão também é por palavra inteira.
  const P0 = { palavras: ['sapato de segurança'], excluir: ['sap'], ufs: [], cnaes: [], especiais: [], combinacoes: [] };
  assert.notEqual(calcularNota({ objeto: 'Aquisição de sapato de segurança', uf: 'SP' }, P0).nota, 1);
});

test('nome do órgão escrito no objeto não conta para combinações (e a explicação mostra o trecho)', () => {
  const perf = { palavras: [], excluir: [], ufs: [], cnaes: [], especiais: [], combinacoes: ['desenvolvimento & software'] };
  const ed = {
    objeto: 'Registro de preços para aquisição de licenças de software de gestão para os municípios que compõem o CODEMM Consorcio de Desenvolvimento dos Municipios Mineiros',
    orgao_nome: 'CONSORCIO DE DESENVOLVIMENTO DOS MUNICIPIOS MINEIROS - CODEMM',
    unidade_nome: 'CODEMM - Consórcio de Desenvolvimento dos Municípios Mineiros', uf: 'MG',
  };
  assert.notEqual(calcularNota(ed, perf).nota, 5);
  // Se o objeto fala de desenvolvimento de verdade, continua valendo, com o trecho na explicação.
  const ok = calcularNota({ ...ed, objeto: `Contratação de desenvolvimento de software sob demanda para ${ed.objeto.split('para os ')[1]}` }, perf);
  assert.equal(ok.nota, 5);
  assert.match(ok.motivo, /desenvolvimento: ".*Contratação de desenvolvimento de software/);
  assert.match(ok.motivo, /software: "/);
  // Exclusão continua olhando o texto completo (inclusive o nome do órgão).
  assert.equal(calcularNota(ed, { ...perf, excluir: ['codemm'] }).nota, 1);
});

test('e-mail: layout escapa o texto e mostra o botão', () => {
  const email = require('../src/email');
  const h = email.html({ titulo: 'Oi <b>', paragrafos: ['ok'], botao: { href: 'https://x.test/a?b=1&c=2', texto: 'Abrir' } });
  assert.match(h, /Oi &lt;b&gt;/);
  assert.match(h, /href="https:\/\/x\.test\/a\?b=1&amp;c=2"/);
  assert.equal(email.esc(`"'<>&`), '&quot;&#39;&lt;&gt;&amp;');
});

test('palavras especiais: só entre espaço/vírgula/ponto, e links não contam', () => {
  const perf = { palavras: ['gêneros alimentícios'], excluir: [], ufs: [], especiais: ['php'] };
  const info = 'OBS 2.: Para maiores informações acessar a consulta pública do SEI pelo link https://sei.ifce.edu.br/sei/controlador.php?\nacao=procedimento_trabalhar&id_procedimento=10597435 e informar o número do Processo';
  const r = calcularNota({ objeto: 'Aquisição de gêneros alimentícios', informacao_complementar: info }, perf);
  assert.deepEqual(r.especiais, []);
  // Mesmo sem "https://" (domínio solto) e com "." antes e "?" depois, não casa.
  assert.deepEqual(calcularNota({ objeto: 'Aquisição de gêneros alimentícios', informacao_complementar: 'ver sei.ifce.edu.br/controlador.php?acao=1' }, perf).especiais, []);
  assert.deepEqual(calcularNota({ objeto: 'Sistema em (php) e x.php?y', informacao_complementar: '' }, perf).especiais, []);
  for (const t of ['Desenvolvimento em PHP.', 'Linguagens Java,PHP, Python', 'PHP e MySQL', 'Sistemas em php\nsuporte', 'Linguagem PHP']) {
    assert.deepEqual(calcularNota({ objeto: `Aquisição de gêneros alimentícios. ${t}` }, perf).especiais, ['php'], t);
  }
  // Links também não contam para produtos/serviços e exclusões.
  assert.equal(calcularNota({ objeto: 'Ver https://loja.br/notebook para detalhes' }, P).nota, 1);
  assert.notEqual(calcularNota({ objeto: 'Aquisição de notebook, ver www.pavimentacao.gov.br' }, P).nota, 1);
});

const planos = require('../src/planos');
test('planos: só o Grátis está disponível; pagos com preço mensal', () => {
  assert.deepStrictEqual(planos.PLANOS.filter((p) => p.disponivel).map((p) => p.id), ['gratis']);
  assert.deepStrictEqual(planos.PLANOS.filter((p) => !p.disponivel).map((p) => [p.nome, p.precoMensal]), [['Essencial', 49], ['Profissional', 99], ['Empresarial', 199]]);
  assert.strictEqual(planos.plano('inexistente').id, 'gratis');
});
test('planos: Grátis sem WhatsApp, pacotes de horas de R$ 400/h a R$ 200/h', () => {
  assert.strictEqual(planos.temAlertaWhatsapp('gratis'), false);
  assert.strictEqual(planos.temAlertaWhatsapp('essencial'), true);
  const p = planos.PACOTES_HORAS;
  assert.deepStrictEqual([p[0].horas, p[0].precoHora, p.at(-1).horas, p.at(-1).precoHora], [3, 400, 50, 200]);
  assert.strictEqual(p.at(-1).total, 10000);
});

test('busca: acompanhados vêm primeiro, mantendo a ordenação escolhida', () => {
  const { ordemComAcompanhados, ORDENS, ACOMPANHADO_SQL } = require('../src/busca');
  for (const k of Object.keys(ORDENS)) assert.strictEqual(ordemComAcompanhados(k), `acompanhado DESC, ${ORDENS[k]}`);
  assert.strictEqual(ordemComAcompanhados('xx'), `acompanhado DESC, ${ORDENS.recentes}`);
  assert.match(ACOMPANHADO_SQL, /descartada/);
});

test('compatíveis e alertas respeitam as modalidades do perfil do licitante', () => {
  const { modalidadesDoPerfilSql } = require('../src/busca');
  const sql = modalidadesDoPerfilSql('$3');
  assert.match(sql, /cm\.id = \$3/);
  assert.match(sql, /THEN '8E' ELSE l\.modalidade_id::text END\) = ANY\(\(SELECT cm\.licitante_modalidades FROM companies cm WHERE cm\.id = \$3\)::text\[\]\)/);
  assert.match(sql, /coalesce\(cardinality\(\(SELECT cm\.licitante_modalidades .*\), 0\) = 0/); // perfil vazio = todas
  assert.match(sql, /l\.modalidade_id IS NULL OR/); // sem modalidade identificada continua
});

test('assinatura do perfil muda quando a lista de palavras genéricas ou o perfil mudam (força recálculo)', () => {
  const { assinatura } = require('../src/aderencia');
  const base = { palavras: ['suporte técnico', 'tecnologia da informação'], excluir: [], ufs: ['SP'], genericas: new Set(), rejeitados: [], especiais: [], combinacoes: [], licitante: { classificacoes: [], esferas: [], administracoes: [] } };
  const a = assinatura(base);
  assert.strictEqual(a, assinatura({ ...base, palavras: ['tecnologia da informação', 'suporte técnico'] }));
  assert.notStrictEqual(a, assinatura({ ...base, genericas: new Set(['tecnologia']) }));
  assert.notStrictEqual(a, assinatura({ ...base, ufs: ['SP', 'RJ'] }));
  assert.notStrictEqual(a, assinatura({ ...base, licitante: { classificacoes: ['Autarquia'], esferas: [], administracoes: [] } }));
});

test('Compras.gov.br: modalidade gravada com o código do PNCP (Dispensa não vira Pregão Eletrônico)', () => {
  const { modalidadePorNome, MODALIDADES } = require('../src/sources/modalidades');
  for (const [id, nome] of Object.entries(MODALIDADES)) assert.equal(modalidadePorNome(nome), Number(id));
  assert.equal(modalidadePorNome('Dispensa'), 8);
  assert.equal(modalidadePorNome('PREGÃO ELETRÔNICO'), 6);
  assert.equal(modalidadePorNome('Tomada de Preços'), null);
  const { normalize } = require('../src/sources/comprasgov');
  assert.equal(normalize({ idCompra: 1, codigoModalidade: 6, modalidadeNome: 'Dispensa' }).modalidade_id, 8);
  assert.equal(normalize({ idCompra: 2, codigoModalidade: 6, modalidadeIdPncp: 8, modalidadeNome: 'Dispensa' }).modalidade_id, 8);
  assert.equal(normalize({ idCompra: 3, codigoModalidade: 5, modalidadeNome: 'Pregão - Eletrônico' }).modalidade_id, 6);
  assert.equal(normalize({ idCompra: 4, codigoModalidade: 6 }).modalidade_id, null);
});

test('etapaAtual: em andamento tem prioridade, depois a próxima pendente', () => {
  const { etapaAtual } = require('../src/processo');
  assert.deepStrictEqual(etapaAtual({ etapa_andamento: 2, etapa_pendente: 0, total_etapas: 7 }).numero, 3);
  assert.strictEqual(etapaAtual({ etapa_andamento: 2, etapa_pendente: 0, total_etapas: 7 }).status, 'andamento');
  const p = etapaAtual({ etapa_andamento: null, etapa_pendente: 0, total_etapas: 7 });
  assert.strictEqual(p.nome, 'Análise Inicial'); assert.strictEqual(p.status, 'pendente');
  assert.strictEqual(etapaAtual({ etapa_andamento: null, etapa_pendente: null, total_etapas: null }).numero, 1);
  assert.strictEqual(etapaAtual({ etapa_andamento: null, etapa_pendente: null, total_etapas: 7 }), null);
});

test('expressão inteira do perfil vale 3 mesmo com palavras que viraram genéricas na base', () => {
  const { raiz } = require('../src/aderencia');
  const ibge = { objeto: 'Contratação de Serviços de Apoio Técnico Especializado à Governança e Gestão de Tecnologia da Informação para o IBGE', uf: 'RJ' };
  const base = { excluir: [], ufs: [], cnaes: [], especiais: [] };
  const daBase = () => new Set(['tecnologia', 'informacao'].map(raiz));
  assert.equal(calcularNota(ibge, { ...base, palavras: ['tecnologia da informação'], genericas: daBase() }).nota, 3);
  // "TI" vira "tecnologia da informação" (dez/2026): a expressão inteira está no objeto, então vale 5 (antes era só "governança", 4).
  assert.equal(calcularNota(ibge, { ...base, palavras: ['governança de TI'], genericas: daBase() }).nota, 5);
  // Lista fixa de genéricas continua fraca; termo apontado pelo usuário como insuficiente também.
  assert.equal(calcularNota({ objeto: 'Gestão de projetos de obras' }, { ...base, palavras: ['gestão de projetos'] }).nota, 2);
  const fracos = new Set([raiz('tecnologia')]);
  assert.equal(calcularNota(ibge, { ...base, palavras: ['tecnologia da informação'], genericas: new Set([...daBase(), ...fracos]), fracosUsuario: fracos }).nota, 2);
});

test('busca: edital descartado/ganho/perdido no Acompanhamento não volta para "A avaliar"', () => {
  const { JA_DECIDIDO_SQL } = require('../src/busca');
  assert.strictEqual(JA_DECIDIDO_SQL, '(f.licitacao_id IS NOT NULL)');
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/licitacoes.js'), 'utf8');
  assert.match(src, /NOT l\.decidido/);
  assert.match(src, /FILTER \(WHERE NOT \$\{JA_DECIDIDO_SQL\}\)::int AS avaliar/);
});
