'use strict';
// Filtro por significado (src/semantica.js). A Voyage é trocada por um vetor falso: palavras iguais = vetores parecidos.
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ejs = require('ejs');
const crypto = require('crypto');
const sem = require('../src/semantica');

function vetorFalso(texto) {
  const v = new Array(sem.DIM).fill(0);
  for (const w of String(texto).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/)) {
    if (w.length < 4) continue;
    const h = crypto.createHash('md5').update(w).digest();
    for (let k = 0; k < 3; k++) v[h.readUInt16BE(k * 2) % sem.DIM] += 1;
  }
  v[0] += 0.3; // nenhum vetor zerado
  return v;
}
function fetchFalso(contador = { n: 0 }) {
  return async (url, opts) => {
    contador.n++;
    const corpo = JSON.parse(opts.body);
    assert.strictEqual(corpo.model, 'voyage-4-lite');
    assert.strictEqual(corpo.output_dimension, 512);
    return { ok: true, status: 200, json: async () => ({ data: corpo.input.map((t, i) => ({ index: i, embedding: vetorFalso(t) })) }) };
  };
}

test('semantica: vetor em bytes volta igual e é normalizado', () => {
  const v = sem.normalizar([3, 4, ...new Array(510).fill(0)]);
  assert.ok(Math.abs(sem.produto(v, v) - 1) < 1e-6);
  const w = sem.deBytes(sem.paraBytes(v));
  assert.deepStrictEqual(Array.from(w), Array.from(v));
});

test('semantica: tenta de novo quando a Voyage pede para esperar (429) e para na chave recusada', async () => {
  process.env.VOYAGE_API_KEY = 'teste';
  let n = 0;
  const f = async (url, opts) => {
    n++;
    if (n === 1) return { ok: false, status: 429, headers: { get: () => null }, text: async () => 'rate limit' };
    return fetchFalso()(url, opts);
  };
  const vs = await sem.vetorizar(['software sob demanda'], { fetch: f, esperaBase: 1 });
  assert.strictEqual(n, 2);
  assert.strictEqual(vs[0].length, 512);
  const recusa = async () => ({ ok: false, status: 401, headers: { get: () => null }, text: async () => 'invalid key' });
  await assert.rejects(sem.vetorizar(['x'], { fetch: recusa, esperaBase: 1 }), /VOYAGE_API_KEY recusada/);
});

test('semantica: limiar padrão com poucas marcações; calibrado separa acompanhados de sem relevância', () => {
  const v = (t) => sem.normalizar(vetorFalso(t));
  const poucas = { pos: [{ ref: 'e1', tipo: 'acompanhado', v: v('software') }], neg: [] };
  assert.deepStrictEqual([sem.calibrar(poucas).calibrado, sem.calibrar(poucas).limiar], [false, sem.LIMIAR_PADRAO]);
  const pos = ['desenvolvimento de software sob demanda', 'fábrica de software desenvolvimento sistemas', 'manutenção evolutiva de software sistemas',
    'desenvolvimento e sustentação de sistemas software', 'software sob demanda sustentação sistemas', 'governança de tecnologia software sistemas']
    .map((t, i) => ({ ref: `e${i}`, tipo: 'acompanhado', rotulo: t, v: v(t) }));
  const neg = ['locação de equipamentos impressoras', 'locação de impressoras multifuncionais', 'aquisição de equipamentos impressoras',
    'locação de veículos equipamentos', 'impressoras locação outsourcing impressão', 'aquisição de licenças microsoft subscrição']
    .map((t, i) => ({ ref: `e${100 + i}`, tipo: 'irrelevante', rotulo: t, v: v(t) }));
  const cal = sem.calibrar({ pos, neg });
  assert.ok(cal.calibrado);
  assert.ok(cal.achados >= 4, JSON.stringify(cal));
  assert.strictEqual(cal.barrados, 6, JSON.stringify(cal));
});

test('semantica: tela Fiquei na dúvida mostra o parecido', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/verificar.ejs'), {
    user: { id: 1, role: 'admin', name: 'A', company_name: 'X' }, csrf: 't', flash: [], path: '/a-verificar', ...require('../src/format'),
    abertas: true, STATUS: {}, contagem: { avaliar: 12, analise: 3, duvida: 1 },
    itens: [{ id: 5, objeto: 'Fábrica de software', palavras: [], catalogo: [], cnpjs: ['KRON'], parecido: 'o edital acompanhado "Software sob demanda"', semelhanca: 0.83 }],
  });
  assert.match(html, /≈ 83% parecido com o edital acompanhado/);
  // Aba do meio, entre "A avaliar" e "Acompanhando" (ex-"A verificar").
  assert.match(html, /A avaliar <b class="qtd"[^>]*>12<\/b>[\s\S]*Fiquei na dúvida <b class="qtd"[^>]*>1<\/b>[\s\S]*Acompanhando <b class="qtd">3<\/b>/);
  assert.doesNotMatch(html, /A verificar/);
});

test('banco: vetores, âncoras e "A verificar" por significado sem mexer na nota do Perfil', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  process.env.VOYAGE_API_KEY = 'teste';
  const chamadas = { n: 0 };
  const falso = fetchFalso(chamadas);
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Sem Teste') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Ana', $2, 'x', 'admin') RETURNING *", [c.id, `sem${Date.now()}@t.br`]);
  const { rows: [e] } = await db.query(
    "INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social) VALUES ($1, '11444777000161', 'KRON LTDA') RETURNING id, company_id, semantica_assinatura, semantica_ate", [c.id]);
  const lic = async (objeto, encerra = "now() + interval '10 days'") => (await db.query(
    `INSERT INTO licitacoes (chave, objeto, data_publicacao, data_encerramento, updated_at) VALUES ($1, $2, now(), ${encerra}, now()) RETURNING id`,
    [`s-${Date.now()}-${Math.random()}`, objeto])).rows[0].id;
  const pos = ['desenvolvimento de software sob demanda', 'fábrica de software desenvolvimento sistemas', 'manutenção evolutiva de software sistemas',
    'desenvolvimento e sustentação de sistemas software', 'software sob demanda sustentação sistemas', 'governança de tecnologia software sistemas'];
  const neg = ['locação de equipamentos impressoras', 'locação de impressoras multifuncionais', 'aquisição de equipamentos impressoras',
    'locação de veículos equipamentos', 'impressoras locação outsourcing impressão', 'aquisição de licenças microsoft subscrição'];
  for (const o of pos) await db.query("INSERT INTO favoritos (company_id, licitacao_id, status, cnpj_id) VALUES ($1, $2, 'em_analise', $3)", [c.id, await lic(o), e.id]);
  for (const o of neg) {
    await db.query(`INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, user_id, objeto, comentario)
                    VALUES ($1, $2, $3, $4, $5, 'não vendemos impressoras nem locação')`, [c.id, e.id, await lic(o), u.id, o]);
  }
  const novo = await lic('Contratação de fábrica de software para desenvolvimento e sustentação de sistemas');
  const fora = await lic('Locação de impressoras e equipamentos multifuncionais');
  const comNota = await lic('Desenvolvimento de software sob demanda para o portal');
  await db.query("INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo) VALUES ($1, $2, $3, 5, '{}', 'O objeto cita o produto/serviço \"software\" por completo.')", [comNota, e.id, c.id]);

  const r = await sem.rodar({ fetch: falso, prazoMs: 60_000 });
  assert.ok(r.vetores >= 15, JSON.stringify(r));
  const { rows: ap } = await db.query('SELECT licitacao_id, parecido FROM aderencias_semantica WHERE cnpj_id = $1', [e.id]);
  const ids = ap.map((x) => String(x.licitacao_id));
  assert.ok(ids.includes(String(novo)), JSON.stringify(ap));
  assert.ok(!ids.includes(String(fora)), JSON.stringify(ap));
  assert.match(ap.find((x) => String(x.licitacao_id) === String(novo)).parecido, /^o edital acompanhado/);
  // A nota do Perfil não muda.
  const { rows: [a] } = await db.query('SELECT nota FROM aderencias WHERE licitacao_id = $1 AND cnpj_id = $2', [comNota, e.id]);
  assert.strictEqual(a.nota, 5);
  const { rows: [{ n: semNota }] } = await db.query('SELECT count(*)::int AS n FROM aderencias WHERE licitacao_id = $1', [novo]);
  assert.strictEqual(semNota, 0);

  // Telas: A verificar, edital e Acerto da seleção.
  {
    const express = require('express');
    const session = require('express-session');
    const fmt = require('../src/format');
    const { flashLocals } = require('../src/middleware');
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'views'));
    app.use(express.urlencoded({ extended: false }));
    app.use(session({ secret: 'teste', resave: false, saveUninitialized: true }));
    app.use((req, res, next) => {
      Object.assign(res.locals, fmt, { csrf: 't', seloSituacao: require('../src/situacao-edital').selo });
      req.user = { id: u.id, name: 'Ana', role: 'admin', company_id: c.id, company_name: 'Sem Teste' };
      res.locals.user = req.user; res.locals.path = req.path;
      next();
    });
    app.use(flashLocals);
    app.use(require('../src/routes/licitacoes'));
    app.use(require('../src/routes/empresa'));
    let erro = null;
    app.use((err, req, res, next) => { erro = err; res.status(500).send(String(err && err.stack)); }); // eslint-disable-line no-unused-vars
    const servidor = app.listen(0);
    try {
      const url = `http://127.0.0.1:${servidor.address().port}`;
      let r = await fetch(`${url}/a-verificar`);
      let html = await r.text();
      assert.strictEqual(r.status, 200, erro && erro.stack);
      assert.match(html, /≈ \d+% parecido com o edital acompanhado/);
      assert.match(html, /mais parecidos com o que vocês acompanham<\/strong>/);
      // Re-ranquear: o edital de software vem antes do de impressoras (mais perto do que foi marcado sem relevância).
      await db.query("INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo, verificar, especiais) VALUES ($1, $2, $3, 1, '{}', 'A ser verificado.', true, '{impressora}')", [fora, e.id, c.id]);
      html = await (await fetch(`${url}/a-verificar`)).text();
      assert.ok(html.indexOf('fábrica de software para desenvolvimento') < html.indexOf('Locação de impressoras e equipamentos'), 'ordem por semelhança');
      assert.match(html, /mais perto de o edital sem relevância/);
      html = await (await fetch(`${url}/a-verificar?ordem=recentes`)).text();
      assert.ok(html.indexOf('Locação de impressoras e equipamentos') < html.indexOf('fábrica de software para desenvolvimento'), 'ordem por data');
      assert.match(html, /fábrica de software para desenvolvimento/);
      r = await fetch(`${url}/licitacoes/${novo}?aderencia=1`);
      html = await r.text();
      assert.strictEqual(r.status, 200, erro && erro.stack);
      assert.match(html, /≈ significado/);
      assert.match(html, /vai para Fiquei na dúvida/);
      // Botão "Re-ranquear agora": a marcação nova vale na hora.
      await db.query("INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, user_id, objeto) VALUES ($1, $2, $3, $4, 'x')", [c.id, e.id, novo, u.id]);
      const jar = r0 => (r0.headers.get('set-cookie') || '').split(';')[0];
      r = await fetch(`${url}/a-verificar/reranquear`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '_csrf=t' });
      assert.strictEqual(r.status, 302, erro && erro.stack);
      assert.strictEqual(r.headers.get('location'), '/a-verificar');
      html = await (await fetch(`${url}/a-verificar`, { headers: { cookie: jar(r) } })).text();
      assert.match(html, /Re-ranqueado com as marcações mais recentes: 1 saiu/);
      assert.match(html, /class="seta-girar" aria-hidden="true">↻<\/span> Re-ranquear agora/);
      assert.ok(!/fábrica de software para desenvolvimento/.test(html));
      // Edital já no Acompanhamento (mesmo descartado) sai de "Fiquei na dúvida".
      assert.match(html, /Locação de impressoras e equipamentos/);
      await db.query("INSERT INTO favoritos (company_id, licitacao_id, status, cnpj_id) VALUES ($1, $2, 'descartada', $3)", [c.id, fora, e.id]);
      html = await (await fetch(`${url}/a-verificar`)).text();
      assert.ok(!/Locação de impressoras e equipamentos/.test(html), 'acompanhado não fica em dúvida');
      // Descartado não conta como referência positiva.
      const anc = await sem.ancoras({ id: e.id, company_id: c.id }, { soCache: true });
      assert.ok(!anc.pos.some((a) => a.ref === `e${fora}`));
      r = await fetch(`${url}/empresa/perfil/acerto`);
      html = await r.text();
      assert.strictEqual(r.status, 200, erro && erro.stack);
      assert.match(html, /Filtro por significado/);
      assert.match(html, /barrou \d+ de \d+ sem relevância/);
    } finally { servidor.close(); }
  }

  // Segunda rodada sem mudança: não pede vetor de novo.
  const antes = chamadas.n;
  await sem.rodar({ fetch: falso, prazoMs: 60_000 });
  assert.strictEqual(chamadas.n, antes);

  // Marcado "sem relevância": sai do apontado e vira referência contrária.
  await db.query("INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, user_id, objeto) VALUES ($1, $2, $3, $4, 'x') ON CONFLICT DO NOTHING", [c.id, e.id, novo, u.id]);
  await sem.rodar({ fetch: falso, prazoMs: 60_000 });
  const { rows: ap2 } = await db.query('SELECT licitacao_id FROM aderencias_semantica WHERE cnpj_id = $1', [e.id]);
  assert.ok(!ap2.map((x) => String(x.licitacao_id)).includes(String(novo)));

  // Tela A verificar (rota) e explicação no edital.
  const ex = await sem.explicar(c.id, fora);
  assert.ok(ex.get(e.id) && ex.get(e.id).aponta === false);
  const sit = await sem.situacao(c.id);
  assert.strictEqual(sit.cnpjs[0].calibracao.positivas, 6);
  assert.ok(sit.cnpjs[0].calibracao.negativas >= 7);
});
