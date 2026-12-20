'use strict';
// Painel de acerto da seleção e revisão semanal do catálogo sem depender de o catálogo já existir (dez/2026).
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'teste';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ejs = require('ejs');
const acerto = require('../src/acerto');
const catIA = require('../src/catalogo-inteligente');

test('acerto: regra a partir do motivo gravado', () => {
  const casos = [
    ['⭐ 5+: palavra especial "SAP" com produto/serviço confirmado.', 5, 'especial'],
    ['Nota 5: combinação "desenvolvimento & software" encontrada no texto do edital.', 5, 'combinacao'],
    ['O objeto cita 2 produtos/serviços do CNPJ: "data lake", "ciência de dados".', 5, 'dois'],
    ['O objeto cita o produto/serviço "manutenção de software" por completo.', 5, 'expressao'],
    ['O objeto cita o produto/serviço "notebook".', 4, 'produto'],
    ['O objeto cita parte de "consultoria tecnologia informação".', 3, 'parte'],
    ['A ser verificado. O objeto cita "x".', 1, 'verificar'],
    [null, 1, 'nenhuma'],
  ];
  for (const [m, n, r] of casos) assert.strictEqual(acerto.regraDe(m, n), r, m);
});

test('acerto: tela', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/acerto.ejs'), {
    dias: 30, user: { id: 1, role: 'admin', name: 'A', company_name: 'X' }, csrf: 't', flash: [], path: '/empresa/perfil/acerto', ...require('../src/format'),
    cnpjs: [{ id: 1, nome: 'KRON', nota5: { acompanhados: 2, irrelevantes: 6, acerto: 25 },
      regras: [{ regra: 'combinacao', rotulo: 'Combinação de palavras', acompanhados: 1, irrelevantes: 5, acerto: 17 }],
      perdidos: [{ licitacao_id: 9, objeto: 'Governança de TI', status: 'em_analise', nota: null }] }],
  });
  assert.match(html, /Combinação de palavras/);
  assert.match(html, /17%/);
  assert.match(html, /Governança de TI/);
});

test('banco: painel de acerto e revisão com catálogo vazio', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  const assistente = require('../src/assistente');
  await db.migrate();
  const { rows: [c] } = await db.query("INSERT INTO companies (name) VALUES ('Acerto Teste') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, 'Ana', $2, 'x', 'admin') RETURNING *", [c.id, `ana${Date.now()}@t.br`]);
  const { rows: [e] } = await db.query(
    `INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social, cnaes, atualizado_em, consulta_ok)
     VALUES ($1, $2, 'KRON LTDA', '[{"codigo":"6201501","descricao":"Desenvolvimento de programas de computador sob encomenda"}]', now(), true) RETURNING id`, [c.id, `${Date.now()}`.slice(-14).padStart(14, '7')]);
  const lic = async (objeto) => (await db.query('INSERT INTO licitacoes (chave, objeto, updated_at) VALUES ($1, $2, now()) RETURNING id', [`a-${Date.now()}-${Math.random()}`, objeto])).rows[0].id;
  const l1 = await lic('Subscrições do Software SUSE');
  const l2 = await lic('Desenvolvimento de software sob demanda');
  const l3 = await lic('Serviços de governança de TI');
  await db.query(`INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, user_id, objeto, nota_anterior, motivo_anterior, motivo_tipo, comentario)
                  VALUES ($1, $2, $3, $4, 'Subscrições do Software SUSE', 5, 'Nota 5: combinação "desenvolvimento & software" encontrada no texto do edital.', 'nao_fornece', 'não vendemos subscrição')`, [c.id, e.id, l1, u.id]);
  await db.query("INSERT INTO favoritos (company_id, licitacao_id, status, cnpj_id) VALUES ($1, $2, 'vai_participar', $3), ($1, $4, 'em_analise', $3)", [c.id, l2, e.id, l3]);
  await db.query(`INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo)
                  VALUES ($1, $2, $3, 5, '{}', 'Nota 5: combinação "desenvolvimento & software" encontrada no texto do edital.')`, [l2, e.id, c.id]);

  const p = await acerto.painel(c.id, { dias: 30 });
  const k = p.cnpjs.find((x) => x.id === e.id);
  const comb = k.regras.find((r) => r.regra === 'combinacao');
  assert.deepStrictEqual([comb.acompanhados, comb.irrelevantes, comb.acerto], [1, 1, 50]);
  assert.deepStrictEqual(k.nota5, { acompanhados: 1, irrelevantes: 1, acerto: 50 });
  assert.deepStrictEqual(k.perdidos.map((x) => x.objeto), ['Serviços de governança de TI']);
  // Usuário sem o CNPJ habilitado não vê nada.
  assert.strictEqual((await acerto.painel(c.id, { cnpjIds: [] })).cnpjs.length, 0);

  // Revisão com catálogo vazio: roda mesmo assim, pede a geração do catálogo e aceita "produtos_perfil".
  const pedidos = [];
  const resp = (obj) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }] });
  assistente._definirCliente({ beta: { messages: { create: async (req) => {
    pedidos.push(req);
    if (req.system === catIA.SISTEMA) return resp({ resumo: 'ok', itens: [{ nome: 'fábrica de software', tipo: 'servico', sinonimos: [], origem: 'cnae', evidencia: '' }] });
    return resp({ resumo: 'Falta governança.', ajustes: [
      { acao: 'produtos_perfil', cnpj_id: e.id, item_id: 0, nome: '', termos: ['governança de TI'], motivo: '1 acompanhado sem nota.' },
    ] });
  } } } });
  const rev = await catIA.revisarCatalogo(c.id, { dias: 7 });
  assert.ifError(rev.erro);
  assert.ok(!rev.semCatalogo);
  assert.deepStrictEqual(rev.catalogoGerado, [e.id]);
  assert.strictEqual(rev.sugestoes.length, 1);
  const textoRevisao = pedidos.find((x) => x.system !== catIA.SISTEMA).messages[0].content[0].text;
  assert.match(textoRevisao, /Catálogo: vazio/);
  assert.match(textoRevisao, /comentário: "não vendemos subscrição"/);
  const aplicar = require('../src/assistente/aplicar');
  assert.ok((await aplicar.decidir(rev.sugestoes[0].id, { id: u.id, company_id: c.id, role: 'admin', name: 'Ana' }, true)).ok);
  const { rows: [depois] } = await db.query('SELECT palavras_chave FROM empresa_cnpjs WHERE id = $1', [e.id]);
  assert.ok(depois.palavras_chave.includes('governança de TI'));
  // O catálogo gerado em segundo plano aparece.
  for (let i = 0; i < 50; i++) {
    const { rows } = await db.query('SELECT nome FROM catalogo_itens WHERE cnpj_id = $1', [e.id]);
    if (rows.length) { assert.deepStrictEqual(rows.map((r) => r.nome), ['fábrica de software']); break; }
    await new Promise((ok) => setTimeout(ok, 50));
    assert.ok(i < 49, 'catálogo não foi gerado');
  }
  await db.end?.();
});
