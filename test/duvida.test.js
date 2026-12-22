'use strict';
// "Fiquei na dúvida": deslizar desconsidera ou manda para "A avaliar"; 5 parecidos entre si ensinam a nota do CNPJ.
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
delete process.env.VOYAGE_API_KEY;
const aderencia = require('../src/aderencia');

const LIMPEZA = ['limpeza e conservação', 'portaria', 'vigilância', 'copeiragem', 'motorista', 'jardinagem', 'recepção', 'cozinheiro']
  .map((s, i) => `Contratação de serviços contínuos de ${s}, a serem executados com regime de dedicação exclusiva de mão de obra, unidade ${i}`);

test('grupo desconsiderado: sem produto confirmado vai a 1; com produto confirmado perde 1 ponto; outro assunto não muda', () => {
  const grupos = [{ editais: LIMPEZA.slice(0, 5).map((objeto) => ({ objeto, radicais: aderencia.radicais(objeto) })) }];
  const perfil = { palavras: ['desenvolvimento de software'], especiais: ['regime'], grupos };
  const sem = aderencia.calcularNota({ objeto: LIMPEZA[6] }, perfil);
  assert.equal(sem.nota, 1);
  assert.equal(sem.verificar, false);
  assert.match(sem.motivo, /grupo de 5 editais desconsiderados/);
  assert.equal(aderencia.calcularNota({ objeto: LIMPEZA[6] }, { ...perfil, grupos: [] }).verificar, true);
  const ti = 'Desenvolvimento de software em regime de dedicação exclusiva de mão de obra';
  const antes = aderencia.calcularNota({ objeto: ti }, { ...perfil, especiais: [], grupos: [] });
  const depois = aderencia.calcularNota({ objeto: ti }, { ...perfil, especiais: [] });
  assert.equal(depois.nota, antes.nota - 1);
  const outro = { objeto: 'Aquisição de licenças para plataforma de gestão de dados em regime mensal' };
  assert.deepEqual(aderencia.calcularNota(outro, perfil), aderencia.calcularNota(outro, { ...perfil, grupos: [] }));
});

test('banco: decidir, aprender com 5 parecidos, desfazer e mandar para "A avaliar"', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const duvida = require('../src/duvida');
  const { whereCompleto } = require('../src/routes/licitacoes');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, palavras_especiais) VALUES ('Duvida', '{regime}') RETURNING id");
  const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Teste', $2, 'x') RETURNING id, name", [c.id, `duv${s}@x.com`]);
  const cnpj = async (n) => (await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social, palavras_chave) VALUES ($1, $2, $3, '{desenvolvimento de software}') RETURNING id", [c.id, `${s}${n}`.slice(-14), `CNPJ ${n}`])).rows[0].id;
  const [k1, k2] = [await cnpj(1), await cnpj(2)];
  const nova = async (objeto, i) => String((await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome, data_publicacao, data_encerramento) VALUES ($1, '{pncp}', $2, 'Órgão', now(), now() + interval '10 days') RETURNING id`,
    [`duv-${s}-${i}`, objeto])).rows[0].id);
  const ids = [];
  for (const [i, o] of LIMPEZA.entries()) ids.push(await nova(o, i));
  const outros = [];
  for (const [i, o] of ['Compra de ambulância em regime mensal', 'Obra de ponte em regime de empreitada', 'Merenda escolar em regime parcelado', 'Leilão de gado em regime presencial'].entries()) outros.push(await nova(o, `o${i}`));
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  const nota = async (k, id) => (await db.query('SELECT nota, verificar FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = $2', [k, id])).rows[0];
  assert.equal((await nota(k1, ids[7])).verificar, true);

  // Assuntos diferentes não somam: 4 variados + 4 parecidos ainda não ensinam.
  for (const id of outros) assert.equal((await duvida.decidir(c.id, u, id, 'desconsiderar', [k1])).aprendidos.length, 0);
  for (let i = 0; i < 4; i++) {
    const r = await duvida.decidir(c.id, u, ids[i], 'desconsiderar', [k1]);
    assert.deepEqual([r.aprendidos.length, r.cnpjs[0].parecidos], [0, i + 1]);
  }
  // Repetir o mesmo edital não conta duas vezes, e outro CNPJ conta à parte.
  assert.equal((await duvida.decidir(c.id, u, ids[3], 'desconsiderar', [k1])).cnpjs[0].parecidos, 4);
  assert.equal((await duvida.decidir(c.id, u, ids[5], 'desconsiderar', [k2])).cnpjs[0].parecidos, 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM irrelevantes WHERE company_id = $1', [c.id])).rows[0].n, 0);

  // O 5º parecido ensina só o CNPJ dele.
  assert.deepEqual((await duvida.decidir(c.id, u, ids[4], 'desconsiderar', [k1])).aprendidos.map((k) => k.id), [k1]);
  const { rows: irr } = await db.query('SELECT licitacao_id, cnpj_id, motivo_tipo FROM irrelevantes WHERE company_id = $1', [c.id]);
  assert.deepEqual(irr.map((r) => String(r.licitacao_id)).sort(), ids.slice(0, 5).sort());
  assert.ok(irr.every((r) => r.cnpj_id === k1 && r.motivo_tipo === 'duvida'));
  await aderencia.reaplicar(c.id);
  assert.equal(await nota(k1, ids[7]), undefined);
  assert.equal((await nota(k2, ids[7])).verificar, true);
  // Edital novo parecido já nasce sem nota nesse CNPJ, também no cálculo da coleta.
  const novo = await nova(LIMPEZA[1].replace('portaria', 'zeladoria'), 'novo');
  await aderencia.pontuar({ companyId: c.id });
  assert.equal(await nota(k1, novo), undefined);
  assert.equal((await nota(k2, novo)).verificar, true);

  // Desfazer o 5º desfaz o aprendizado do grupo; os outros quatro voltam a contar.
  assert.deepEqual(await duvida.desfazer(c.id, u, ids[4]), { desfeito: true, reaprender: true });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM irrelevantes WHERE company_id = $1', [c.id])).rows[0].n, 0);
  await aderencia.pontuar({ companyId: c.id, recalcular: true });
  assert.equal((await nota(k1, ids[7])).verificar, true);
  assert.equal((await duvida.decidir(c.id, u, ids[6], 'desconsiderar', [k1])).aprendidos.length, 1);

  // Direita: entra em "A avaliar" mesmo com nota baixa, mas não quando se pede nota 4+.
  await duvida.decidir(c.id, u, ids[7], 'avaliar', [k1, k2]);
  const achados = async (min) => {
    const w = whereCompleto({ compat: '1', aderencia_min: min, abertas: '1' }, c.id);
    return (await db.query(`SELECT l.id FROM licitacoes l ${w.where}`, w.values)).rows.map((r) => String(r.id));
  };
  assert.deepEqual(await achados('3'), [ids[7]]);
  assert.deepEqual(await achados('4'), []);

  // CNPJ de outra empresa é recusado.
  const { rows: [c2] } = await db.query("INSERT INTO companies (name) VALUES ('Outra') RETURNING id");
  assert.equal(await duvida.decidir(c2.id, u, ids[7], 'avaliar', [k1]), null);
  await db.pool.end();
});
