'use strict';
// Perfil do licitante (24/12/2026): quem não quer Administração Direta não recebe prefeitura, nem pelo filtro por
// significado ("Fiquei na dúvida"), nem quando a fonte não informa o CNPJ do órgão.
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
delete process.env.VOYAGE_API_KEY;

test('banco: prefeitura fora de "Fiquei na dúvida" e com nota 1 para quem não quer Direta', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async (t) => {
  const db = require('../src/db');
  t.after(() => db.pool.end());
  await db.migrate();
  const aderencia = require('../src/aderencia');
  const { contarDuvida } = require('../src/routes/licitacoes');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, licitante_administracoes) VALUES ('Perfil', '{Indireta}') RETURNING id");
  const { rows: [k] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social, palavras_chave) VALUES ($1, $2, 'X', '{desenvolvimento de software}') RETURNING id", [c.id, `${s}1`.slice(-14)]);
  const cnpjs = { Direta: `${s}2`.slice(-14), Indireta: `${s}3`.slice(-14) };
  for (const [adm, cnpj] of Object.entries(cnpjs)) await db.query("INSERT INTO orgaos (cnpj, nome, administracao) VALUES ($1, 'Órgão', $2)", [cnpj, adm]);
  const nova = async (objeto, nome, cnpj, i) => String((await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, orgao_cnpj, data_publicacao, data_encerramento)
     VALUES ($1, '{pncp}', $2, $3, $4, now(), now() + interval '10 days') RETURNING id`, [`lp-${s}-${i}`, objeto, nome, cnpj])).rows[0].id);
  const casos = [ // nome, cnpj, deve aparecer
    ['MUNICIPIO DE CAMPO LARGO', cnpjs.Direta, false],
    ['AUTARQUIA X', cnpjs.Indireta, true],
    ['Prefeitura Municipal de Linhares', null, false],
    ['CÂMARA MUNICIPAL DE ICONHA', null, false],
    ['Município de Orleans', null, false],
    ['Fundo Municipal de Saúde de Iúna', null, false],
    ['Companhia de Águas do Município de Teste', null, true], // nome não diz: não penaliza
    ['Consórcio Intermunicipal de Saneamento do Município de Orleans', null, true],
  ];

  // Filtro por significado.
  for (const [i, x] of casos.entries()) {
    x.sem = await nova(`Assunto variado ${i}`, x[0], x[1], `s${i}`);
    await db.query("INSERT INTO aderencias_semantica (licitacao_id, cnpj_id, company_id, semelhanca, contraria, parecido) VALUES ($1, $2, $3, 0.8, 0.1, 'y')", [x.sem, k.id, c.id]);
  }
  const { rows } = await db.query(
    `SELECT l.id FROM aderencias_semantica s JOIN licitacoes l ON l.id = s.licitacao_id WHERE s.company_id = $1 AND ${require('../src/licitante').dentroDoPerfilSql('$1')}`, [c.id]);
  assert.deepEqual(rows.map((r) => String(r.id)).sort(), casos.filter((x) => x[2]).map((x) => x.sem).sort());
  assert.equal(await contarDuvida(c.id), 3);
  assert.equal((await require('../src/semantica').situacao(c.id)).cnpjs[0].apontados_abertos, 3);

  // Nota do perfil.
  for (const [i, x] of casos.entries()) x.nota = await nova('Contratação de desenvolvimento de software', x[0], x[1], `n${i}`);
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  for (const x of casos) {
    const { rows: [a] } = await db.query('SELECT nota FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = $2', [k.id, x.nota]);
    assert.equal(!!a, x[2], x[0]);
    const tela = (await aderencia.explicar(c.id, x.nota)).get(k.id);
    assert.equal(tela.nota > 1, x[2], x[0]);
  }

  // Sem restrição no perfil, tudo volta na hora.
  await db.query("UPDATE companies SET licitante_administracoes = '{}' WHERE id = $1", [c.id]);
  assert.equal(await contarDuvida(c.id), casos.length);
});
