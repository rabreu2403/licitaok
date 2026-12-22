'use strict';
// Busca por texto pelos índices e dispensa eletrônica guardada: mesmo resultado das regras antigas, mais rápido.
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

test('banco: busca e dispensa eletrônica', { skip: !BANCO && 'sem TEST_DATABASE_URL' }, async () => {
  const db = require('../src/db');
  const M = require('../src/sources/modalidades');
  const { montarWhere } = require('../src/busca');
  const { upsertBatch } = require('../src/sync');
  await db.migrate();
  try {
    // ---- busca: igual à condição antiga (tudo num OR, com regex no nome do órgão)
    const orgaos = ['Prefeitura de São João d\'El-Rei', 'CÂMARA MUNICIPAL DE SAPATO', 'Serviço S/A 2.5', 'Fundação SAP', 'Universidade Federal do Rio', null, 'Rio Federal do Norte'];
    const objetos = ['Sistema SAP de gestão', 'Compra de sapatos', 'Notebooks e cadeiras', 'Manutenção predial'];
    await upsertBatch(orgaos.flatMap((o, i) => objetos.map((b, j) => ({ chave: `tb-${i}-${j}`, numero_controle_pncp: `tb-${i}-${j}/2026`, fonte: 'pncp', orgao_nome: o, objeto: b }))));
    const { prefixQuery, tokens } = require('../src/aderencia');
    const { sem } = require('../src/sources/text');
    const antiga = async (q) => {
      const frase = sem(q).replace(/[^a-z0-9]+/g, ' ').trim();
      const pq = prefixQuery(tokens(q), '&');
      const { rows } = await db.query(`SELECT l.id FROM licitacoes l WHERE l.chave LIKE 'tb-%' AND (l.busca @@ websearch_to_tsquery('portuguese', $1) OR l.numero_controle_pncp = $1
        OR ($2 <> '' AND l.busca_simples @@ to_tsquery('simple', nullif($2, '')))
        OR ($3 <> '' AND translate(lower(l.orgao_nome), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn') ~ $3)) ORDER BY 1`,
      [q, pq || '', frase ? `(^|[^a-z0-9])${frase.replace(/ /g, '[^a-z0-9]+')}([^a-z0-9]|$)` : '']);
      return rows.map((r) => r.id);
    };
    for (const q of ['SAP', 'sao joao', 'São João d\'El', 's/a', 'S/A 2.5', 'federal do rio', 'rio federal', 'notebook', 'tb-1-2/2026', 'câmara', 'nada disso', '"', '-', 'a:b & c', 'municipal de sapato']) {
      const { where, values } = montarWhere({ q }, []);
      const { rows } = await db.query(`SELECT l.id FROM licitacoes l ${where} AND l.chave LIKE 'tb-%' ORDER BY 1`, values);
      assert.deepEqual(rows.map((r) => r.id), await antiga(q), q);
    }
    // Sem leitura da tabela inteira: o plano consegue usar um índice em cada parte.
    const { where, values } = montarWhere({ q: 'federal do rio' }, []);
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL enable_seqscan = off');
      const plano = (await c.query(`EXPLAIN SELECT count(*) FROM licitacoes l ${where}`, values)).rows.map((r) => r['QUERY PLAN']).join('\n');
      assert.doesNotMatch(plano, /Seq Scan/); assert.match(plano, /licitacoes_orgao_palavras_idx/);
      await c.query('ROLLBACK');
    } finally { c.release(); }

    // ---- dispensa eletrônica
    const item = (id, o = {}) => ({ chave: `td-${id}`, fonte: 'pncp', objeto: 'x', modalidade_id: 8, modalidade: 'Dispensa', ...o });
    await upsertBatch([item(1), item(2, { modo_disputa: 'Dispensa Com Disputa' }), item(3, { raw: { tipoInstrumentoConvocatorioCodigo: 2 } }), item(4, { data_encerramento: new Date() }),
      item(5, { modalidade_id: 6, modalidade: 'Pregão - Eletrônico' }), item(6, { plataforma: 'BLL Compras' }), item(7, { raw: { linkSistemaOrigem: 'https://bllcompras.com/x' } }), item(8, { modalidade_id: null, modalidade: null })]);
    const ler = async () => (await db.query(`SELECT chave, dispensa_eletronica AS guardada, ${M.dispensaEletronicaSql('l')} AS usada, ${M.regraDispensaEletronicaSql('l')} AS regra, ${M.codigoModalidadeSql('l')} AS cod FROM licitacoes l WHERE chave LIKE 'td-%' ORDER BY chave`)).rows;
    const esperado = [false, true, true, true, false, true, true, false];
    const antes = await ler();
    assert.ok(antes.every((r) => r.guardada === null)); assert.deepEqual(antes.map((r) => r.usada), esperado);
    const preencher = () => require('../src/dispensa-eletronica').preencher({ log: () => {} });
    await preencher();
    const depois = await ler();
    assert.deepEqual(depois.map((r) => r.guardada), [false, true, true, true, null, true, true, null], 'só as dispensas');
    assert.deepEqual(depois.map((r) => r.usada), esperado); assert.deepEqual(depois.map((r) => r.cod), ['8', '8E', '8E', '8E', '6', '8E', '8E', null]);
    // o edital muda: vale a regra nova na hora, e a coleta seguinte guarda de novo
    await upsertBatch([item(1, { modo_disputa: 'Com disputa' })]);
    const [mudou] = await ler();
    assert.deepEqual([mudou.guardada, mudou.usada], [null, true]);
    await preencher(); assert.equal((await ler())[0].guardada, true);
    // edital igual não é regravado
    await upsertBatch([item(1, { modo_disputa: 'Com disputa' })]);
    assert.equal((await ler())[0].guardada, true);

    // ---- palavras genéricas: vencidas as 6 horas, a tela usa as antigas e a contagem nova vem em segundo plano
    const A = require('../src/aderencia');
    await db.query("INSERT INTO licitacoes (chave, objeto) SELECT 'tg-' || g, 'cadeira azul' FROM generate_series(1, 600) g");
    const perfil = () => [{ perfil: { palavras: ['cadeira', 'predial'] } }];
    A.marcarGenericas.esquecer();
    const p1 = perfil(); await A.marcarGenericas(p1);
    assert.equal(p1[0].perfil.genericas.size, 1);
    const agora = Date.now;
    try {
      const t0 = agora(); Date.now = () => t0 + 7 * 3600e3;
      await db.query("UPDATE licitacoes SET objeto = 'manutencao predial' WHERE chave LIKE 'tg-%'");
      const p2 = perfil(); await A.marcarGenericas(p2);
      assert.deepEqual([...p2[0].perfil.genericas], [...p1[0].perfil.genericas]);
      let p3;
      for (let i = 0; i < 50; i++) { await new Promise((r) => setTimeout(r, 20)); p3 = perfil(); await A.marcarGenericas(p3); if (![...p3[0].perfil.genericas].includes([...p1[0].perfil.genericas][0])) break; }
      assert.equal(p3[0].perfil.genericas.size, 1); assert.notDeepEqual([...p3[0].perfil.genericas], [...p1[0].perfil.genericas]);
    } finally { Date.now = agora; }
  } finally { await db.pool.end(); }
});
