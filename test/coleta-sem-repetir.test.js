'use strict';
// Coleta que não relê o que já leu: edições de diário (edicoes-lidas.js) e PNCP (coleta curta em pncp.js).
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
process.env.PDF_SEM_THREAD = '1';

test('cgroup: lê a espera por processador no v2 e no v1; sem arquivo, não informa', () => {
  const { contidoMs } = require('../src/cgroup');
  assert.equal(contidoMs((f) => { if (f === '/sys/fs/cgroup/cpu.stat') return 'usage_usec 9\nnr_throttled 2\nthrottled_usec 4500\n'; throw new Error('x'); }), 4.5);
  assert.equal(contidoMs((f) => { if (f === '/sys/fs/cgroup/cpu/cpu.stat') return 'nr_periods 1\nthrottled_time 7000000\n'; throw new Error('x'); }), 7);
  assert.equal(contidoMs(() => { throw new Error('x'); }), null);
});

test('banco: diário não relê edição igual e PNCP faz a coleta curta entre as completas', { skip: !BANCO && 'sem TEST_DATABASE_URL' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const doe = require('../src/sources/doe');
  const { criarDiarioPdf, dataIso } = require('../src/sources/diario-pdf');
  const pncp = require('../src/sources/pncp');
  try {
    // ---- diário
    const hoje = dataIso(new Date());
    let conteudo = 'v1'; let baixados = 0; let falhar = false;
    doe.ESTADOS['T-TESTE'] = criarDiarioPdf({
      uf: 'AL', nome: 'Teste', site: 'x',
      edicoes: async (dia) => (dataIso(dia) === hoje ? [{ url: 'http://teste/1', rotulo: 'nº 1', baixar: async () => { baixados++; if (falhar) throw new Error('HTTP 500'); return Buffer.from(conteudo); } }] : []),
    });
    const fonte = { slug: 'doe-teste', tipo: 'doe', ativo: true, config: { diario: 'T-TESTE' } };
    const memoria = require('../src/sources/edicoes-lidas');
    const coletar = async (opts = {}) => { const info = {}; const itens = []; const logs = []; for await (const l of doe.fetchAll({ fonte, daysBack: 1, info, log: (m) => logs.push(m), ...opts })) itens.push(...l); return { info, itens, logs }; };
    const m = memoria.criar(fonte, {});
    const ed = { url: 'http://teste/1', rotulo: 'nº 1' };
    assert.equal(await m.recente(hoje, ed, hoje), false);
    await m.registrar(hoje, ed, memoria.digital(Buffer.from('v1')), 4);
    // lida há pouco: nem baixa, e os avisos dela continuam contando
    const a = await coletar();
    assert.equal(baixados, 0); assert.equal(a.info.repetidos, 4); assert.ok(a.logs.some((l) => /já lida/.test(l)));
    // passou do prazo: baixa, vê que é igual e não lê o PDF
    await db.query("UPDATE diario_edicoes SET conferida_em = now() - interval '13 hours' WHERE fonte = 'doe-teste'");
    const b = await coletar();
    assert.equal(baixados, 1); assert.equal(b.info.repetidos, 4);
    // arquivo mudou: tenta ler de novo (aqui não é um PDF, então falha e continua sem contar como lida)
    await db.query("UPDATE diario_edicoes SET conferida_em = now() - interval '13 hours' WHERE fonte = 'doe-teste'");
    conteudo = 'v2';
    await assert.rejects(coletar(), /nenhuma edição pôde ser lida/);
    // PDF de verdade: lê, entrega os avisos e só então guarda como lido
    conteudo = require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'diario.pdf'));
    const c = await coletar();
    assert.ok(c.itens.length > 0, c.logs.join()); assert.equal(c.info.repetidos, undefined);
    const d = await coletar();
    assert.equal(d.itens.length, 0); assert.equal(d.info.repetidos, c.itens.length);
    // coleta interrompida antes de gravar os avisos: não conta como lida
    await db.query("DELETE FROM diario_edicoes WHERE fonte = 'doe-teste'");
    for await (const l of doe.fetchAll({ fonte, daysBack: 1, log: () => {} })) { assert.ok(l.length); break; }
    assert.equal((await db.query("SELECT 1 FROM diario_edicoes WHERE fonte = 'doe-teste'")).rowCount, 0);
    // "Testar" ignora a memória
    falhar = true; const antes = baixados;
    await assert.rejects(coletar({ testar: true }), /HTTP 500/);
    assert.equal(baixados, antes + 1);

    // ---- PNCP
    const fp = { slug: 'pncp-teste', tipo: 'pncp', config: { caminho: 'busca' } };
    const run = (h, o = {}) => db.query("INSERT INTO sync_runs (fonte, status, started_at, finished_at, recebidos, caminho, mensagem) VALUES ($1, 'ok', now() - make_interval(hours => $2), now(), $3, $4, $5)", [fp.slug, h, o.recebidos ?? 100, o.caminho || 'Busca do portal', o.mensagem || null]);
    const br = (h) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(Date.now() - h * 3600e3)).replace(' ', 'T');
    const it = (id, h) => ({ numero_controle_pncp: id, ano: '2026', numero_sequencial: '1', modalidade_licitacao_id: '6', data_publicacao_pncp: br(h), data_atualizacao_pncp: br(h) });
    const buscar = async () => {
      const status = new Set(); const itens = []; const info = {};
      for await (const l of pncp.fetchAll({ fonte: fp, log: () => {}, info, getPagina: async (url) => {
        const p = new URL(url).searchParams; status.add(p.get('status'));
        return p.get('ufs') === 'SP' && p.get('status') === 'todos' ? { total: 3, items: [it('a', 1), it('b', 6), it('c', 12)] } : { items: [], total: 0 };
      } })) itens.push(...l.map((x) => x.chave));
      return { status: [...status].sort(), itens, info };
    };
    assert.deepEqual((await buscar()).status, ['recebendo_proposta', 'todos'], 'sem histórico: completa');
    await run(1);
    const curta = await buscar();
    assert.deepEqual(curta.status, ['todos']); assert.deepEqual(curta.itens, ['a', 'b'], '1 h + 6 h de folga'); assert.equal(curta.info.caminho, pncp.CURTA);
    // só curtas nas últimas 8 h: volta a fazer a completa
    await db.query("UPDATE sync_runs SET started_at = now() - interval '9 hours' WHERE fonte = $1", [fp.slug]);
    await run(1, { caminho: pncp.CURTA });
    assert.deepEqual((await buscar()).status, ['recebendo_proposta', 'todos']);
    // completa com falhas há 1 h não repete já; há 3 h, repete
    await run(1, { mensagem: 'página 2 falhou' });
    assert.deepEqual((await buscar()).status, ['todos']);
    await db.query("UPDATE sync_runs SET started_at = now() - interval '3 hours' WHERE fonte = $1 AND mensagem IS NOT NULL", [fp.slug]);
    assert.deepEqual((await buscar()).status, ['recebendo_proposta', 'todos']);
  } finally {
    delete doe.ESTADOS['T-TESTE'];
    await db.pool.end();
  }
});
