'use strict';
const test = require('node:test');
const assert = require('node:assert');
// Testes de banco rodam só com TEST_DATABASE_URL (PostgreSQL vazio).
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const M = require('../src/sources/modalidades');

// A dispensa da Fiotec (SAP) como veio do PNCP: "Dispensa", modo "Não se aplica", disputada na BLL Compras.
const FIOTEC = {
  modalidade_id: 8, modalidade: 'Dispensa', modo_disputa: 'Não se aplica', plataforma: null, data_encerramento: null,
  link_origem: 'https://bllcompras.com/Process/ProcessView?param1=x', raw: { tipoInstrumentoConvocatorioCodigo: 3 },
};
const SEM_DISPUTA = { modalidade_id: 8, modalidade: 'Dispensa de Licitação', modo_disputa: 'Não se aplica', plataforma: 'Compras.gov.br',
  link_origem: 'https://cnetmobile.estaleiro.serpro.gov.br/x', raw: { tipoInstrumentoConvocatorioCodigo: 3 } };

test('Dispensa Eletrônica: sinais de disputa eletrônica', () => {
  assert.strictEqual(M.ehDispensaEletronica(FIOTEC), true);
  assert.strictEqual(M.rotuloModalidade(FIOTEC), 'Dispensa Eletrônica');
  assert.strictEqual(M.ehDispensaEletronica({ modalidade_id: 8, modo_disputa: 'Dispensa Com Disputa' }), true);
  assert.strictEqual(M.ehDispensaEletronica({ modalidade_id: 8, raw: { tipoInstrumentoConvocatorioCodigo: 2 } }), true);
  assert.strictEqual(M.ehDispensaEletronica({ modalidade_id: 8, plataforma: 'Licitanet' }), true);
  assert.strictEqual(M.ehDispensaEletronica(SEM_DISPUTA), false); // contratação direta sem disputa continua "Dispensa"
  assert.strictEqual(M.rotuloModalidade(SEM_DISPUTA), 'Dispensa de Licitação');
  assert.strictEqual(M.ehDispensaEletronica({ ...FIOTEC, modalidade_id: 6, modalidade: 'Pregão - Eletrônico' }), false);
});

test('Dispensa Eletrônica aparece no perfil e nos filtros, logo depois da Dispensa', () => {
  const codigos = M.LISTA_FILTRO.map(([k]) => k);
  assert.strictEqual(codigos[codigos.indexOf('8') + 1], '8E');
  assert.strictEqual(M.MODALIDADES_FILTRO['8E'], 'Dispensa Eletrônica');
  assert.ok(!('8E' in M.MODALIDADES)); // a coleta do PNCP percorre só os códigos dele
  const { limparParams } = require('../src/busca');
  assert.deepStrictEqual(limparParams({ modalidade: ['8e', '6', 'xx'] }).modalidade, ['8E', '6']);
  const { prefsDoForm } = require('../src/licitante');
  assert.deepStrictEqual(prefsDoForm({ lic_modalidade: ['6', '8E'] }).modalidades, ['6', '8E']);
});

test('banco: perfil com só a Dispensa Eletrônica mostra a da Fiotec e esconde a sem disputa', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const { modalidadesDoPerfilSql, montarWhere } = require('../src/busca');
  const s = Date.now();
  const { rows: [c] } = await db.query("INSERT INTO companies (name, licitante_modalidades) VALUES ('DE', '{6,8E}') RETURNING id");
  const nova = async (l) => (await db.query(
    `INSERT INTO licitacoes (chave, fontes, objeto, modalidade_id, modalidade, modo_disputa, plataforma, link_origem, raw)
     VALUES ($1, '{pncp}', 'Implantação SAP', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [`de-${s}-${Math.random()}`, l.modalidade_id, l.modalidade, l.modo_disputa, l.plataforma, l.link_origem, JSON.stringify(l.raw)])).rows[0].id;
  const fiotec = await nova(FIOTEC);
  const semDisputa = await nova(SEM_DISPUTA);
  const ids = [fiotec, semDisputa];
  const { rows } = await db.query(
    `SELECT l.id, ${M.rotuloModalidadeSql('l')} AS rotulo, ${M.codigoModalidadeSql('l')} AS codigo, ${modalidadesDoPerfilSql('$1')} AS no_perfil
       FROM licitacoes l WHERE l.id = ANY($2::int[]) ORDER BY l.id`, [c.id, ids]);
  assert.deepStrictEqual(rows.map((r) => [r.rotulo, r.codigo, r.no_perfil]),
    [['Dispensa Eletrônica', '8E', true], ['Dispensa de Licitação', '8', false]]);
  const w = montarWhere({ modalidade: ['8'] });
  w.values.push(ids);
  const { rows: so8 } = await db.query(`SELECT l.id FROM licitacoes l ${w.where} AND l.id = ANY($${w.values.length}::int[])`, w.values);
  assert.deepStrictEqual(so8.map((r) => String(r.id)), [String(semDisputa)]);
  await db.pool.end();
});
