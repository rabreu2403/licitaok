'use strict';
// Expressões e combinações do perfil só valem com as palavras perto umas das outras (VERSAO_REGRA 7).
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');
const { calcularNota, juntas, janelaMinima, sequencia } = require('../src/aderencia');

const base = { palavras: [], excluir: [], ufs: [], cnaes: [], especiais: [], combinacoes: [] };

test('expressão junta vale 5; espalhada pelo objeto vale 3', () => {
  const P = { ...base, palavras: ['manutenção de software'] };
  assert.equal(calcularNota({ objeto: 'Serviços de manutenção de software sob demanda' }, P).nota, 5);
  // Até 3 palavras no meio, na ordem: continua sendo a expressão.
  assert.equal(calcularNota({ objeto: 'Serviços de manutenção corretiva e evolutiva de software' }, P).nota, 5);
  // Caso real (dez/2026): licenciamento de software com "manutenção" longe.
  const r = calcularNota({ objeto: 'Contratação de empresa para licenciamento de software de gestão escolar, incluindo implantação, migração de dados, treinamento e manutenção' }, P);
  assert.equal(r.nota, 3);
  assert.match(r.motivo, /parte de "manutenção de software"/);
});

test('juntas: ordem e distância', () => {
  assert.ok(juntas(sequencia('desenvolvimento, manutenção e sustentação de software'), ['desenvolvimento', 'software']));
  assert.ok(!juntas(sequencia('software livre para a área de desenvolvimento'), ['desenvolvimento', 'software']));
  assert.ok(!juntas(sequencia('manutenção de ar condicionado, limpeza, vigilância, portaria e software'), ['manutenção', 'software']));
});

test('combinação só vale com as partes perto; longe, não conta', () => {
  const P = { ...base, palavras: ['notebook'], combinacoes: ['desenvolvimento & software'] };
  assert.equal(calcularNota({ objeto: 'Contratação de desenvolvimento de software sob demanda' }, P).nota, 5);
  const longe = calcularNota({
    objeto: 'Subscrições do Software Sistema Operacional SUSE Linux Enterprise Server',
    informacao_complementar: 'Atende ao plano anual de contratações, às metas de modernização administrativa, ao planejamento estratégico do órgão e ao programa de desenvolvimento institucional',
  }, P);
  assert.notEqual(longe.nota, 5);
  // A combinação pode atravessar do objeto para as informações complementares, se estiver perto.
  const S = { ...base, palavras: ['switch'], combinacoes: ['switch & gerenciável & PoE'] };
  assert.equal(calcularNota({ objeto: 'Aquisição de switches gerenciáveis de 24 portas', informacao_complementar: 'Alimentação PoE+' }, S).nota, 5);
});

test('combinação longe não passa por cima da palavra excluída', () => {
  const P = { ...base, combinacoes: ['desenvolvimento & software'], excluir: ['subscrição'] };
  const r = calcularNota({
    objeto: 'Subscrições do Software SUSE Linux',
    informacao_complementar: 'Atende ao plano anual de contratações, às metas de modernização administrativa, ao planejamento estratégico do órgão e ao programa de desenvolvimento institucional',
  }, P);
  assert.equal(r.nota, 1);
  assert.match(r.motivo, /exclusão "subscrição"/);
});

test('janelaMinima', () => {
  assert.equal(janelaMinima(['a', 'x', 'b', 'a', 'c'], ['a', 'b', 'c']), 3);
  assert.equal(janelaMinima(['a', 'x'], ['a', 'b']), Infinity);
});

test('"TI" vale "tecnologia da informação": governança de TI não casa curso de governança', () => {
  const P = { ...base, palavras: ['governança de TI'] };
  assert.equal(calcularNota({ objeto: 'Curso de Aperfeiçoamento da Governança dos Investimentos' }, P).nota, 1);
  assert.equal(calcularNota({ objeto: 'Serviços de governança de Tecnologia da Informação' }, P).nota, 5);
  assert.equal(calcularNota({ objeto: 'Apoio à governança de TIC' }, P).nota, 5);
});
