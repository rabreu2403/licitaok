'use strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x@localhost/x';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const pncp = require('../src/sources/pncp');
const SE = require('../src/situacao-edital');
const { ymd, addDays } = require('../src/sources/http');

const item = (n, pub, situacao = 'Divulgada no PNCP') => ({
  numeroControlePNCP: `x-${n}`, orgaoEntidade: { cnpj: '1' }, anoCompra: 2026, sequencialCompra: n,
  dataPublicacaoPncp: pub, situacaoCompraNome: situacao,
});

test('PNCP: lê as contratações atualizadas; as publicadas antes da janela só atualizam (so_atualizar)', async () => {
  const urls = [];
  const antiga = `${ymd(addDays(new Date(), -40), '-')}T10:00:00`;
  const nova = `${ymd(new Date(), '-')}T10:00:00`;
  const itens = [];
  for await (const b of pncp.fetchAll({
    daysBack: 3, maxPages: 5, log: () => {},
    getPagina: async (url) => {
      urls.push(url);
      if (url.includes('/atualizacao') && url.includes('codigoModalidadeContratacao=6&')) {
        return { data: [item(1, antiga, 'Revogada'), item(2, nova)], totalPaginas: 1, totalRegistros: 2 };
      }
      return { data: [] };
    },
  })) itens.push(...b);
  assert.ok(urls.some((u) => u.includes('/contratacoes/atualizacao?')), 'consulta /contratacoes/atualizacao');
  const velho = itens.find((i) => i.chave === 'x-1');
  assert.equal(velho.situacao, 'Revogada');
  assert.equal(velho.so_atualizar, true, 'edital antigo não entra como novo: só corrige o que já está na base');
  assert.ok(!itens.find((i) => i.chave === 'x-2').so_atualizar, 'publicado na janela entra normalmente');
});

test('PNCP: o "Testar" da fonte não lê as atualizadas', async () => {
  const urls = [];
  for await (const b of pncp.fetchAll({ maxPages: 2, testar: true, log: () => {}, getPagina: async (u) => { urls.push(u); return { data: [] }; } })) void b;
  assert.ok(!urls.some((u) => u.includes('/atualizacao')));
});

test('PNCP pela busca do portal: atualizados antigos vêm como so_atualizar', async () => {
  const hoje = ymd(new Date(), '-');
  const antiga = ymd(addDays(new Date(), -40), '-');
  const itens = [];
  for await (const b of pncp.fetchAll({
    fonte: { slug: 'pncp', config: { caminho: 'busca' } }, daysBack: 3, maxPages: 5, log: () => {},
    getPagina: async (url) => {
      if (!url.includes('status=todos') || !url.includes('ufs=SP')) return { items: [], total: 0 };
      return {
        total: 1,
        items: [{ numero_controle_pncp: 'b-1', orgao_cnpj: '1', ano: 2026, numero_sequencial: 9, modalidade_licitacao_id: 6,
          situacao_nome: 'Anulada', data_publicacao_pncp: `${antiga}T10:00:00`, data_atualizacao_pncp: `${hoje}T09:00:00` }],
      };
    },
  })) itens.push(...b);
  const b1 = itens.find((i) => i.chave === 'b-1');
  assert.ok(b1, 'o atualizado antigo não é mais descartado');
  assert.equal(b1.situacao, 'Anulada');
  assert.equal(b1.so_atualizar, true);
});

test('selo da situação: revogado/anulado/cancelado vermelho, suspenso amarelo, republicado com o edital novo', () => {
  assert.equal(SE.selo({ situacao: 'Divulgada no PNCP' }), null);
  assert.equal(SE.selo({ situacao: 'Recebendo Propostas' }), null);
  assert.deepEqual([SE.selo({ situacao: 'Revogada' }).txt, SE.selo({ situacao: 'Revogada' }).cls], ['Revogada', 'danger']);
  assert.equal(SE.selo({ situacao: 'Anulado' }).cls, 'danger');
  assert.equal(SE.selo({ situacao: 'Cancelada' }).cls, 'danger');
  assert.equal(SE.selo({ situacao: 'Suspenso - Antes da Abertura' }).cls, 'warn');
  const r = SE.selo({ situacao: 'Divulgada no PNCP', republicada_por: 99 });
  assert.equal(r.txt, 'Republicado');
  assert.equal(r.id, 99);
});

test('"Só propostas abertas" tira revogados, anulados, cancelados e republicados', () => {
  const sql = SE.abertaSql('l');
  assert.match(sql, /l\.data_encerramento IS NULL OR l\.data_encerramento >= now\(\)/);
  assert.match(sql, /revogad\|anulad\|cancelad/);
  assert.match(sql, /l\.republicada_por IS NOT NULL/);
  const busca = require('../src/busca');
  const { where } = busca.montarWhere({ abertas: '1' });
  assert.match(where, /republicada_por/);
});

test('coluna republicada_por no schema, gravação só-atualizar na coleta e marcação na pós-coleta', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../src/schema.sql'), 'utf8');
  assert.match(schema, /ADD COLUMN IF NOT EXISTS republicada_por BIGINT/);
  const sync = fs.readFileSync(path.join(__dirname, '../src/sync.js'), 'utf8');
  assert.match(sync, /if \(it\.so_atualizar\)/);
  assert.match(sync, /marcarRepublicados\(/);
});

test('republicados: mesmo órgão, processo (só dígitos) e objeto; o mais novo substitui', async () => {
  const db = require('../src/db');
  const original = db.query;
  let sql = '';
  db.query = async (s) => { sql = s; return { rowCount: 1, rows: [] }; };
  try {
    assert.equal(await SE.marcarRepublicados(), 1);
  } finally { db.query = original; }
  assert.match(sql, /HAVING count\(\*\) BETWEEN 2 AND 3/, 'grupo de no máximo 3 (credenciamentos soltam dezenas)');
  assert.match(sql, /NOT IN \(9, 12\)/, 'sem inexigibilidade e credenciamento');
  assert.match(sql, /v\.data_publicacao < n\.data_publicacao AND v\.fontes && n\.fontes/);
  assert.match(sql, /r\.updated_at >= now\(\) - interval '2 days'/, 'sem "tudo", só os órgãos com edital recente');
});

test('conferência dos acompanhados e nota 3+: lê o edital no PNCP, corrige a situação e para no 429', async () => {
  const db = require('../src/db');
  const original = db.query;
  const updates = [];
  db.query = async (s, v) => {
    if (/^\s*SELECT l\.id, l\.link/.test(s)) {
      assert.match(s, /f\.status <> 'descartada'/);
      assert.match(s, /a\.nota >= 3/);
      return { rows: [
        { id: 1, link: 'https://www.pncp.gov.br/app/editais/02385669000174/2026/1619', situacao: 'Divulgada no PNCP' },
        { id: 2, link: 'https://www.pncp.gov.br/app/editais/1/2026/2', situacao: 'Divulgada no PNCP' },
        { id: 3, link: 'https://www.pncp.gov.br/app/editais/1/2026/3', situacao: 'Divulgada no PNCP' },
      ] };
    }
    updates.push(v);
    return { rows: [], rowCount: 1 };
  };
  const urls = [];
  try {
    const r = await SE.conferirRelevantes({
      pausa: 0,
      getJson: async (u) => {
        urls.push(u);
        if (u.endsWith('/2')) throw new Error('HTTP 429');
        return { situacaoCompraNome: 'Revogada' };
      },
    });
    assert.deepEqual(r, { conferidos: 3, mudou: 1 });
  } finally { db.query = original; }
  assert.equal(urls[0], 'https://pncp.gov.br/api/consulta/v1/orgaos/02385669000174/compras/2026/1619');
  assert.equal(urls.length, 2, 'parou no 429');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].slice(0, 2), [1, 'Revogada']);
});
