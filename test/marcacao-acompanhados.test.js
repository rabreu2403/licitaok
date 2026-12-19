'use strict';
// "Não tem relevância": motivo obrigatório e comentário que vira sugestão da IA na hora; editais acompanhados
// ensinam o perfil (parecido sobe +1 ou vai para "A verificar"). Testes de banco rodam só com TEST_DATABASE_URL.
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'teste';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const aderencia = require('../src/aderencia');

const GOV_A = 'Contratação de empresa especializada para prestação continuada de serviços técnicos de apoio à governança, sustentação e evolução de tecnologia da informação e comunicação do IGEPP';
const GOV_B = 'Prestação de serviços de apoio técnico especializado à governança e gestão estratégica de tecnologia da informação e comunicação, em regime de dedicação exclusiva';
const acomp = (objeto, status = 'em_analise', id = 1) => ({ licitacaoId: id, status, titulo: objeto.slice(0, 90), objeto, radicais: aderencia.radicais(objeto) });
const base = { palavras: ['fábrica de software'], excluir: [], ufs: [], especiais: [], combinacoes: [] };

test('acompanhado parecido: sem produto confirmado vai para "A verificar"; com produto, +1', () => {
  const r = aderencia.calcularNota({ id: 2, objeto: GOV_B }, { ...base, acompanhados: [acomp(GOV_A)] });
  assert.strictEqual(r.verificar, true);
  assert.strictEqual(r.nota, 1);
  assert.match(r.motivo, /^A ser verificado: parecido com o edital acompanhado ".*" \(em análise\)/);
  assert.deepStrictEqual(r.catalogo, [`Acompanhado: ${GOV_A.slice(0, 90)}`]);
  // Com produto confirmado de uma palavra (nota 4), sobe para 5.
  const P = { ...base, palavras: ['governança'], acompanhados: [acomp(GOV_A, 'vai_participar')] };
  const r2 = aderencia.calcularNota({ id: 2, objeto: GOV_B }, P);
  assert.strictEqual(r2.nota, 5);
  assert.match(r2.motivo, /Nota \+1: parecido com o edital acompanhado .*\(vai participar\)/);
  // O próprio edital não conta, e um edital de outro assunto também não.
  assert.strictEqual(aderencia.calcularNota({ id: 1, objeto: GOV_A }, { ...base, acompanhados: [acomp(GOV_A)] }).verificar, false);
  assert.strictEqual(aderencia.calcularNota({ id: 3, objeto: 'Aquisição de merenda escolar e gêneros alimentícios' }, { ...base, acompanhados: [acomp(GOV_A)] }).verificar, false);
  // Nunca baixa a nota: parecido com marcado como sem relevância continua com nota 1 (vem antes).
  const rej = { ...base, acompanhados: [acomp(GOV_A)], rejeitados: [{ objeto: GOV_B, radicais: aderencia.radicais(GOV_B) }] };
  assert.strictEqual(aderencia.calcularNota({ id: 2, objeto: GOV_B }, rej).verificar, false);
  // Entra na assinatura (novo acompanhado recalcula as notas).
  assert.notStrictEqual(aderencia.assinatura({ ...base, acompanhados: [] }), aderencia.assinatura({ ...base, acompanhados: [acomp(GOV_A)] }));
});

test('acerto: regra "parecido com acompanhado"', () => {
  assert.strictEqual(require('../src/acerto').regraDe('A ser verificado: parecido com o edital acompanhado "x" (em análise), mas sem produto', 1), 'acompanhado');
});

test('banco: marcação exige motivo, comentário vira sugestão e acompanhados entram no perfil', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const express = require('express');
  const session = require('express-session');
  const db = require('../src/db');
  const fmt = require('../src/format');
  const { flashLocals } = require('../src/middleware');
  const assistente = require('../src/assistente');
  await db.migrate();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_chave) VALUES ('Marca Teste', '{fábrica de software}') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Bia', $2, 'x', 'admin') RETURNING *", [c.id, `bia${Date.now()}@t.br`]);
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social) VALUES ($1, $2, 'KRON TESTE') RETURNING id", [c.id, `${Date.now()}`.slice(-14)]);
  const lic = async (objeto) => (await db.query("INSERT INTO licitacoes (chave, fontes, objeto, data_publicacao) VALUES ($1, '{pncp}', $2, now()) RETURNING id", [`m-${Date.now()}-${Math.random()}`, objeto])).rows[0].id;
  const l1 = await lic('Locação de impressoras multifuncionais com fábrica de software embarcada');
  const lg = await lic(GOV_A);
  await db.query("INSERT INTO favoritos (company_id, licitacao_id, status, cnpj_id) VALUES ($1, $2, 'em_analise', $3)", [c.id, lg, e.id]);
  const [p] = await aderencia.carregarPerfis(c.id);
  assert.deepStrictEqual(p.perfil.acompanhados.map((k) => [String(k.licitacaoId), k.status]), [[String(lg), 'em_analise']]);

  const pedidos = [];
  assistente._definirCliente({ beta: { messages: { create: async (req) => {
    pedidos.push(req);
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ajustes: [
      { acao: 'palavras_excluidas', cnpj_id: 0, termos: ['locação de impressoras'], motivo: 'A empresa não faz locação.' },
      { acao: 'termos_fracos', cnpj_id: 999999, termos: ['x'], motivo: 'id inválido' },
    ] }) }] };
  } } } });

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use(session({ secret: 'teste', resave: false, saveUninitialized: true }));
  app.use((req, res, next) => {
    Object.assign(res.locals, fmt, { csrf: 't' });
    req.user = { id: u.id, name: 'Bia', role: 'admin', company_id: c.id, company_name: 'Marca Teste' };
    res.locals.user = req.user; res.locals.path = req.path;
    next();
  });
  app.use(flashLocals);
  app.use(require('../src/routes/licitacoes'));
  let erro = null;
  app.use((err, req, res, next) => { erro = err; res.status(500).send(String(err && err.stack)); }); // eslint-disable-line no-unused-vars
  const servidor = app.listen(0);
  try {
    const url = `http://127.0.0.1:${servidor.address().port}`;
    const post = (corpo) => fetch(`${url}/licitacoes/${l1}/irrelevante`, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(corpo).toString() });
    // Sem motivo: volta para a tela, nada gravado.
    let r = await post({ cnpj: String(e.id), comentario: 'não fazemos locação' });
    assert.strictEqual(r.status, 302, erro && erro.stack);
    assert.strictEqual(r.headers.get('location'), `/licitacoes/${l1}/irrelevante`);
    assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM irrelevantes WHERE licitacao_id = $1', [l1])).rows[0].n, 0);
    // Com motivo e comentário: grava e leva às sugestões da IA.
    r = await post({ cnpj: String(e.id), motivo_tipo: 'nao_fornece', comentario: 'não fazemos locação' });
    assert.strictEqual(r.status, 302, erro && erro.stack);
    const destino = r.headers.get('location');
    assert.match(destino, new RegExp(`^/licitacoes/${l1}/irrelevante/sugestoes\\?ids=\\d+$`));
    assert.match(pedidos[0].messages[0].content[0].text, /Comentário da equipe: "não fazemos locação"/);
    assert.strictEqual(pedidos[0].model, require('../src/ia-modelos').HAIKU);
    const { rows: sug } = await db.query("SELECT * FROM perfil_sugestoes WHERE company_id = $1 AND origem = 'marcacao'", [c.id]);
    assert.strictEqual(sug.length, 1);
    assert.match(sug[0].descricao, /locação de impressoras/);
    const tela = await (await fetch(url + destino)).text();
    assert.match(tela, /A IA sugere estes ajustes/);
    assert.match(tela, new RegExp(`/empresa/assistente/sugestoes/${sug[0].id}/aceitar`));
  } finally { servidor.close(); }
});
