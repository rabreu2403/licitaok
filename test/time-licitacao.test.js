'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ejs = require('ejs');
const path = require('path');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const T = require('../src/time-licitacao');

const VIEWS = path.join(__dirname, '..', 'views');
const fmt = require('../src/format');
const base = { user: { name: 'Roberto', company_name: 'Blend IT', role: 'admin' }, csrf: 't', flash: [], ...fmt };

test('menu: "Time de Licitação" no lugar de "Assistente"; sugestões pendentes aparecem no Perfil', async () => {
  const html = await ejs.renderFile(path.join(VIEWS, 'partials', 'header.ejs'), { ...base, path: '/time', assistenteLigado: true, sugestoesPendentes: 2 }, { views: [path.join(VIEWS, 'partials')] });
  assert.match(html, /href="\/time" class="on">(?:<svg.*?<\/svg>)?Time de Licitação<\/a>/);
  assert.doesNotMatch(html, /href="\/empresa\/assistente"/);
  assert.match(html, />Perfil <span class="badge"[^>]*>2<\/span><\/a>/);
  const noAssistente = await ejs.renderFile(path.join(VIEWS, 'partials', 'header.ejs'), { ...base, path: '/empresa/assistente/3' }, { views: [path.join(VIEWS, 'partials')] });
  assert.match(noAssistente, /href="\/empresa\/perfil" class="on">(?:<svg.*?<\/svg>)?Perfil/);
});

test('agentes padrão: seis, na ordem do fluxo, com ícone e parceiro sugerido', () => {
  assert.deepStrictEqual(T.AGENTES.map((a) => a.codigo), ['gerente', 'alana', 'machado', 'precificador', 'juridico', 'vinicius']);
  for (const a of T.AGENTES) assert.ok(T.ICONES[a.icone].startsWith('<svg'), a.codigo);
  const AG = Object.fromEntries(T.AGENTES.map((a) => [a.codigo, a]));
  assert.strictEqual(T.montar(AG.gerente, null, []).parceiroGestorBid, true);
  const usuarios = [{ id: 7, name: 'Alana Oliveira', email: 'Alana.Oliveira@kron.digital' }];
  const alana = T.montar(AG.alana, null, usuarios);
  assert.strictEqual(alana.parceiro.id, 7);
  assert.strictEqual(alana.ativo, false); // começa pausado
  const machado = T.montar(AG.machado, null, usuarios);
  assert.strictEqual(machado.parceiro, null);
  assert.strictEqual(machado.parceiroSugerido, 'carlos.machado@blendit.com');
  assert.strictEqual(T.montar(AG.precificador, null, usuarios).parceiroGestorBid, true);
  const juridico = T.montar(AG.juridico, null, usuarios);
  assert.strictEqual(juridico.parceiro, null); assert.strictEqual(juridico.parceiroSugerido, null);
  // Escolha explícita "sem pessoa parceira" vence a sugestão.
  assert.strictEqual(T.montar(AG.alana, { parceiro_definido: true, parceiro_id: null, ativo: true }, usuarios).parceiro, null);
  assert.match(T.instrucao(alana), /Agente Alana, Analista de Licitação/);
});

test('telas: página do Time e job description renderizam', async () => {
  const usuarios = [{ id: 1, name: 'Roberto', email: 'r@x.com' }];
  const agentes = T.AGENTES.map((a) => T.montar(a, a.codigo === 'vinicius' ? { ativo: false } : (a.codigo === 'alana' ? { ativo: true } : null), usuarios));
  const html = await ejs.renderFile(path.join(VIEWS, 'time.ejs'), { ...base, path: '/time', agentes, usuarios, podeEditar: true, iaLigada: true, numeros: { alana: { hoje: 2, aguardando: 1, sem_tr: 0 }, vinicius: { vencendo: 1, vencidos: 0, faltando: 2 }, machado: { aguardando: 1, aprovadas: 0, risco_alto: 0 }, precificador: { aguardando: 0, aprovadas: 0 }, juridico: { aguardando: 1, aprovadas: 0, perdidos: 2 }, gerente: { andamento: 3, urgentes: 1, sem_gerente: 0 } } });
  assert.strictEqual((html.match(/<details class="ag[" ]/g) || []).length, 6);
  assert.match(html, /class="ag" id="alana"/);
  assert.match(html, /<span class="ag-kpi"><b>1<\/b>aguardando revisão/);
  assert.match(html, /href="\/time\/gerente\/painel"/);
  assert.match(html, /class="ag pausado" id="vinicius"/);
  assert.match(html, /action="\/time\/juridico\/parceiro"/);
  assert.match(html, /href="\/time\/juridico\/minutas"/);
  assert.match(html, /<b>2<\/b>perdidos sem recurso/);
  const leitura = await ejs.renderFile(path.join(VIEWS, 'time.ejs'), { ...base, path: '/time', agentes, usuarios, podeEditar: false, iaLigada: false, numeros: { alana: { hoje: 0, aguardando: 0, sem_tr: 0 }, vinicius: { vencendo: 0, vencidos: 0, faltando: 0 }, machado: { aguardando: 0, aprovadas: 0, risco_alto: 0 }, precificador: { aguardando: 0, aprovadas: 0 }, juridico: { aguardando: 0, aprovadas: 0, perdidos: 0 }, gerente: { andamento: 0, urgentes: 0, sem_gerente: 0 } } });
  assert.doesNotMatch(leitura, /action="\/time\//);
  const job = await ejs.renderFile(path.join(VIEWS, 'time-agente.ejs'), { ...base, path: '/time/machado', agente: agentes.find((a) => a.codigo === 'machado'), usuarios, historico: [{ criado_em: new Date(), quem: 'Roberto', acao: 'job', versao: 2, copia: { nome: 'Agente Machado', cargo: 'x', missao: 'm', regras: 'r' } }], GATILHOS: T.GATILHOS, ACOES: T.ACOES, podeEditar: true });
  assert.match(job, /Job description · Agente Machado/);
  assert.match(job, /Job description alterado \(versão 2\)/);
});

test('banco: pausar, trocar parceiro, salvar job, voltar ao padrão e histórico', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Time') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Roberto', $2, 'x', 'admin') RETURNING id, name", [c.id, `r${s}@x.com`]);
  const { rows: [outro] } = await db.query("INSERT INTO companies (name) VALUES ('Outra') RETURNING id");
  const { rows: [estranho] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Fora', $2, 'x') RETURNING id", [outro.id, `f${s}@x.com`]);

  assert.strictEqual(await T.definirAtivo(c.id, 'vinicius', false, u), false); // já começa pausado
  assert.strictEqual(await T.definirAtivo(c.id, 'vinicius', true, u), true);
  assert.strictEqual(await T.definirAtivo(c.id, 'vinicius', false, u), true);
  assert.strictEqual(await T.definirAtivo(c.id, 'vinicius', false, u), false); // já pausado: não repete no histórico
  await T.definirParceiro(c.id, 'juridico', String(u.id), u);
  await assert.rejects(T.definirParceiro(c.id, 'juridico', String(estranho.id), u), /Escolha uma pessoa/);
  await T.definirParceiro(c.id, 'precificador', '', u);
  const v = await T.salvarJob(c.id, 'machado', { nome: 'Agente Machado', cargo: 'Especialista', missao: 'Nova missão', regras: 'Margem mínima 18%', gatilhos: ['pedido', 'inventado'] }, u);
  assert.strictEqual(v, 2);

  let { agentes } = await T.listar(c.id);
  const por = Object.fromEntries(agentes.map((a) => [a.codigo, a]));
  assert.strictEqual(por.vinicius.ativo, false);
  assert.strictEqual(por.juridico.parceiro.id, u.id);
  assert.strictEqual(por.precificador.parceiroGestorBid, false);
  assert.strictEqual(por.precificador.parceiro, null);
  assert.strictEqual(por.machado.missao, 'Nova missão');
  assert.deepStrictEqual(por.machado.gatilhos, ['pedido']);
  assert.strictEqual(por.machado.personalizado, true);

  await T.voltarAoPadrao(c.id, 'machado', u);
  ({ agentes } = await T.listar(c.id));
  const m = agentes.find((a) => a.codigo === 'machado');
  assert.strictEqual(m.missao, T.AGENTES.find((a) => a.codigo === 'machado').missao);
  assert.strictEqual(m.personalizado, false);
  assert.strictEqual(m.versao, 3);
  const h = await T.historico(c.id, 'machado');
  assert.deepStrictEqual(h.map((x) => x.acao), ['padrao', 'job']);
  assert.strictEqual(h[1].copia.regras, 'Margem mínima 18%');
  assert.deepStrictEqual((await T.historico(c.id, 'vinicius')).map((x) => x.acao), ['pausado', 'ativado']);
  // ajustes da Alana
  assert.strictEqual(await T.salvarConfig(c.id, 'alana', { nota_minima: '5', limite_dia: '999' }, u), true);
  const { agente: al } = await T.obter(c.id, 'alana');
  assert.deepStrictEqual(al.config, { nota_minima: 5, limite_dia: 200 });
  await assert.rejects(T.salvarConfig(c.id, 'vinicius', {}, u), /não tem ajustes/);
});

test('banco: Agente Alana escolhe editais, respeita pausa e limite, e a parceira revisa', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const parecer = require('../src/parecer');
  const Alana = require('../src/agente-alana');
  const email = require('../src/email');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('Alana SA', '{governança}') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name", [c.id, `adm${s}@x.com`]);
  const { rows: [ala] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Alana Oliveira', $2, 'x') RETURNING id, name, email", [c.id, `alana${s}@x.com`]);
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, '11222333000181') RETURNING id", [c.id]);
  const nova = async (chave, nota, encerra = "now() + interval '10 days'") => {
    const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento)
      VALUES ($1, '{pncp}', 'Governança de TI', 'IBGE', now(), ${encerra}) RETURNING id`, [chave]);
    await db.query('INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota) VALUES ($1, $2, $3, $4)', [l.id, e.id, c.id, nota]);
    return l.id;
  };
  const cinco = await nova(`al5-${s}`, 5); const quatro = await nova(`al4-${s}`, 4);
  const tres = await nova(`al3-${s}`, 3); await nova(`alF-${s}`, 5, "now() - interval '1 day'");
  const dois = await nova(`al2-${s}`, 2); // nota baixa: fora
  const cat = await nova(`alC-${s}`, 2); // nota baixa, mas apontado pelo Catálogo Inteligente: entra
  await db.query("UPDATE aderencias SET catalogo = '{consultoria em governança}' WHERE licitacao_id = $1", [cat]);
  const irrel = await nova(`alI-${s}`, 5);
  await db.query('INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id) VALUES ($1, $2, $3)', [c.id, e.id, irrel]);
  assert.deepStrictEqual(await Alana.candidatos(c.id, 3, 10), [cinco, quatro, tres, cat]); // todos os selecionados
  assert.ok(!(await Alana.candidatos(c.id, 3, 10)).includes(dois));
  assert.deepStrictEqual(await Alana.candidatos(c.id, 4, 10), [cinco, quatro, cat]);
  assert.deepStrictEqual(await Alana.candidatos(c.id, 5, 10), [cinco, cat]);

  // Parecer falso (sem chamar a IA): grava como a geração real faria.
  const orig = { iniciar: parecer.iniciar, configurado: parecer.configurado };
  const chamados = [];
  parecer.configurado = () => true;
  parecer.iniciar = async (ci, lid, uid, { origem }) => {
    chamados.push(lid);
    await db.query(`INSERT INTO pareceres_ia (company_id, licitacao_id, status, veredito, conteudo, origem, revisao) VALUES ($1, $2, 'pronto', 'vale', $3, $4, 'aguardando')`,
      [ci, lid, JSON.stringify({ veredito: 'vale', motivo_veredito: 'Combina com o perfil.', termo_referencia: { situacao: 'arquivo_proprio' } }), origem]);
    return { ok: true, pronto: Promise.resolve({}) };
  };
  try {
    await T.definirAtivo(c.id, 'alana', false, adm);
    assert.strictEqual((await Alana.rodarEmpresa(c.id)).motivo, 'pausada');
    await T.definirAtivo(c.id, 'alana', true, adm);
    await T.salvarConfig(c.id, 'alana', { nota_minima: '4', limite_dia: '1' }, adm);
    assert.strictEqual((await Alana.rodarEmpresa(c.id)).feitos, 1);
    assert.deepStrictEqual(chamados, [cinco]);
    assert.strictEqual((await Alana.rodarEmpresa(c.id)).motivo, 'limite do dia');
    const n = await Alana.numeros(c.id);
    assert.strictEqual(n.hoje, 1); assert.strictEqual(n.aguardando, 1);

    // E-mail diário para a parceira (Alana Oliveira), uma vez só.
    await T.definirParceiro(c.id, 'alana', String(ala.id), adm);
    const enviados = [];
    const origEnviar = email.enviar;
    email.enviar = async (m) => { enviados.push(m); };
    try {
      const meioDia = new Date('2026-12-04T15:00:00Z');
      assert.strictEqual(await Alana.avisarParceira(c.id, { agora: meioDia }), true);
      assert.strictEqual(await Alana.avisarParceira(c.id, { agora: meioDia }), false);
      assert.strictEqual(enviados[0].para, ala.email);
      assert.match(enviados[0].html, /Revisar pareceres/);
    } finally { email.enviar = origEnviar; }

    assert.strictEqual(await Alana.revisar(c.id, cinco, 'aprovado', 'Seguir', ala), true);
    assert.strictEqual((await Alana.listar(c.id, 'aguardando')).length, 0);
    const [ap] = await Alana.listar(c.id, 'aprovado');
    assert.strictEqual(ap.licitacao_id, cinco); assert.strictEqual(ap.revisor, 'Alana Oliveira');
    await assert.rejects(Alana.revisar(c.id, cinco, 'qualquer', null, ala), /inválida/);
  } finally { Object.assign(parecer, orig); }
});

test('banco: Alana sem Edital/TR pede os arquivos à parceira e não chama a IA', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const parecer = require('../src/parecer');
  const AL = require('../src/arquivos-licitacao');
  const EA = require('../src/edital-arquivos');
  const Alana = require('../src/agente-alana');
  const email = require('../src/email');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Docs Alana SA') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name, email", [c.id, `aadm${s}@x.com`]);
  const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento)
    VALUES ($1, '{pncp}', 'Suporte de TI', 'INSS', now(), now() + interval '5 days') RETURNING id`, [`aldoc-${s}`]);
  await db.query("INSERT INTO pareceres_ia (company_id, licitacao_id, status, origem, revisao) VALUES ($1, $2, 'gerando', 'alana', 'aguardando')", [c.id, l.id]);
  const origGuardar = AL.guardar;
  AL.guardar = async () => ({ baixados: [], ignorados: [] });
  const enviados = [];
  const origEnviar = email.enviar;
  email.enviar = async (m) => { enviados.push(m); };
  try {
    assert.strictEqual(await parecer._internos.gerar(c.id, l.id, { leve: true, exigirDocs: true }), null);
    const p = await parecer.obter(c.id, l.id);
    assert.deepStrictEqual(p.faltando, ['Edital', 'Termo de Referência']);
    assert.strictEqual(p.status, 'erro');
    assert.strictEqual((await Alana.listar(c.id, 'documentos')).length, 1);
    assert.strictEqual((await Alana.listar(c.id, 'andamento')).length, 0);
    assert.strictEqual((await Alana.numeros(c.id)).documentos, 1);
    // Pede ajuda uma vez só (ao administrador, sem parceira definida).
    assert.strictEqual(await Alana.avisarDocumentos(c.id), true);
    assert.strictEqual(await Alana.avisarDocumentos(c.id), false);
    assert.strictEqual(enviados.length, 1);
    assert.strictEqual(enviados[0].para, adm.email);
    assert.match(enviados[0].html, /Falta: Edital e Termo de Referência/);
    // O arquivo enviado entra com o tipo escolhido, mesmo com nome qualquer.
    const pdf = Buffer.from('%PDF-1.4 teste');
    await Alana.guardarDocumento(c.id, l.id, { tipo: 'tr', arquivo: { nome: 'anexo1.pdf', mime: 'application/pdf', buffer: pdf } }, adm);
    await assert.rejects(Alana.guardarDocumento(c.id, l.id, { tipo: 'tr', arquivo: { nome: 'x.docx', mime: 'x', buffer: Buffer.from('nao e pdf') } }, adm), /PDF/);
    const tipos = EA.extrairPdfs(await parecer._internos.arquivosEmpresa(c.id, l.id)).pdfs.map((x) => x.tipo);
    assert.deepStrictEqual(tipos, ['tr']);
    // Com o TR, ainda falta o Edital: continua esperando.
    assert.strictEqual(await parecer._internos.gerar(c.id, l.id, { leve: true, exigirDocs: true }), null);
    assert.deepStrictEqual((await parecer.obter(c.id, l.id)).faltando, ['Edital']);
  } finally { AL.guardar = origGuardar; email.enviar = origEnviar; }
});

test('chat do agente: só as últimas mensagens vão para a IA, cortadas, começando pela pessoa', () => {
  const Chat = require('../src/agente-chat');
  const hist = [];
  for (let i = 0; i < 10; i++) hist.push({ papel: i % 2 ? 'agente' : 'pessoa', texto: `m${i} ` + 'x'.repeat(3000) });
  const msgs = Chat.mensagensEnxutas(hist.slice(1), 'nova pergunta');
  assert.ok(msgs.length <= Chat.MANTER + 1);
  assert.strictEqual(msgs[0].role, 'user');
  assert.strictEqual(msgs[msgs.length - 1].role, 'user');
  assert.match(msgs[msgs.length - 1].content, /nova pergunta$/);
  assert.ok(msgs.every((m) => m.content.length <= 2000 + 20));
  for (let i = 1; i < msgs.length; i++) assert.notStrictEqual(msgs[i].role, msgs[i - 1].role);
  assert.deepStrictEqual(Chat.mensagensEnxutas([], 'oi'), [{ role: 'user', content: 'oi' }]);
  assert.strictEqual(require('../src/ia-modelos').modelo('chat_time'), 'claude-sonnet-5-5');
});

test('banco: chat com o agente guarda a conversa por pessoa e usa o job description', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const Chat = require('../src/agente-chat');
  const A = require('../src/assistente');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Chat SA') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Bia', $2, 'x', 'admin') RETURNING id, name", [c.id, `chat${s}@x.com`]);
  const { rows: [u2] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Caio', $2, 'x') RETURNING id, name", [c.id, `chat2${s}@x.com`]);
  const chave = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'teste';
  const pedidos = [];
  A._definirCliente({ beta: { messages: { create: async (p) => { pedidos.push(p); return { stop_reason: 'end_turn', content: [{ type: 'text', text: `Resposta ${pedidos.length}` }] }; } } } });
  try {
    assert.strictEqual(await Chat.conversar(c.id, 'machado', u, 'Quais riscos você vê hoje?'), 'Resposta 1');
    assert.strictEqual(await Chat.conversar(c.id, 'machado', u, 'E o prazo?'), 'Resposta 2');
    assert.match(pedidos[0].system, /Você é o Agente Machado/);
    assert.match(pedidos[0].system, /não aprova, não envia/);
    assert.strictEqual(pedidos[0].model, 'claude-sonnet-5-5');
    assert.deepStrictEqual(pedidos[1].messages.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.strictEqual((await Chat.historico(c.id, 'machado', u.id)).length, 4);
    assert.strictEqual((await Chat.historico(c.id, 'machado', u2.id)).length, 0); // conversa é de cada pessoa
    assert.strictEqual((await Chat.historico(c.id, 'alana', u.id)).length, 0);
    await Chat.limpar(c.id, 'machado', u.id);
    assert.strictEqual((await Chat.historico(c.id, 'machado', u.id)).length, 0);
    await assert.rejects(Chat.conversar(c.id, 'machado', u, '   '), /Escreva/);
  } finally {
    A._definirCliente(null);
    if (chave === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = chave;
  }
});

test('Vinicius: exigências do parecer viram tipos do cofre', () => {
  const V = require('../src/agente-vinicius');
  const r = V.tiposExigidos([
    { descricao: 'Certidão de regularidade com o FGTS', onde: 'Edital 9.2' },
    { descricao: 'Prova de regularidade perante a Justiça do Trabalho (CNDT)' },
    { descricao: 'Balanço patrimonial do último exercício com índices de liquidez maiores que 1' },
    { descricao: 'Dois atestados de capacidade técnica com 30 postos' },
    { descricao: 'Declaração de que não emprega menor' },
  ]).map((x) => x.tipo);
  assert.deepStrictEqual(r, ['fgts', 'cndt', 'balanco', 'atestados']);
});

test('banco: Vinicius guarda documentos, confere o edital e pede o que falta uma vez só', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const V = require('../src/agente-vinicius');
  const email = require('../src/email');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Docs SA') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name, email", [c.id, `vadm${s}@x.com`]);
  await T.definirAtivo(c.id, 'vinicius', true, adm); // agentes começam pausados
  const { rows: [fin] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Fin', $2, 'x') RETURNING id, name, email", [c.id, `vfin${s}@x.com`]);
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, '11222333000181') RETURNING id, cnpj", [c.id]);
  const pdf = { nome: 'fgts.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4 teste') };
  const iso = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  await assert.rejects(V.guardar(c.id, { cnpjId: e.id, tipo: 'fgts', arquivo: pdf }, adm), /validade/);
  await V.guardar(c.id, { cnpjId: e.id, tipo: 'fgts', validade: iso(-2), arquivo: pdf }, adm);
  const novo = await V.guardar(c.id, { cnpjId: e.id, tipo: 'fgts', validade: iso(10), arquivo: pdf }, adm); // arquiva o anterior
  await V.guardar(c.id, { cnpjId: e.id, tipo: 'atestados', titulo: 'A', arquivo: pdf }, adm);
  await V.guardar(c.id, { cnpjId: e.id, tipo: 'atestados', titulo: 'B', arquivo: pdf }, adm); // atestados acumulam
  const { cnpjs } = await V.cofre(c.id);
  const tipo = (t) => cnpjs[0].tipos.find((x) => x.tipo === t);
  assert.strictEqual(tipo('fgts').docs.length, 1); assert.strictEqual(tipo('fgts').docs[0].id, novo);
  assert.strictEqual(tipo('fgts').situacao, 'vencendo');
  assert.strictEqual(tipo('atestados').docs.length, 2);
  assert.strictEqual(tipo('cndt').situacao, 'faltando');

  // Edital acompanhado com sessão daqui a 20 dias: FGTS vence antes; CNDT falta; atestado ok.
  const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_abertura, data_encerramento)
    VALUES ($1, '{pncp}', 'Serviços de TI', 'IBGE', now(), now() + interval '20 days', now() + interval '20 days') RETURNING id`, [`vin-${s}`]);
  await db.query('INSERT INTO favoritos (company_id, licitacao_id, cnpj_id) VALUES ($1, $2, $3)', [c.id, l.id, e.id]);
  await db.query("INSERT INTO pareceres_ia (company_id, licitacao_id, status, conteudo) VALUES ($1, $2, 'pronto', $3)", [c.id, l.id,
    JSON.stringify({ exigencias: [{ descricao: 'CRF do FGTS' }, { descricao: 'Certidão negativa de débitos trabalhistas' }, { descricao: 'Atestado de capacidade técnica' }] })]);
  const ch = await V.checklistEdital(c.id, l.id);
  assert.deepStrictEqual(ch.itens.map((i) => [i.tipo, i.situacao]), [['fgts', 'vence_antes'], ['cndt', 'faltando'], ['atestados', 'ok']]);
  assert.deepStrictEqual(await V.numeros(c.id), { vencendo: 1, vencidos: 0, faltando: 2 });

  await V.definirResponsavel(c.id, 'cndt', fin.id);
  const enviados = [];
  const orig = email.enviar;
  email.enviar = async (m) => { enviados.push(m); };
  try {
    const meioDia = new Date('2026-12-04T15:00:00Z');
    const r = await V.rotinaEmpresa(c.id, { agora: meioDia });
    assert.strictEqual(r.pedidos, 3); // FGTS vencendo (cofre), FGTS vence antes da sessão e CNDT faltando (edital)
    assert.deepStrictEqual(enviados.map((m) => m.para).sort(), [adm.email, fin.email].sort());
    assert.strictEqual((await V.rotinaEmpresa(c.id, { agora: meioDia })).motivo, 'já rodou hoje');
    await db.query("UPDATE agentes_time SET rotina_em = now() - interval '1 day' WHERE company_id = $1 AND codigo = 'vinicius'", [c.id]);
    assert.strictEqual((await V.rotinaEmpresa(c.id, { agora: meioDia })).pedidos, 0); // não repete em 7 dias
    const T = require('../src/time-licitacao');
    await T.definirAtivo(c.id, 'vinicius', false, adm);
    assert.strictEqual((await V.rotinaEmpresa(c.id, { agora: meioDia })).motivo, 'pausado');
  } finally { email.enviar = orig; }
  assert.strictEqual((await V.pedidosRecentes(c.id)).length, 3);
});

test('banco: Machado revisa parecer aprovado da Alana, lê atestados do cofre e refaz com o ajuste pedido', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const M = require('../src/agente-machado');
  const V = require('../src/agente-vinicius');
  const assistente = require('../src/assistente');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Mac SA') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name", [c.id, `madm${s}@x.com`]);
  await T.definirAtivo(c.id, 'machado', true, adm); // agentes começam pausados
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, '11222333000181') RETURNING id", [c.id]);
  const lic = async (chave, veredito, revisao) => {
    const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento, valor_estimado)
      VALUES ($1, '{pncp}', 'Sustentação de TI', 'TRT-3', now(), now() + interval '15 days', 1000000) RETURNING id`, [chave]);
    await db.query(`INSERT INTO pareceres_ia (company_id, licitacao_id, status, veredito, conteudo, origem, revisao) VALUES ($1, $2, 'pronto', $3, $4, 'alana', $5)`,
      [c.id, l.id, veredito, JSON.stringify({ veredito, exigencias: [{ descricao: '2 atestados de 30 postos' }] }), revisao]);
    return l.id;
  };
  const aprovado = await lic(`mac1-${s}`, 'vale', 'aprovado');
  await lic(`mac2-${s}`, 'vale', 'aguardando');
  await lic(`mac3-${s}`, 'nao', 'aprovado');
  assert.deepStrictEqual(await M.candidatos(c.id, ['parecer_alana'], 10), [aprovado]);
  assert.deepStrictEqual(await M.candidatos(c.id, ['pedido'], 10), []);

  await V.guardar(c.id, { cnpjId: e.id, tipo: 'atestados', titulo: 'Atestado Cemig', arquivo: { nome: 'cemig.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4 cemig') } }, adm);
  const pedido = await M.montarPedido(c.id, aprovado, 'Considere somar atestados');
  assert.strictEqual(pedido[0].type, 'document');
  assert.match(pedido[0].title, /Atestado Cemig/);
  const texto = pedido[pedido.length - 1].text;
  assert.match(texto, /Certidão negativa de débitos trabalhistas \(CNDT\): NÃO ENVIADO AO COFRE/);
  assert.match(texto, /PEDIDO DE AJUSTE DA PESSOA PARCEIRA.*somar atestados/);

  const resposta = { veredito: 'x', risco_geral: 'media', resumo: 'Vale com cuidado.', concorda_com_alana: 'em_parte', comentario_alana: 'Atestados no limite.',
    riscos: [{ descricao: 'Multa', gravidade: 'alta', mitigacao: 'Seguro' }], estrategia_preco: { recomendacao: 'Equilibrada', faixa: '5% a 10% abaixo', justificativa: 'j', cuidados: [] },
    fragilidades: [{ documento: 'Atestado Cemig', problema: '22 postos', ajuste: 'Somar com Copasa', gravidade: 'alta' }], proximos_passos: ['Pedir esclarecimento'], base: 'b' };
  const pedidos = [];
  const orig = { criar: assistente.criarMensagem, chave: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'teste';
  assistente.criarMensagem = async (p) => { pedidos.push(p); return { stop_reason: 'end_turn', model: 'teste', content: [{ type: 'text', text: JSON.stringify(resposta) }] }; };
  try {
    assert.strictEqual((await M.rodarEmpresa(c.id)).feitos, 1);
    assert.match(pedidos[0].system, /Agente Machado, Especialista de Licitação/);
    let r = await M.obter(c.id, aprovado);
    assert.strictEqual(r.status, 'pronto'); assert.strictEqual(r.conteudo.fragilidades[0].ajuste, 'Somar com Copasa');
    assert.deepStrictEqual(await M.numeros(c.id), { aguardando: 1, aprovadas: 0, risco_alto: 0 });
    assert.strictEqual((await M.decidir(c.id, aprovado, 'ajustar', '', adm)).ok, false);
    const aj = await M.decidir(c.id, aprovado, 'ajustar', 'Use margem de 18%', adm);
    await aj.pronto;
    assert.match(pedidos[1].messages[0].content.at(-1).text, /margem de 18%/);
    r = await M.obter(c.id, aprovado);
    assert.strictEqual(r.versao, 2);
    assert.strictEqual((await M.decidir(c.id, aprovado, 'aprovado', 'ok', adm)).ok, true);
    assert.strictEqual((await M.listar(c.id, 'aprovado')).length, 1);
  } finally {
    assistente.criarMensagem = orig.criar;
    if (orig.chave === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = orig.chave;
  }
});

test('banco: Precificador só em edital acompanhado com estratégia aprovada; Gestor do Bid aprova e leva os preços ao fluxo', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const Pr = require('../src/agente-precificador');
  const assistente = require('../src/assistente');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Pre SA') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name, role", [c.id, `padm${s}@x.com`]);
  await T.definirAtivo(c.id, 'precificador', true, adm); // agentes começam pausados
  const { rows: [ger] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Gestor', $2, 'x') RETURNING id, name, role", [c.id, `pger${s}@x.com`]);
  const { rows: [out] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Outro', $2, 'x') RETURNING id, name, role", [c.id, `pout${s}@x.com`]);
  const nova = async (chave, acompanha) => {
    const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento, valor_estimado)
      VALUES ($1, '{pncp}', 'Notebooks', 'IBGE', now(), now() + interval '9 days', 100000) RETURNING id`, [chave]);
    await db.query("INSERT INTO revisoes_machado (company_id, licitacao_id, status, conteudo, revisao) VALUES ($1, $2, 'pronto', $3, 'aprovado')", [c.id, l.id, JSON.stringify({ estrategia_preco: { faixa: '5% abaixo' }, riscos: [] })]);
    if (acompanha) await db.query('INSERT INTO favoritos (company_id, licitacao_id, gerente_id) VALUES ($1, $2, $3)', [c.id, l.id, ger.id]);
    return l.id;
  };
  const sim = await nova(`pre1-${s}`, true);
  await nova(`pre2-${s}`, false);
  assert.deepStrictEqual(await Pr.candidatos(c.id, 10), [sim]);
  // Item já lançado pela equipe com custo: o Precificador não sobrescreve o custo.
  await db.query("INSERT INTO precos_itens (company_id, licitacao_id, numero, descricao, quantidade, custo) VALUES ($1, $2, '1', 'Notebook i7', 10, 4000)", [c.id, sim]);
  const resposta = { resumo: 'Preço 5% abaixo.', itens: [
    { numero: '1', descricao: 'Notebook i7', unidade: 'un', quantidade: 10, valor_referencia: 5000, custo_unitario: 3900, preco_unitario: 4750, preco_minimo: 4400, observacao: '' },
    { numero: '2', descricao: 'Mouse', unidade: 'un', quantidade: 10, valor_referencia: 100, custo_unitario: null, preco_unitario: 95, preco_minimo: null, observacao: 'confirmar custo' }],
    composicao: [], premissas: [], alertas: ['Confirmar custo do mouse'], proposta: { titulo: 'Proposta comercial', secoes: [{ titulo: 'Validade', texto: '60 dias' }] }, base: 'b' };
  const pedidos = [];
  const orig = { criar: assistente.criarMensagem, chave: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'teste';
  assistente.criarMensagem = async (p) => { pedidos.push(p); return { stop_reason: 'end_turn', model: 'teste', content: [{ type: 'text', text: JSON.stringify(resposta) }] }; };
  try {
    assert.strictEqual((await Pr.rodarEmpresa(c.id)).feitos, 1);
    assert.match(pedidos[0].messages[0].content.at(-1).text, /Notebook i7/);
    assert.strictEqual(await Pr.podeAprovar(c.id, sim, ger), true); // Gestor do Bid do edital
    assert.strictEqual(await Pr.podeAprovar(c.id, sim, out), false);
    assert.strictEqual(await Pr.podeAprovar(c.id, sim, adm), true);
    assert.strictEqual((await Pr.aplicar(c.id, sim)).ok, false); // precisa aprovar antes
    assert.strictEqual((await Pr.decidir(c.id, sim, 'aprovado', null, ger)).ok, true);
    const r = await Pr.aplicar(c.id, sim);
    assert.deepStrictEqual([r.criados, r.atualizados], [1, 1]);
    const { rows: itens } = await db.query('SELECT numero, custo::float, preco_bom::float FROM precos_itens WHERE company_id = $1 AND licitacao_id = $2 ORDER BY numero', [c.id, sim]);
    assert.deepStrictEqual(itens, [{ numero: '1', custo: 4000, preco_bom: 4750 }, { numero: '2', custo: null, preco_bom: 95 }]);
    const prop = await Pr.obter(c.id, sim);
    const doc = Pr.documentoWord({ orgao_nome: 'IBGE', numero: '9/2026' }, prop.conteudo);
    assert.match(doc, /Valor global/); assert.match(doc, /R\$\s?48\.450,00/);
  } finally {
    assistente.criarMensagem = orig.criar;
    if (orig.chave === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = orig.chave;
  }
});

test('banco: avatar do agente: 20 opções, troca pelo admin com histórico e volta ao ícone', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  assert.strictEqual(T.AVATARES.length, 20);
  assert.deepStrictEqual(['Homens', 'Mulheres', 'Super-heróis'].map((g) => T.AVATARES.filter((a) => a.grupo === g).length), [7, 7, 6]);
  for (const a of T.AVATARES) assert.ok(a.svg.startsWith('<svg'), a.id);
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Av SA') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name", [c.id, `av${s}@x.com`]);
  assert.strictEqual((await T.obter(c.id, 'alana')).agente.avatar, null);
  assert.strictEqual(await T.definirAvatar(c.id, 'alana', 'm1', u), true);
  assert.strictEqual(await T.definirAvatar(c.id, 'alana', 'm1', u), false);
  const { agente } = await T.obter(c.id, 'alana');
  assert.strictEqual(agente.avatar.nome, 'Advogada');
  assert.strictEqual(agente.ativo, false); // escolher avatar não ativa o agente
  assert.strictEqual(await T.definirAvatar(c.id, 'alana', 'inventado', u), true); // id desconhecido = só o ícone
  assert.strictEqual((await T.obter(c.id, 'alana')).agente.avatar, null);
  assert.deepStrictEqual((await T.historico(c.id, 'alana')).map((h) => h.detalhe), ['só o ícone', 'Mulheres: Advogada']);
  const html = await ejs.renderFile(path.join(VIEWS, 'time-avatar.ejs'), { ...base, path: '/time/alana/avatar', agente, AVATARES: T.AVATARES });
  assert.strictEqual((html.match(/name="avatar"/g) || []).length, 21);
  assert.match(html, /value="m1" checked/);
  const card = await ejs.renderFile(path.join(VIEWS, 'partials', 'time-avatar.ejs'), { ag: agente, podeEditar: true });
  assert.match(card, /av-badge/); assert.match(card, /href="\/time\/alana\/avatar"/);
});

test('Gerente do Bid: próximo passo segue a ordem do time e avisa prazo perto', () => {
  const G = require('../src/agente-gerente');
  const agora = new Date('2026-12-04T12:00:00Z');
  const base = { licitacao_id: 9, data_encerramento: new Date('2026-12-20T12:00:00Z'), gerente: 'Bia', docs_faltando: 0, n_minutas: 0 };
  assert.match(G.situacao(base, agora).proximo.texto, /Gerar o parecer/);
  assert.match(G.situacao({ ...base, parecer_status: 'pronto' }, agora).proximo.quem, /Machado/);
  assert.match(G.situacao({ ...base, parecer_status: 'pronto', mac_status: 'pronto', mac_revisao: 'aguardando' }, agora).proximo.texto, /Aprovar a revisão/);
  const quase = G.situacao({ ...base, parecer_status: 'pronto', mac_status: 'pronto', mac_revisao: 'aprovado', pre_status: 'pronto', pre_revisao: 'aguardando', data_encerramento: new Date('2026-12-06T12:00:00Z') }, agora);
  assert.deepStrictEqual([quase.proximo.texto, quase.proximo.quem, quase.urgente], ['Aprovar a proposta comercial', 'Bia', true]);
  const pronto = G.situacao({ ...base, parecer_status: 'pronto', mac_status: 'pronto', mac_revisao: 'aprovado', pre_status: 'pronto', pre_revisao: 'aprovado', pre_aplicado: true, docs_faltando: 2 }, agora);
  assert.match(pronto.proximo.texto, /documentos/); assert.ok(pronto.alertas.some((a) => /2 documento/.test(a.texto)));
  const fim = G.situacao({ ...base, data_encerramento: new Date('2026-12-01T12:00:00Z') }, agora);
  assert.match(fim.proximo.texto, /resultado/); assert.strictEqual(fim.encerrado, true);
});

test('banco: Gerente do Bid monta o painel e manda um e-mail por dia ao Gestor do Bid, só ativo', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const G = require('../src/agente-gerente');
  const email = require('../src/email');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Bid SA') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name", [c.id, `gadm${s}@x.com`]);
  const { rows: [ger] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Bia', $2, 'x') RETURNING id, name, email", [c.id, `gbia${s}@x.com`]);
  const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento)
    VALUES ($1, '{pncp}', 'Limpeza predial', 'UFMG', now(), now() + interval '2 days') RETURNING id`, [`ger-${s}`]);
  await db.query('INSERT INTO favoritos (company_id, licitacao_id, gerente_id) VALUES ($1, $2, $3)', [c.id, l.id, ger.id]);
  const lista = await G.painel(c.id);
  assert.strictEqual(lista.length, 1);
  assert.strictEqual(lista[0].urgente, true);
  assert.match(lista[0].proximo.texto, /Gerar o parecer/);
  assert.deepStrictEqual(await G.numeros(c.id), { andamento: 1, urgentes: 1, sem_gerente: 0 });
  assert.strictEqual((await G.painel(c.id, { gerenteId: adm.id })).length, 0);
  const enviados = [];
  const orig = email.enviar;
  email.enviar = async (m) => { enviados.push(m); return true; };
  try {
    const manha = new Date(); manha.setUTCHours(13, 0, 0, 0); // 10h em Brasília
    assert.strictEqual((await G.rotinaEmpresa(c.id, { agora: manha })).motivo, 'pausado');
    await T.definirAtivo(c.id, 'gerente', true, adm);
    assert.strictEqual((await G.rotinaEmpresa(c.id, { agora: manha })).emails, 1);
    assert.strictEqual(enviados[0].para, ger.email);
    assert.match(enviados[0].html, /Gerar o parecer/);
    assert.strictEqual((await G.rotinaEmpresa(c.id, { agora: manha })).motivo, 'já enviou hoje');
    const html = await ejs.renderFile(path.join(VIEWS, 'time-gerente.ejs'), { ...base, path: '/time/gerente/painel', agente: (await T.obter(c.id, 'gerente')).agente, lista, filtro: 'todos', meus: 0 });
    assert.match(html, /Gerar o parecer do edital/); assert.match(html, /ger-item urgente/);
  } finally { email.enviar = orig; }
});

test('banco: Jurídico prepara contrarrazões quando vence, recurso com a ata enviada, e só parceiro/admin aprova', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const J = require('../src/agente-juridico');
  const assistente = require('../src/assistente');
  const ejs2 = require('ejs');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Jur SA') RETURNING id");
  const { rows: [adm] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name, role", [c.id, `jadm${s}@x.com`]);
  const { rows: [adv] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Advogada', $2, 'x') RETURNING id, name, role", [c.id, `jadv${s}@x.com`]);
  const nova = async (chave, status) => {
    const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento, valor_estimado)
      VALUES ($1, '{pncp}', 'Suporte de TI', 'TRT', now() - interval '20 days', now() - interval '2 days', 200000) RETURNING id`, [chave]);
    await db.query('INSERT INTO favoritos (company_id, licitacao_id, status) VALUES ($1, $2, $3)', [c.id, l.id, status]);
    return l.id;
  };
  const venceu = await nova(`jur1-${s}`, 'ganhou');
  const perdeu = await nova(`jur2-${s}`, 'perdeu');
  await db.query("INSERT INTO revisoes_machado (company_id, licitacao_id, status, conteudo, revisao) VALUES ($1, $2, 'pronto', $3, 'aprovado')",
    [c.id, venceu, JSON.stringify({ riscos: [], fragilidades: [{ documento: 'Atestado', problema: 'quantidade baixa', ajuste: 'somar atestados', gravidade: 'media' }], estrategia_preco: {} })]);
  const resposta = { titulo: 'Contrarrazões', destinatario: 'Pregoeiro do TRT', resumo: 'Defende a habilitação.', fatos: 'f',
    fundamentos: [{ norma: 'Lei 14.133, art. 165', aplicacao: 'prazo', confianca: 'certo' }, { norma: 'TCU, soma de atestados [acórdão a confirmar]', aplicacao: 'atestados', confianca: 'a_confirmar' }],
    argumentos: [{ titulo: 'Atestados', texto: 'Somam a quantidade.' }], pedidos: ['Negar provimento ao recurso'], prazo: '3 dias úteis', riscos: [], pendencias: ['Anexar o recurso do concorrente'], texto: 'Ilustríssimo Senhor Pregoeiro,\n\n[texto]', base: 'b' };
  const pedidos = [];
  const orig = { criar: assistente.criarMensagem, chave: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'teste';
  assistente.criarMensagem = async (p) => { pedidos.push(p); return { stop_reason: 'end_turn', model: 'teste', content: [{ type: 'text', text: JSON.stringify(resposta) }] }; };
  try {
    // "perdeu" não chama a IA sozinho: aparece na lista pedindo a ata.
    assert.strictEqual((await J.aoResultado(c.id, perdeu, 'perdeu')).ok, false);
    assert.deepStrictEqual((await J.perdidosSemRecurso(c.id)).map((p) => p.id), [perdeu]);
    // Pausado: não prepara.
    await T.definirAtivo(c.id, 'juridico', false, adm);
    assert.strictEqual((await J.aoResultado(c.id, venceu, 'ganhou')).motivo, 'pausado');
    await T.definirAtivo(c.id, 'juridico', true, adm);
    const r = await J.aoResultado(c.id, venceu, 'ganhou');
    assert.ok(r.ok); await r.pronto;
    assert.match(pedidos[0].messages[0].content.at(-1).text, /somar atestados/); // usa as fragilidades do Machado
    assert.match(pedidos[0].messages[0].content.at(-1).text, /Contrarrazões/);
    assert.strictEqual((await J.aoResultado(c.id, venceu, 'ganhou')).motivo, 'já existe');
    // Recurso com a ata em PDF enviada pela equipe.
    const rec = await J.iniciar(c.id, perdeu, 'recurso', { contexto: 'Vencedora 45% abaixo do estimado', arquivo: { nome: 'ata.pdf', buffer: Buffer.from('%PDF-1.4 ata') }, user: adv });
    await rec.pronto;
    const doc = pedidos[1].messages[0].content;
    assert.strictEqual(doc[0].type, 'document'); assert.match(doc[0].title, /ata\.pdf/);
    assert.match(doc.at(-1).text, /45% abaixo/);
    assert.deepStrictEqual(await J.perdidosSemRecurso(c.id), []);
    // Aprovação: sem parceiro, só o admin; com a advogada como parceira, ela também.
    assert.strictEqual(await J.podeAprovar(c.id, adv), false);
    await T.definirParceiro(c.id, 'juridico', adv.id, adm);
    assert.strictEqual(await J.podeAprovar(c.id, adv), true);
    assert.strictEqual((await J.decidir(c.id, rec.id, 'ajustar', '', adv)).ok, false);
    const aj = await J.decidir(c.id, rec.id, 'ajustar', 'Foque na inexequibilidade', adv);
    await aj.pronto;
    assert.match(pedidos[2].messages[0].content.at(-1).text, /Foque na inexequibilidade/);
    assert.strictEqual(pedidos[2].messages[0].content[0].type, 'document'); // a ata continua junto
    assert.strictEqual((await J.decidir(c.id, rec.id, 'aprovado', null, adv)).ok, true);
    const min = await J.obter(c.id, rec.id);
    assert.deepStrictEqual([min.versao, min.revisao, min.contexto], [2, 'aprovado', 'Vencedora 45% abaixo do estimado']);
    const n = await J.numeros(c.id);
    assert.deepStrictEqual([n.aguardando, n.aprovadas, n.perdidos], [1, 1, 0]);
    const word = J.documentoWord({ orgao_nome: 'TRT' }, min.conteudo);
    assert.match(word, /Conferir: TCU, soma de atestados/); assert.match(word, /Anexar o recurso/);
    // Telas
    const fmt2 = require('../src/format');
    const b = { user: { name: 'Adm', company_name: 'Jur SA', role: 'admin' }, csrf: 't', flash: [], path: '/time/juridico', ...fmt2 };
    const l = { id: perdeu, objeto: 'Suporte de TI', orgao_nome: 'TRT', numero: '1/2026', data_encerramento: new Date() };
    const h1 = await ejs2.renderFile(path.join(VIEWS, 'time-juridico-minuta.ejs'), { ...b, l, min, TIPOS: J.TIPOS, pode: true });
    assert.match(h1, /a confirmar/); assert.match(h1, /Baixar minuta \(Word\)/);
    const { agente } = await T.obter(c.id, 'juridico');
    const h2 = await ejs2.renderFile(path.join(VIEWS, 'time-juridico.ejs'), { ...b, agente, lista: await J.listar(c.id, 'aprovado'), perdidos: [{ id: 1, objeto: 'x', orgao_nome: 'y', updated_at: new Date() }], filtro: 'aprovado', FILTROS: { aguardando: 'A', aprovado: 'B', andamento: 'C' }, TIPOS: J.TIPOS, contagem: {}, iaLigada: true });
    assert.match(h2, /Recurso administrativo/); assert.match(h2, /Preparar recurso/);
    const h3 = await ejs2.renderFile(path.join(VIEWS, 'time-juridico-nova.ejs'), { ...b, l: { ...l, status_fav: 'perdeu' }, TIPOS: J.TIPOS, sugerido: 'recurso', existentes: await J.doEdital(c.id, perdeu), iaLigada: true, MAX_DOC_MB: 20 });
    assert.match(h3, /value="recurso" checked/); assert.match(h3, /enctype="multipart\/form-data"/);
  } finally {
    assistente.criarMensagem = orig.criar;
    if (orig.chave === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = orig.chave;
  }
  await db.pool.end();
});
