'use strict';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://x@localhost/x';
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
  assert.match(sql, /v\.data < n\.data AND v\.fontes && n\.fontes/);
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

test('republicados: depois da primeira rodada só olha o que mudou desde a anterior', async () => {
  const db = require('../src/db');
  const original = db.query;
  const chamadas = [];
  db.query = async (s, v) => { chamadas.push([s, v]); return { rowCount: 0, rows: [] }; };
  const desde = new Date();
  try {
    await SE.marcarRepublicados({ desde });
    await SE.marcarRepublicados({ tudo: true, desde: null });
  } finally { db.query = original; }
  assert.match(chamadas[0][0], /r\.updated_at >= \$1::timestamptz - interval '1 hour'/);
  assert.deepEqual(chamadas[0][1], [desde]);
  assert.doesNotMatch(chamadas[1][0], /updated_at >=/);
  assert.deepEqual(chamadas[1][1], []);
});

// Só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
test('banco: marca o par certo de republicados', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const objeto = 'Contratação de empresa para manutenção predial preventiva e corretiva';
  const orgao = '99887766000155';
  const add = async (chave, o) => (await db.query(
    `INSERT INTO licitacoes (chave, fontes, orgao_cnpj, objeto, numero, processo, data_publicacao, situacao, modalidade_id, oculta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [`rep-${chave}`, o.fontes || ['pncp'], orgao, o.objeto || objeto, o.numero || null, o.processo || null, o.data, o.situacao || null, o.mod || 6, !!o.oculta])).rows[0].id;
  try {
    // Três no mesmo processo (só os dígitos): os dois antigos apontam para o mais novo.
    const a1 = await add('a1', { processo: '1075874-8', data: '2026-01-01' });
    const a2 = await add('a2', { processo: '1075874.8', data: '2026-01-05' });
    const a3 = await add('a3', { processo: '10758748', data: '2026-01-09' });
    // Mesmo número com sufixo; o mais novo revogado não substitui.
    const b1 = await add('b1', { numero: '79/2026', data: '2026-01-01' });
    const b2 = await add('b2', { numero: '79R/2026', data: '2026-01-05' });
    await add('b3', { numero: '79-2/2026', data: '2026-01-09', situacao: 'Revogada' });
    // Fontes diferentes, grupo com mais de 3 e credenciamento: não marca.
    await add('c1', { processo: '555501', data: '2026-01-01' });
    await add('c2', { processo: '555501', data: '2026-01-05', fontes: ['bbmnet'] });
    for (let i = 1; i <= 4; i++) await add(`d${i}`, { processo: '666601', data: `2026-01-0${i}` });
    for (let i = 1; i <= 2; i++) await add(`e${i}`, { processo: '777701', data: `2026-01-0${i}`, mod: 12 });
    await SE.marcarRepublicados({ desde: new Date() });
    const { rows } = await db.query('SELECT id, republicada_por AS por FROM licitacoes WHERE orgao_cnpj = $1 AND republicada_por IS NOT NULL ORDER BY id', [orgao]);
    assert.deepEqual(rows.map((r) => [r.id, r.por]), [[a1, a3], [a2, a3], [b1, b2]]);
  } finally {
    await db.query('DELETE FROM licitacoes WHERE orgao_cnpj = $1', [orgao]);
    await db.pool.end();
  }
});
