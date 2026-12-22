'use strict';
// Desfaz o que o sistema aprendeu com "Não tem relevância" (marcações, termos fracos e palavras excluídas).
const db = require('./db');
const aderencia = require('./aderencia');

const sem = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/**
 * Remove marcações "sem relevância" da empresa e os termos fracos que só elas ensinaram.
 * Filtro: { licitacaoId } (todas as marcações daquele edital) ou { palavra } (marcações que excluíram a palavra).
 * Com tirarPalavras=true, também tira das Palavras excluídas as palavras que essas marcações incluíram.
 * Retorna { marcacoes, palavras, fracos } com o que foi desfeito.
 */
async function desfazer(companyId, { licitacaoId = null, palavra = null, tirarPalavras = false } = {}) {
  return db.tx(async (c) => {
    const { rows: todas } = await c.query('SELECT id, cnpj_id, licitacao_id, termos_fracos, excluir FROM irrelevantes WHERE company_id = $1', [companyId]);
    const alvo = todas.filter((r) => (licitacaoId != null && Number(r.licitacao_id) === Number(licitacaoId))
      || (palavra != null && (r.excluir || []).some((x) => sem(x) === sem(palavra))));
    if (!alvo.length) return { marcacoes: [], palavras: [], fracos: [] };
    const ids = new Set(alvo.map((r) => r.id));
    const restantes = todas.filter((r) => !ids.has(r.id));
    const fracos = new Set();
    for (const cnpjId of new Set(alvo.map((r) => r.cnpj_id))) {
      const aindaUsados = new Set(restantes.filter((r) => r.cnpj_id === cnpjId).flatMap((r) => r.termos_fracos || []).map(sem));
      const tirar = [...new Set(alvo.filter((r) => r.cnpj_id === cnpjId).flatMap((r) => r.termos_fracos || []))]
        .filter((t) => !aindaUsados.has(sem(t)));
      if (!tirar.length) continue;
      await c.query(
        `UPDATE empresa_cnpjs SET termos_fracos = ARRAY(SELECT t FROM unnest(termos_fracos) t WHERE lower(t) <> ALL (SELECT lower(x) FROM unnest($2::text[]) x))
          WHERE id = $1`, [cnpjId, tirar]);
      tirar.forEach((t) => fracos.add(t));
    }
    await c.query('DELETE FROM irrelevantes WHERE id = ANY($1::int[])', [[...ids]]);
    await require('./duvida').esquecer(c, alvo);
    let palavras = [];
    if (tirarPalavras) {
      const aindaUsadas = new Set(restantes.flatMap((r) => r.excluir || []).map(sem));
      palavras = [...new Set(alvo.flatMap((r) => r.excluir || []))].filter((p) => !aindaUsadas.has(sem(p)));
      if (palavras.length) {
        await c.query(
          `UPDATE companies SET palavras_excluir = ARRAY(SELECT p FROM unnest(palavras_excluir) p WHERE lower(p) <> ALL (SELECT lower(x) FROM unnest($2::text[]) x))
            WHERE id = $1`, [companyId, palavras]);
        await c.query('DELETE FROM palavras_excluidas_autoria WHERE company_id = $1 AND palavra = ANY($2::text[])',
          [companyId, palavras.map((p) => p.toLowerCase())]);
      }
    }
    return { marcacoes: alvo, palavras, fracos: [...fracos] };
  });
}

/** Recalcula as notas da empresa e espera terminar (até `ms`), para a próxima tela já mostrar o resultado. */
async function recalcularAgora(companyId, ms = 20000) {
  const run = aderencia.pontuar({ companyId, recalcular: true }).catch((e) => console.error('[aderencia]', e.message));
  let t;
  const terminou = await Promise.race([run.then(() => true), new Promise((r) => { t = setTimeout(() => r(false), ms); })]);
  clearTimeout(t);
  return terminou;
}

/** Entradas do histórico (seção "marcados") para marcações desfeitas: uma por edital. */
async function entradasDesfeitas(marcacoes, motivo) {
  if (!marcacoes || !marcacoes.length) return [];
  const lics = [...new Set(marcacoes.map((m) => Number(m.licitacao_id)))];
  const { rows: ls } = await db.query('SELECT id, objeto FROM licitacoes WHERE id = ANY($1::bigint[])', [lics]);
  const { rows: cs } = await db.query('SELECT id, coalesce(razao_social, cnpj) AS nome FROM empresa_cnpjs WHERE id = ANY($1::int[])',
    [[...new Set(marcacoes.map((m) => m.cnpj_id))]]);
  const obj = new Map(ls.map((l) => [Number(l.id), l.objeto]));
  const nome = new Map(cs.map((c) => [c.id, c.nome]));
  return lics.map((id) => {
    const doEdital = marcacoes.filter((m) => Number(m.licitacao_id) === id);
    const cnpjs = [...new Set(doEdital.map((m) => nome.get(m.cnpj_id)).filter(Boolean))];
    return {
      acao: 'excluido', licitacaoId: id,
      item: String(obj.get(id) || doEdital[0].objeto || `Edital ${id}`).slice(0, 300),
      detalhe: [motivo, cnpjs.length ? `CNPJ: ${cnpjs.join(', ')}` : ''].filter(Boolean).join(' · '),
    };
  });
}

module.exports = { desfazer, recalcularAgora, entradasDesfeitas };
