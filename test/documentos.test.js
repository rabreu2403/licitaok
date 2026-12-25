'use strict';
// Menu Documentos: certidões (vencimento, pedido de renovação) e atestados (nota do perfil e conferência com o edital).
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
delete process.env.VOYAGE_API_KEY;
const aderencia = require('../src/aderencia');
const pular = { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' };
const iso = (d) => new Date(Date.now() - 3 * 3600_000 + d * 86400000).toISOString().slice(0, 10); // dia de Brasília
const pdf = { nome: 'c.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4 teste') };

test('atestado parecido soma: +1 com produto confirmado, "A verificar" sem, e nunca baixa a nota', () => {
  const objeto = 'Sustentação de sistemas legados em COBOL para folha de pagamento';
  const casos = [{ titulo: 'Cemig', ano: 2024, objeto, termos: [], tipo: 'atestado', radicais: aderencia.radicais(objeto) }];
  const ed = { objeto: 'Serviços de sustentação de sistemas legados COBOL da folha de pagamento' };
  const r = aderencia.calcularNota(ed, { palavras: ['notebook'], especiais: [], casos });
  assert.strictEqual(r.verificar, true);
  assert.match(r.motivo, /atestado de capacidade técnica de "Cemig" \(2024\)/);
  assert.deepStrictEqual(r.catalogo, ['Atestado: Cemig']);
  const sem = aderencia.calcularNota(ed, { palavras: ['COBOL'], especiais: [], casos: [] });
  const com = aderencia.calcularNota(ed, { palavras: ['COBOL'], especiais: [], casos });
  assert.strictEqual(com.nota, Math.min(5, sem.nota + 1));
  const outro = { objeto: 'Aquisição de merenda escolar' };
  assert.strictEqual(aderencia.calcularNota(outro, { palavras: ['COBOL'], especiais: [], casos }).nota, 1);
});

test('data sem fuso: o vencimento mostrado é o dia gravado', () => {
  assert.strictEqual(require('../src/format').dataSimples('2026-12-31'), '31/12/2026');
});

async function empresa(db, nome) {
  await db.migrate();
  const s = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;
  const { rows: [c] } = await db.query('INSERT INTO companies (name) VALUES ($1) RETURNING id', [nome]);
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Adm', $2, 'x', 'admin') RETURNING id, name, email, role, company_id", [c.id, `doc${s}@x.com`]);
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social, palavras_chave) VALUES ($1, '11222333000181', 'Docs SA', '{notebook}') RETURNING id", [c.id]);
  return { c, u, e, s };
}

test('banco: certidões pedem renovação só quando não são automáticas, no prazo e uma vez por semana', pular, async () => {
  const db = require('../src/db');
  const Cert = require('../src/certidoes');
  const V = require('../src/agente-vinicius');
  const email = require('../src/email');
  const { c, u, e } = await empresa(db, 'Certidões <b>');
  const nova = (x) => Cert.criar(c.id, { cnpjId: e.id, ...x }, u);
  await assert.rejects(nova({ tipo: 'fgts' }), /vencimento/);
  await assert.rejects(nova({ tipo: 'outra_certidao', validade: iso(3) }), /nome/);
  await assert.rejects(nova({ tipo: 'balanco', validade: iso(3) }), /tipo/);
  const fgts = await nova({ tipo: 'fgts', validade: iso(10), descricao: 'site da Caixa', arquivo: pdf });
  await nova({ tipo: 'cndt', validade: iso(5), automatica: true, arquivo: pdf });
  await nova({ tipo: 'estadual', validade: iso(60) });
  const outra = await nova({ tipo: 'outra_certidao', nome: 'Certidão do CREA', validade: iso(-2) });
  await nova({ tipo: 'outra_certidao', nome: 'Certidão do TCU', validade: iso(200) });
  assert.deepStrictEqual((await Cert.listar(c.id)).map((d) => [d.nome, d.situacao, d.dias]), [
    ['Certidão do CREA', 'vencida', -2], ['Certidão negativa de débitos trabalhistas (CNDT)', 'renovar', 5],
    ['Certificado de regularidade do FGTS (CRF)', 'renovar', 10], ['Certidão da Fazenda Estadual', 'em_dia', 60], ['Certidão do TCU', 'em_dia', 200]]);
  // Mesmo cofre do Vinicius: sem arquivo não serve para o edital, e "outras" mostra a pior situação.
  const cof = await V.cofre(c.id);
  const itens = V.itensDoChecklist({ cnpj_id: e.id, conteudo: { exigencias: [{ descricao: 'CRF do FGTS' }, { descricao: 'Regularidade com a Fazenda Estadual' }] } }, cof, null).itens;
  assert.deepStrictEqual(itens.map((i) => i.situacao), ['ok', 'faltando']);
  assert.strictEqual(cof.cnpjs[0].tipos.find((t) => t.tipo === 'outra_certidao').situacao, 'vencido');
  assert.strictEqual(await V.conteudo(c.id, outra), null);

  const enviados = [];
  const orig = email.enviar;
  let ok = true;
  email.enviar = async (m) => { enviados.push(m); return ok ? { ok: true, status: 'enviado' } : { ok: false, status: 'erro' }; };
  try {
    assert.strictEqual((await Cert.pedirRenovacao(c.id)).motivo, 'sem_responsavel');
    await assert.rejects(Cert.salvarConfig(c.id, { dias_antes: 15, nome: 'Bia', email: '' }), /nome e o e-mail/);
    await assert.rejects(Cert.salvarConfig(c.id, { dias_antes: 0, nome: 'Bia', email: 'bia@x.com' }), /dias/);
    await Cert.salvarConfig(c.id, { dias_antes: '7', nome: 'Bia', email: 'bia@x.com' });
    ok = false;
    assert.strictEqual((await Cert.pedirRenovacao(c.id)).motivo, 'email'); // falhou: tenta de novo no dia seguinte
    assert.strictEqual((await Cert.pedirRenovacao(c.id)).motivo, 'nada');
    await db.query("UPDATE documentos_empresa SET renovacao_pedida_em = renovacao_pedida_em - interval '1 day' WHERE company_id = $1", [c.id]);
    ok = true; enviados.length = 0;
    assert.strictEqual((await Cert.pedirRenovacao(c.id)).pedidos, 1); // só a vencida: FGTS fora dos 7 dias e CNDT automática
    assert.strictEqual(enviados[0].para, 'bia@x.com');
    assert.match(enviados[0].assunto, /Certidão do CREA \(venceu há 2 dia/);
    assert.match(enviados[0].html, /Certidões &lt;b&gt;/);
    await Cert.salvarConfig(c.id, { dias_antes: 15, nome: 'Bia', email: 'bia@x.com' });
    assert.strictEqual((await Cert.pedirRenovacao(c.id)).pedidos, 1); // agora o FGTS entrou no prazo
    assert.strictEqual((await Cert.pedirRenovacao(c.id)).pedidos, 0); // não repete em 7 dias
    assert.strictEqual((await Cert.pedirRenovacao(c.id, { id: fgts, user: u })).pedidos, 1); // pedido manual vale sempre
    assert.strictEqual((await Cert.pedirRenovacao(c.id + 1e6, { id: fgts })).pedidos, 0);
    assert.strictEqual(await Cert.rodada({ agora: new Date('2026-12-04T10:00:00Z') }), 0); // antes das 8h
    // Com responsável definido, o Vinicius não pede a mesma certidão de novo.
    const T = require('../src/time-licitacao');
    await T.definirAtivo(c.id, 'vinicius', true, u);
    enviados.length = 0;
    assert.strictEqual((await V.rotinaEmpresa(c.id, { agora: new Date('2026-12-04T15:00:00Z') })).pedidos, 0);
  } finally { email.enviar = orig; }

  // Renovar: herda nome, descrição e emissão automática, zera o pedido e não mexe nas outras "outras certidões".
  const r = await Cert.renovar(c.id, outra, { validade: iso(90), arquivo: pdf }, u);
  const lista = await Cert.listar(c.id);
  assert.strictEqual(lista.length, 5);
  assert.strictEqual(lista.find((d) => d.id === r).nome, 'Certidão do CREA');
  assert.strictEqual(lista.find((d) => d.id === r).renovacao_pedida_para, null);
  assert.strictEqual(await Cert.obter(c.id, outra), null);
  // Versão nova pela tela do Vinicius também mantém a descrição e a emissão automática.
  await V.guardar(c.id, { cnpjId: e.id, tipo: 'cndt', validade: iso(100), arquivo: pdf }, u);
  assert.strictEqual((await Cert.listar(c.id)).find((d) => d.tipo === 'cndt').emissao_automatica, true);
  await Cert.editar(c.id, fgts, { nome: 'CRF', validade: iso(40), automatica: false });
  const ed = (await Cert.listar(c.id)).find((d) => d.id === fgts);
  assert.deepStrictEqual([ed.nome, ed.descricao, ed.renovacao_pedida_em], ['CRF', null, null]);
});

test('banco: atestado entra na nota do CNPJ e a IA confere com as exigências do edital', pular, async () => {
  const db = require('../src/db');
  const At = require('../src/atestados');
  const assistente = require('../src/assistente');
  const { c, u, e, s } = await empresa(db, 'Atestados');
  const { rows: [l] } = await db.query(`INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento)
    VALUES ($1, '{pncp}', 'Sustentação de sistemas legados em COBOL', 'TRT', now(), now() + interval '9 days') RETURNING id, objeto`, [`doc-${s}`]);
  await db.query('INSERT INTO favoritos (company_id, licitacao_id, cnpj_id) VALUES ($1, $2, $3)', [c.id, l.id, e.id]);
  await assert.rejects(At.criar(u, { cnpjId: e.id, cliente: 'Cemig', objeto: 'x' }), /data de emissão/);
  const chaveAntes = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'x';
  const orig = assistente.criarMensagem;
  let pedido;
  assistente.criarMensagem = async () => { throw new Error('IA fora do ar'); }; // a leitura automática do PDF não sai para a rede
  try {
    assert.match((await At.verificar(u, l.id)).erro, /parecer/);
    await db.query("INSERT INTO pareceres_ia (company_id, licitacao_id, status, conteudo) VALUES ($1, $2, 'pronto', $3)", [c.id, l.id,
      JSON.stringify({ exigencias: [{ tipo: 'tecnica', descricao: 'Atestado de 5.000 horas de sustentação', onde: 'TR 8' }, { tipo: 'fiscal', descricao: 'FGTS' }], itens_tecnicos: [] })]);
    assert.match((await At.verificar(u, l.id)).erro, /não tem atestados/);
    const id = await At.criar(u, { cnpjId: e.id, cliente: 'Cemig', objeto: 'Sustentação de sistemas legados COBOL', emitido_em: '2025-03-31', termos: 'sustentação de sistemas', arquivo: pdf });
    await aderencia.pontuar({ companyId: c.id });
    const { rows: [p] } = await db.query('SELECT pontuado_assinatura FROM empresa_cnpjs WHERE id = $1', [e.id]);
    assert.ok(p.pontuado_assinatura);
    const perfil = (await aderencia.carregarPerfis(c.id))[0].perfil;
    assert.deepStrictEqual(perfil.casos.map((k) => [k.titulo, k.ano, k.tipo]), [['Cemig', 2025, 'atestado']]);
    const lic = { licitacao_id: l.id, objeto: l.objeto, cnpj_id: e.id };
    assert.strictEqual((await At.paraEdital(c.id, lic)).lista[0].parecido, true);
    assistente.criarMensagem = async (x) => { pedido = x; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ conclusao: 'parcial', resumo: 'ok', providencias: ['pedir horas'],
      exigencias: [{ exigencia: '5.000 h', onde: 'TR 8', atestados: [id, 999999], justificativa: 'j', situacao: 'parcial' }] }) }] }; };
    const r = await At.verificar(u, l.id);
    await r.pronto;
    const d = await At.paraEdital(c.id, lic);
    assert.strictEqual(d.verificacao.status, 'pronto');
    assert.deepStrictEqual(d.verificacao.conteudo.exigencias[0].atestados, [id]); // atestado inventado é descartado
    assert.strictEqual(d.mudou, false);
    const texto = pedido.messages[0].content.at(-1).text;
    assert.match(texto, /5\.000 horas/); assert.doesNotMatch(texto, /FGTS/);
    assert.strictEqual(pedido.messages[0].content[0].type, 'document');
    await At.editar(u, id, { cliente: 'Cemig GT', objeto: 'Sustentação de sistemas legados COBOL', emitido_em: '2025-03-31' });
    assert.strictEqual((await At.paraEdital(c.id, lic)).mudou, true);
    assert.strictEqual(await At.arquivar(u, id), true);
    assert.deepStrictEqual((await aderencia.carregarPerfis(c.id))[0].perfil.casos, []);
    await aderencia.pontuar({ companyId: c.id }); // espera a fila de recálculo
  } finally { assistente.criarMensagem = orig; if (chaveAntes === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = chaveAntes; }
});

test('banco: atestado enviado pelo Catálogo Inteligente é um cadastro só: a IA preenche o que falta e sugere os serviços', pular, async () => {
  const db = require('../src/db');
  const At = require('../src/atestados');
  const L = require('../src/atestado-leitura');
  const assistente = require('../src/assistente');
  const { c, u, e } = await empresa(db, 'Leitura');
  const chaveAntes = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'x';
  const orig = assistente.criarMensagem;
  let resposta = { e_atestado: true, quantos: 2, cliente: 'Prefeitura X', objeto: 'Manutenção de no-breaks em 12 escolas', emitido_em: '2025-02-31', termos: ['manutenção de no-break', 'serviços'],
    itens: [{ nome: 'manutenção de no-break', tipo: 'servico', sinonimos: ['UPS'], origem: 'documento', evidencia: 'executou a manutenção' }] };
  assistente.criarMensagem = async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(resposta) }] });
  const lido = async (id) => { for (let i = 0; i < 80; i++) { const d = await At.obter(c.id, id); if (d.leitura_status !== 'lendo') return d; await new Promise((ok) => setTimeout(ok, 25)); } throw new Error('não terminou'); };
  const arq = (b) => ({ originalname: 'atestado.pdf', buffer: Buffer.from(b), size: b.length });
  try {
    assert.strictEqual((await L.enviar(u, e.id, { arquivo: arq('não é pdf') })).ok, false);
    assert.strictEqual((await L.enviar(u, e.id, {})).ok, false);
    const r = await L.enviar(u, e.id, { titulo: '', arquivo: arq('%PDF-1.4 x') });
    const d = await lido(r.id);
    assert.deepStrictEqual([d.leitura_status, d.cliente, d.objeto, d.emitido_em, d.termos, d.incompleto], ['lido', 'Prefeitura X', 'Manutenção de no-breaks em 12 escolas', null, ['manutenção de no-break'], false]);
    assert.match(d.leitura_msg, /1 item novo.*data de emissão.*2 atestados/);
    const { rows: itens } = await db.query('SELECT nome, status, origem FROM catalogo_itens WHERE cnpj_id = $1', [e.id]);
    assert.deepStrictEqual(itens, [{ nome: 'manutenção de no-break', status: 'sugerido', origem: 'documento' }]);
    assert.strictEqual((await aderencia.carregarPerfis(c.id))[0].perfil.casos.length, 1); // conta uma vez só
    // Por Documentos, o que a pessoa escreveu não é trocado pela IA; ler de novo não duplica item.
    const id2 = await At.criar(u, { cnpjId: e.id, cliente: 'Escrito à mão', arquivo: pdf });
    const d2 = await lido(id2);
    assert.deepStrictEqual([d2.cliente, d2.objeto], ['Escrito à mão', 'Manutenção de no-breaks em 12 escolas']);
    assert.match(d2.leitura_msg, /0 itens novos/);
    await assert.rejects(At.criar(u, { cnpjId: e.id, cliente: 'Sem arquivo' }), /objeto/);
    resposta = { ...resposta, e_atestado: false };
    assert.strictEqual(await L.iniciar(r.id), true);
    assert.strictEqual((await lido(r.id)).leitura_status, 'erro');
    await aderencia.pontuar({ companyId: c.id });
  } finally { assistente.criarMensagem = orig; if (chaveAntes === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = chaveAntes; }
});
