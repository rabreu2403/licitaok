'use strict';
// Sala do Time: conversa com todos os agentes, consultas ao banco e ações só depois do Confirmar.
const test = require('node:test');
const assert = require('node:assert');
const ejs = require('ejs');
const path = require('path');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const S = require('../src/sala-time');
const T = require('../src/time-licitacao');

test('falas: cada trecho [codigo] vira uma bolha do agente; sem marca fala o Gerente', () => {
  assert.deepStrictEqual(S.separarFalas('[gerente] Vou chamar a Alana.\n[alana] O parecer diz:\n- vale participar'), [
    { agente: 'gerente', texto: 'Vou chamar a Alana.' }, { agente: 'alana', texto: 'O parecer diz:\n- vale participar' }]);
  assert.deepStrictEqual(S.separarFalas('Oi'), [{ agente: 'gerente', texto: 'Oi' }]);
  assert.deepStrictEqual(S.separarFalas('**[Machado]** Risco alto.'), [{ agente: 'machado', texto: 'Risco alto.' }]);
  assert.strictEqual(S.separarFalas('[fulano] x')[0].agente, 'gerente'); // código desconhecido não vira agente
});

test('histórico enviado à IA: só as últimas mensagens, alternando pessoa e time', () => {
  const hist = [];
  for (let i = 0; i < 10; i++) hist.push({ papel: 'pessoa', texto: `p${i}` }, { papel: 'agente', agente: 'alana', texto: `r${i}` });
  const m = S.mensagensEnxutas(hist, 'nova');
  assert.ok(m.length <= S.MANTER + 1);
  assert.strictEqual(m[0].role, 'user');
  assert.match(m[1].content, /^\[alana\] r7/);
  assert.strictEqual(m[m.length - 1].content, 'nova');
  // Duas falas seguidas do time viram uma mensagem só.
  const j = S.mensagensEnxutas([{ papel: 'pessoa', texto: 'a' }, { papel: 'agente', agente: 'gerente', texto: 'b' }, { papel: 'agente', agente: 'alana', texto: 'c' }], 'd');
  assert.deepStrictEqual(j.map((x) => x.role), ['user', 'assistant', 'user']);
});

test('formatar: links internos viram <a>; externos, javascript: e HTML não', () => {
  assert.match(S.formatar('Veja [CAESB – Dados](/licitacoes/12).'), /<a href="\/licitacoes\/12">CAESB – Dados<\/a>/);
  assert.doesNotMatch(S.formatar('[x](//mal.com/a)'), /<a /);
  assert.doesNotMatch(S.formatar('[x](javascript:alert(1))'), /<a /);
  assert.doesNotMatch(S.formatar('<script>alert(1)</script>'), /<script>/);
});

test('ferramentas: ações só por propor_acao; modelo da sala é Sonnet', () => {
  assert.deepStrictEqual(S.FERRAMENTAS.map((f) => f.name), ['buscar_editais', 'ver_edital', 'consultar_documentos', 'painel_gerente', 'propor_acao']);
  assert.strictEqual(require('../src/ia-modelos').modelo('sala_time'), 'claude-sonnet-5-5');
  const agentes = T.AGENTES.map((a) => T.montar(a, null, []));
  const s = S.sistema(agentes, { name: 'Roberto', role: 'admin' });
  assert.match(s, /\[gerente\] Agente Gerente do Bid|\[gerente\] Gerente do Bid/);
  assert.match(s, /Confirmar/);
  assert.match(s, /pausado/);
});

test('tela: Sala do Time e convite na página do Time', async () => {
  const VIEWS = path.join(__dirname, '..', 'views');
  const base = { user: { name: 'Roberto', company_name: 'Blend IT', role: 'admin' }, csrf: 't', flash: [], ...require('../src/format'), path: '/time/sala' };
  const agentes = T.AGENTES.map((a) => T.montar(a, null, []));
  const html = await ejs.renderFile(path.join(VIEWS, 'time-sala.ejs'), { ...base, agentes, inicio: 'Sobre o edital 7 (X): ', iaLigada: true, LIMITE: 80 });
  assert.match(html, /<h1>Sala do Time<\/h1>/);
  assert.strictEqual((html.match(/<template id="av-/g) || []).length, 6);
  assert.match(html, />Sobre o edital 7 \(X\): <\/textarea>/);
  assert.match(html, /src="\/static\/sala.js/);
  const desligada = await ejs.renderFile(path.join(VIEWS, 'time-sala.ejs'), { ...base, agentes, inicio: '', iaLigada: false, LIMITE: 80 });
  assert.doesNotMatch(desligada, /<form class="sala-form"/);
});

test('banco: a sala consulta editais, propõe a ação e só muda a situação depois do Confirmar', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const A = require('../src/assistente');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Sala SA') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Bia', $2, 'x', 'admin') RETURNING id, name, role", [c.id, `sala${s}@x.com`]);
  const { rows: [u2] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Caio', $2, 'x') RETURNING id, name, role", [c.id, `sala2${s}@x.com`]);
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social) VALUES ($1, '11222333000181', 'Sala SA') RETURNING id", [c.id]);
  await db.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id) VALUES ($1, $2)', [u.id, e.id]);
  const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, uf, data_publicacao, data_encerramento)
    VALUES ($1, '{pncp}', 'Manutenção predial preventiva e corretiva', 'Companhia de Saneamento Teste', 'DF', now(), now() + interval '5 days') RETURNING id`, [`sala-${s}`]);
  const { rows: [l2] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, uf, data_publicacao, data_encerramento)
    VALUES ($1, '{pncp}', 'Aquisição de notebooks', 'Universidade Teste', 'MG', now(), now() + interval '9 days') RETURNING id`, [`sala2-${s}`]);
  await db.query("INSERT INTO favoritos (company_id, licitacao_id, created_by, cnpj_id, apelido) VALUES ($1, $2, $3, $4, 'CST – Manutenção')", [c.id, l.id, u.id, e.id]);

  const chave = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'teste';
  const pedidos = [];
  const roteiro = [
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'buscar_editais', input: { texto: 'CST', acompanhados: true } }] },
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't2', name: 'ver_edital', input: { id: l.id } }, { type: 'tool_use', id: 't3', name: 'propor_acao', input: { tipo: 'mudar_situacao', id: l.id, situacao: 'vai_participar', nota: 'decidido na reunião' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: `[gerente] Achei o [CST – Manutenção](/licitacoes/${l.id}).\n[alana] Ainda não fiz o parecer.` }] },
  ];
  A._definirCliente({ beta: { messages: { create: async (p) => { pedidos.push(JSON.parse(JSON.stringify(p))); return roteiro.shift() || { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }; } } } });
  try {
    const novas = await S.conversar(c.id, u, 'Coloque o edital da CST como vai participar');
    assert.deepStrictEqual(novas.map((m) => m.agente), ['gerente', 'alana']);
    assert.strictEqual(pedidos[0].model, 'claude-sonnet-5-5');
    assert.deepStrictEqual(pedidos[0].output_config, { effort: 'low' });
    const busca = pedidos[1].messages[pedidos[1].messages.length - 1].content[0].content;
    assert.match(busca, /CST – Manutenção/);
    const ver = JSON.parse(pedidos[2].messages[pedidos[2].messages.length - 1].content[0].content);
    assert.strictEqual(ver.acompanhamento.situacao, 'Em análise');
    // A ação foi só proposta: a situação ainda não mudou.
    const acao = novas[1].acoes[0];
    assert.strictEqual(acao.status, 'pendente');
    assert.match(acao.resumo, /Em análise para Vai participar/);
    assert.strictEqual((await db.query('SELECT status FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [c.id, l.id])).rows[0].status, 'em_analise');
    // Outra pessoa não confirma o pedido de quem pediu.
    await assert.rejects(S.decidir(c.id, u2, acao.id, 'confirmar'), /não existe ou já foi decidido/);
    const feita = await S.decidir(c.id, u, acao.id, 'confirmar');
    assert.strictEqual(feita.status, 'feita');
    const { rows: [f] } = await db.query('SELECT status, notas FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [c.id, l.id]);
    assert.strictEqual(f.status, 'vai_participar');
    assert.match(f.notas, /Bia pela Sala do Time\] decidido na reunião/);
    const { rows: [h] } = await db.query('SELECT de, para, user_id, detalhe FROM favoritos_status_historico WHERE company_id = $1 AND licitacao_id = $2 ORDER BY id DESC LIMIT 1', [c.id, l.id]);
    assert.deepStrictEqual(h, { de: 'em_analise', para: 'vai_participar', user_id: u.id, detalhe: 'pela Sala do Time' });
    await assert.rejects(S.decidir(c.id, u, acao.id, 'confirmar'), /já foi decidido/); // não roda duas vezes

    // Histórico guarda o resultado; a conversa é de cada pessoa.
    const hist = await S.historico(c.id, u.id);
    assert.match(hist[hist.length - 1].texto, /^✓ Feito/);
    assert.strictEqual(hist.find((m) => m.agente === 'alana').acoes[0].status, 'feita');
    assert.strictEqual((await S.historico(c.id, u2.id)).length, 0);

    // Acompanhar outro edital: proposta escolhe o único CNPJ habilitado; cancelar não faz nada.
    const ctx = { acoes: [] };
    const r = await S.proporAcao(c.id, u, { tipo: 'acompanhar', id: l2.id }, ctx);
    assert.match(r.texto, /Pedido nº \d+ preparado/);
    const can = await S.decidir(c.id, u, ctx.acoes[0], 'cancelar');
    assert.strictEqual(can.status, 'cancelada');
    assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [c.id, l2.id])).rows[0].n, 0);
    // Sem CNPJ habilitado, pede para escolher / habilitar.
    assert.match((await S.proporAcao(c.id, u2, { tipo: 'acompanhar', id: l2.id }, { acoes: [] })).texto, /não está habilitada/);
    // Precificador só em edital acompanhado.
    assert.ok((await S.proporAcao(c.id, u, { tipo: 'pedir_proposta', id: l2.id }, { acoes: [] })).erro);
    // Confirmar o "acompanhar" de verdade.
    const ctx2 = { acoes: [] };
    await S.proporAcao(c.id, u, { tipo: 'acompanhar', id: l2.id, apelido: 'UT – Notebooks' }, ctx2);
    process.env.ANTHROPIC_API_KEY = ''; // sem IA: só guarda os arquivos, sem parecer
    const ok = await S.decidir(c.id, u, ctx2.acoes[0], 'confirmar');
    assert.strictEqual(ok.status, 'feita', ok.resultado);
    const { rows: [f2] } = await db.query('SELECT apelido, cnpj_id FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [c.id, l2.id]);
    assert.deepStrictEqual(f2, { apelido: 'UT – Notebooks', cnpj_id: e.id });

    // Limpar: some da conversa e cancela pendentes.
    process.env.ANTHROPIC_API_KEY = 'teste';
    const ctx3 = { acoes: [] };
    await S.proporAcao(c.id, u, { tipo: 'pedir_parecer', id: l2.id }, ctx3);
    await S.limpar(c.id, u.id);
    assert.strictEqual((await S.historico(c.id, u.id)).length, 0);
    assert.strictEqual((await db.query('SELECT status FROM sala_time_acoes WHERE id = $1', [ctx3.acoes[0]])).rows[0].status, 'cancelada');
    await assert.rejects(S.conversar(c.id, u, '  '), /Escreva/);
  } finally {
    A._definirCliente(null);
    if (chave === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = chave;
  }
});

test('ajuda (?): leva à Sala do Time, já com o edital quando a página é de um edital', async () => {
  const VIEWS = path.join(__dirname, '..', 'views');
  const r = (p) => ejs.renderFile(path.join(VIEWS, 'partials', 'footer.ejs'), { user: { name: 'R' }, path: p });
  assert.match(await r('/licitacoes/42'), /href="\/time\/sala\?edital=42">💬 Perguntar ao Time de Licitação sobre este edital/);
  assert.match(await r('/processos/7'), /href="\/time\/sala\?edital=7"/);
  assert.match(await r('/favoritos'), /href="\/time\/sala">💬 Perguntar ao Time de Licitação</);
});
