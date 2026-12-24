'use strict';
// Parecer em PDF: conteúdo completo, textos longos e sinais que a fonte não tem.
const test = require('node:test');
const assert = require('node:assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const PDF = require('../src/parecer-pdf');

async function ler(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
  const paginas = [];
  for (let i = 1; i <= doc.numPages; i++) paginas.push((await (await doc.getPage(i)).getTextContent()).items.map((x) => x.str).join(' ').replace(/\s+/g, ' '));
  return paginas;
}

const l = { objeto: 'Aquisição de notebooks', orgao_nome: 'Tribunal de Justiça', numero: '90012/2026', uf: 'SP', municipio: 'São Paulo', data_encerramento: '2027-01-10T12:00:00Z', valor_estimado: 1250000 };
const conteudo = {
  veredito: 'talvez', motivo_veredito: 'Exige índice ≥ 1,0 ✅', resumo: 'Resumo do edital.',
  termo_referencia: { situacao: 'nao_encontrado', observacao: 'Sem anexo.' },
  itens_tecnicos: [{ item: 'Notebook', quantidade: '200', especificacao: '16 GB', onde: 'TR, item 3' }],
  condicoes: [{ item: 'Julgamento', valor: 'Menor preço' }], prazos: [{ evento: 'Sessão', quando: '10/01/2027' }],
  exigencias: [{ tipo: 'fiscal', descricao: 'CND federal', onde: 'Edital, 9.2' }],
  riscos: [{ descricao: 'Prazo curto', gravidade: 'media' }], pontos_atencao: ['Amostra em 5 dias'], perguntas: ['Aceita equivalente?'], base: 'Edital',
};
const p = { status: 'pronto', conteudo, arquivos: ['Edital.pdf'], ignorados: ['anexo.rar'], atualizado_em: '2026-12-24T12:00:00Z', origem: 'alana', revisao: 'aprovado' };

test('o PDF traz todas as seções do parecer', async () => {
  const t = (await ler(await PDF.montar(l, p))).join(' ');
  for (const s of ['Aquisição de notebooks', '90012/2026', 'Talvez', '≥ 1,0', 'aprovado', 'Termo de Referência não encontrado', 'Notebook', '16 GB', 'Menor preço', 'Sessão', 'CND federal', 'Risco médio', 'Amostra em 5 dias', 'Aceita equivalente?', 'Edital.pdf', 'anexo.rar', 'Página 1 de']) assert.ok(t.includes(s), s);
});

test('textos longos passam de página sem página vazia, e parecer antigo sem listas não quebra', async () => {
  const longo = 'especificação muito comprida '.repeat(600);
  const paginas = await ler(await PDF.montar(l, { ...p, conteudo: { ...conteudo, condicoes: [{ item: 'Longa', valor: longo }], exigencias: Array.from({ length: 80 }, (_, i) => ({ tipo: 'tecnica', descricao: `Exigência ${i} ${'x '.repeat(90)}`, onde: 'TR' })) } }));
  assert.ok(paginas.length > 5);
  for (const [i, t] of paginas.entries()) { assert.ok(t.length > 200, `página ${i + 1} vazia`); assert.ok(t.includes(`Página ${i + 1} de ${paginas.length}`)); }
  assert.ok(paginas.join(' ').includes('Exigência 79'));
  assert.ok((await PDF.montar(l, { conteudo: { veredito: 'vale', motivo_veredito: 'ok', resumo: 'ok' }, atualizado_em: new Date() })).length > 1000);
});

test('nome do arquivo não leva caracteres proibidos', () => {
  assert.strictEqual(PDF.nomeArquivo(l), 'Parecer - Tribunal de Justiça - 90012 2026.pdf');
});
