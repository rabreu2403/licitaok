'use strict';
/**
 * Decisões rápidas da aba "Fiquei na dúvida" (pedido do Roberto, 2026-12-22): deslizar o cartão para a esquerda
 * desconsidera o edital; para a direita, manda para a aba "A avaliar".
 *
 * Aprendizado, separado por CNPJ (perfil): quando LOTE editais desconsiderados são PARECIDOS ENTRE SI (mesmo assunto,
 * confirmado pelo Roberto), o grupo ensina a pontuação daquele CNPJ:
 *   - os próximos editais parecidos com o grupo perdem nota (ajustarPorGrupos em src/aderencia.js);
 *   - os do grupo viram marcações "sem relevância" (tabela irrelevantes, motivo_tipo 'duvida'), que também contam contra
 *     no filtro por significado (src/semantica.js) e aparecem em Perfil.
 * Antes de o grupo se completar, o edital só sai da lista; nada muda na pontuação.
 */
const db = require('./db');
const historico = require('./historico');
const aderencia = require('./aderencia');
const semantica = require('./semantica');

const LOTE = 5;
const MOTIVO = 'duvida'; // motivo_tipo das marcações criadas aqui
const MAX_CONTANDO = 300; // desconsiderados mais recentes que ainda podem formar grupo (limita a conta)

/**
 * Para cada edital, a lista dele e dos parecidos com ele (na mesma ordem de itens). itens = [{ id, objeto, vetor }]. Parecido = pelo
 * texto (aderencia.parecidos) ou pelo significado (vetores), com o limiar que o app já calibrou para o CNPJ.
 */
function vizinhos(itens, perfil, limiar) {
  const xs = itens.map((i) => ({ i, rad: aderencia.radicais(i.objeto), v: i.vetor ? semantica.deBytes(i.vetor) : null }));
  const viz = xs.map((x) => [x.i]);
  for (let a = 0; a < xs.length; a++) {
    for (let b = 0; b < a; b++) {
      const sim = (xs[a].v && xs[b].v && semantica.produto(xs[a].v, xs[b].v) >= limiar) || aderencia.parecidos(xs[a].rad, xs[b].rad, perfil);
      if (sim) { viz[a].push(xs[b].i); viz[b].push(xs[a].i); }
    }
  }
  return viz;
}

/** CNPJs da empresa entre os ids recebidos, travados (duas decisões ao mesmo tempo não contam o mesmo grupo). */
async function travarCnpjs(c, companyId, ids) {
  const { rows } = await c.query(
    `SELECT id, coalesce(razao_social, cnpj) AS nome, semantica_calibracao->>'limiar' AS limiar FROM empresa_cnpjs
      WHERE company_id = $1 AND id = ANY($2::int[]) ORDER BY id FOR UPDATE`, [companyId, ids]);
  return rows;
}

/**
 * Registra a decisão para os CNPJs que apontavam o edital. Retorna null se o edital ou os CNPJs não existem, ou
 * { cnpjs: [{ id, nome, parecidos }], aprendidos: [{ id, nome }] }: parecidos = quantos desconsiderados parecidos com este
 * já há (com ele); aprendidos = CNPJs em que o grupo de LOTE se completou agora.
 */
async function decidir(companyId, user, licitacaoId, decisao, cnpjIds) {
  const perfis = decisao === 'desconsiderar' ? await aderencia.carregarPerfis(companyId) : [];
  await aderencia.marcarGenericas(perfis);
  const r = await db.tx(async (c) => {
    const { rows: [l] } = await c.query('SELECT id FROM licitacoes WHERE id = $1', [licitacaoId]);
    const cnpjs = l ? await travarCnpjs(c, companyId, cnpjIds) : [];
    if (!cnpjs.length) return null;
    const out = { cnpjs: [], aprendidos: [], marcados: [] };
    for (const k of cnpjs) {
      // Já aprendido não volta a contar; mudar de ideia antes disso troca a decisão.
      await c.query(
        `INSERT INTO duvida_decisoes (company_id, cnpj_id, licitacao_id, user_id, decisao) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (cnpj_id, licitacao_id) DO UPDATE SET decisao = EXCLUDED.decisao, user_id = EXCLUDED.user_id, criado_em = now()
           WHERE duvida_decisoes.aprendido_em IS NULL`, [companyId, k.id, licitacaoId, user.id, decisao]);
      if (decisao !== 'desconsiderar') continue;
      // Edital que alguém passou a acompanhar depois de desconsiderado não ensina nada contra.
      const { rows: pend } = await c.query(
        `SELECT d.licitacao_id, l.objeto, v.vetor FROM duvida_decisoes d JOIN licitacoes l ON l.id = d.licitacao_id
           LEFT JOIN licitacoes_vetor v ON v.licitacao_id = d.licitacao_id AND v.modelo = $2
          WHERE d.cnpj_id = $1 AND d.decisao = 'desconsiderar' AND d.aprendido_em IS NULL
            AND NOT EXISTS (SELECT 1 FROM favoritos f WHERE f.licitacao_id = d.licitacao_id AND f.company_id = d.company_id AND f.status <> 'descartada')
          ORDER BY d.criado_em DESC LIMIT ${MAX_CONTANDO}`, [k.id, semantica.MODELO]);
      const viz = vizinhos(pend, (perfis.find((p) => p.cnpjId === k.id) || { perfil: {} }).perfil, Number(k.limiar) || semantica.LIMIAR_PADRAO);
      const maior = viz.reduce((m, x) => (x.length > m.length ? x : m), []);
      const deste = viz.find((x) => String(x[0].licitacao_id) === String(licitacaoId)) || [];
      if (maior.length < LOTE) { out.cnpjs.push({ id: k.id, nome: k.nome, parecidos: deste.length }); continue; }
      const ids = maior.map((p) => p.licitacao_id);
      await c.query(
        `INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, user_id, objeto, nota_anterior, motivo_anterior, motivo_tipo)
         SELECT d.company_id, d.cnpj_id, d.licitacao_id, d.user_id, l.objeto, coalesce(a.nota, 1), a.motivo, $3
           FROM duvida_decisoes d JOIN licitacoes l ON l.id = d.licitacao_id
           LEFT JOIN aderencias a ON a.cnpj_id = d.cnpj_id AND a.licitacao_id = d.licitacao_id
          WHERE d.cnpj_id = $1 AND d.licitacao_id = ANY($2::bigint[])
         ON CONFLICT (cnpj_id, licitacao_id) DO NOTHING`, [k.id, ids, MOTIVO]);
      await c.query('UPDATE duvida_decisoes SET aprendido_em = now() WHERE cnpj_id = $1 AND licitacao_id = ANY($2::bigint[])', [k.id, ids]);
      await c.query('DELETE FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = ANY($2::bigint[])', [k.id, ids]);
      out.cnpjs.push({ id: k.id, nome: k.nome, parecidos: maior.length });
      out.aprendidos.push({ id: k.id, nome: k.nome });
      out.marcados.push(...maior.map((p) => ({ acao: 'incluido', item: String(p.objeto || `Edital ${p.licitacao_id}`).slice(0, 300),
        licitacaoId: p.licitacao_id, detalhe: `CNPJ: ${k.nome} · ${maior.length} parecidos desconsiderados em "Fiquei na dúvida"` })));
    }
    return out;
  });
  if (r) { await historico.registrar(db, companyId, user, 'marcados', r.marcados); delete r.marcados; }
  return r;
}

/**
 * Desfaz a decisão sobre um edital: ele volta para "Fiquei na dúvida". Se ela já tinha completado um grupo, o
 * aprendizado do grupo inteiro é desfeito e os outros editais voltam a contar. Retorna { desfeito, reaprender }.
 */
async function desfazer(companyId, user, licitacaoId) {
  const r = await db.tx(async (c) => {
    const { rows: ds } = await c.query('SELECT cnpj_id FROM duvida_decisoes WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
    await travarCnpjs(c, companyId, ds.map((d) => d.cnpj_id));
    const marcacoes = [];
    for (const d of ds) {
      const { rows: lote } = await c.query(
        `UPDATE duvida_decisoes SET aprendido_em = NULL
          WHERE cnpj_id = $1 AND aprendido_em = (SELECT aprendido_em FROM duvida_decisoes WHERE cnpj_id = $1 AND licitacao_id = $2)
          RETURNING licitacao_id`, [d.cnpj_id, licitacaoId]);
      if (!lote.length) continue;
      const { rows } = await c.query(
        'DELETE FROM irrelevantes WHERE cnpj_id = $1 AND licitacao_id = ANY($2::bigint[]) AND motivo_tipo = $3 RETURNING *',
        [d.cnpj_id, lote.map((x) => x.licitacao_id), MOTIVO]);
      marcacoes.push(...rows);
    }
    const { rowCount } = await c.query('DELETE FROM duvida_decisoes WHERE company_id = $1 AND licitacao_id = $2', [companyId, licitacaoId]);
    return { desfeito: rowCount > 0, marcacoes };
  });
  if (r.marcacoes.length) {
    await historico.registrar(db, companyId, user, 'marcados',
      await require('./aprendizado').entradasDesfeitas(r.marcacoes, 'desfeito em "Fiquei na dúvida"'));
  }
  return { desfeito: r.desfeito, reaprender: r.marcacoes.length > 0 };
}

/** Esquece a decisão de pares CNPJ × edital quando a marcação "sem relevância" deles é feita ou desfeita em outra tela. */
async function esquecer(q, pares) {
  if (!pares.length) return;
  await q.query(
    `DELETE FROM duvida_decisoes d USING unnest($1::int[], $2::bigint[]) AS x(cnpj_id, licitacao_id)
      WHERE d.cnpj_id = x.cnpj_id AND d.licitacao_id = x.licitacao_id`,
    [pares.map((p) => p.cnpj_id), pares.map((p) => p.licitacao_id)]);
}

/** Recálculo em segundo plano: primeiro o filtro por significado (com a chave da Voyage, segundos), depois todas as notas (minutos). */
async function recalcularDepois(companyId) {
  try { await semantica.reranquear(companyId); } catch (e) { console.error('[duvida] significado:', e.message); }
  try { await aderencia.pontuar({ companyId, recalcular: true }); } catch (e) { console.error('[duvida] notas:', e.message); }
}

module.exports = { LOTE, MOTIVO, decidir, desfazer, esquecer, recalcularDepois };
