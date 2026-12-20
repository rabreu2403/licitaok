'use strict';
/**
 * Painel de acerto da seleção (Perfil > Acerto da seleção).
 *
 * Para cada CNPJ e cada regra que deu a nota, compara, num período:
 *   - acompanhados: editais que a equipe passou a acompanhar (qualquer situação, inclusive descartada depois);
 *   - sem relevância: editais marcados como "Não tem relevância" (com a nota e a regra de quando foram marcados).
 * Acerto = acompanhados / (acompanhados + sem relevância). Também lista os acompanhados que o perfil não achou
 * (sem nota ou nota 1–2): são as oportunidades que a seleção deixaria passar.
 *
 * Criado em dez/2026 para medir as mudanças de regra (VERSAO_REGRA em src/aderencia.js): 77 das 106 marcações
 * "sem relevância" eram de editais com nota 5.
 */
const db = require('./db');

// Regra que deu a nota, a partir do texto do motivo gravado (src/aderencia.js, calcularNota/calcularBase).
const REGRAS = [
  ['especial', 'Palavra especial (⭐ 5+)', (m) => /^⭐/.test(m)],
  ['combinacao', 'Combinação de palavras', (m) => /^Nota 5: combinação/.test(m)],
  ['acompanhado', 'Parecido com acompanhado', (m) => /^A ser verificado: parecido com (o edital acompanhado|os editais acompanhados)/.test(m)],
  ['verificar', 'Fiquei na dúvida', (m) => /^A ser verificado/.test(m)],
  ['dois', '2+ produtos/serviços', (m) => /produtos\/serviços do CNPJ/.test(m)],
  ['expressao', 'Expressão completa', (m) => /por completo/.test(m)],
  ['produto', 'Produto/serviço de 1 palavra', (m) => /^O objeto cita o produto\/serviço/.test(m)],
  ['parte', 'Parte de expressão', (m) => /^O objeto cita parte de/.test(m)],
  ['info', 'Só nas informações complementares', (m) => /só nas informações complementares/.test(m)],
  ['comum', 'Expressão com palavras comuns', (m) => /^O objeto cita a expressão/.test(m)],
  ['genericas', 'Só palavras genéricas', (m) => /^Só palavras genéricas/.test(m)],
];
const ROTULOS = Object.fromEntries([...REGRAS.map(([k, r]) => [k, r]), ['nenhuma', 'Sem nota (perfil não achou)'], ['outra', 'Outra']]);

function regraDe(motivo, nota) {
  const m = String(motivo || '').trim();
  if (!m) return 'nenhuma';
  for (const [k, , f] of REGRAS) if (f(m)) return k;
  return Number(nota) <= 1 ? 'nenhuma' : 'outra';
}

const pct = (a, d) => (a + d ? Math.round((100 * a) / (a + d)) : null);

/**
 * Monta o painel. cnpjIds = CNPJs que o usuário pode ver (null = todos da empresa).
 * Retorna { dias, cnpjs: [{ id, nome, regras: [{ regra, rotulo, acompanhados, irrelevantes, acerto }], nota5, perdidos: [...] }] }.
 */
async function painel(companyId, { dias = 30, cnpjIds = null } = {}) {
  dias = Math.min(Math.max(Number(dias) || 30, 7), 365);
  const { rows: cnpjs } = await db.query(
    `SELECT id, coalesce(razao_social, cnpj) AS nome FROM empresa_cnpjs WHERE company_id = $1
        AND ($2::int[] IS NULL OR id = ANY($2::int[])) ORDER BY id`, [companyId, cnpjIds]);
  const ids = cnpjs.map((c) => c.id);
  const { rows: irr } = await db.query(
    `SELECT cnpj_id, nota_anterior AS nota, motivo_anterior AS motivo FROM irrelevantes
      WHERE company_id = $1 AND cnpj_id = ANY($2::int[]) AND criado_em > now() - make_interval(days => $3)`, [companyId, ids, dias]);
  // Acompanhados: a nota do CNPJ do acompanhamento (ou a maior da empresa, se o acompanhamento é antigo e sem CNPJ).
  const { rows: fav } = await db.query(
    `SELECT coalesce(f.cnpj_id, a.cnpj_id) AS cnpj_id, f.licitacao_id, f.status, l.objeto, a.nota, a.motivo, a.verificar
       FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
       LEFT JOIN LATERAL (
         SELECT x.cnpj_id, x.nota, x.motivo, x.verificar FROM aderencias x
          WHERE x.licitacao_id = f.licitacao_id AND x.company_id = f.company_id AND (f.cnpj_id IS NULL OR x.cnpj_id = f.cnpj_id)
          ORDER BY x.nota DESC LIMIT 1) a ON true
      WHERE f.company_id = $1 AND f.created_at > now() - make_interval(days => $2)`, [companyId, dias]);
  const out = [];
  for (const c of cnpjs) {
    const cont = new Map();
    const conta = (regra, campo) => {
      const x = cont.get(regra) || { regra, rotulo: ROTULOS[regra], acompanhados: 0, irrelevantes: 0 };
      x[campo]++;
      cont.set(regra, x);
    };
    let n5 = { acompanhados: 0, irrelevantes: 0 };
    for (const r of irr.filter((x) => x.cnpj_id === c.id)) {
      conta(regraDe(r.motivo, r.nota), 'irrelevantes');
      if (Number(r.nota) >= 5) n5.irrelevantes++;
    }
    const perdidos = [];
    for (const r of fav.filter((x) => x.cnpj_id === c.id || (x.cnpj_id == null && cnpjs.length === 1))) {
      const nota = Number(r.nota) || 1;
      conta(nota >= 3 || r.verificar ? regraDe(r.motivo, nota) : 'nenhuma', 'acompanhados');
      if (nota >= 5) n5.acompanhados++;
      if (nota <= 2 && !r.verificar) perdidos.push({ licitacao_id: r.licitacao_id, objeto: r.objeto, status: r.status, nota: r.nota ? nota : null });
    }
    const regras = [...cont.values()].map((x) => ({ ...x, acerto: pct(x.acompanhados, x.irrelevantes) }))
      .sort((a, b) => (b.acompanhados + b.irrelevantes) - (a.acompanhados + a.irrelevantes));
    n5 = { ...n5, acerto: pct(n5.acompanhados, n5.irrelevantes) };
    out.push({ id: c.id, nome: c.nome, regras, nota5: n5, perdidos });
  }
  return { dias, cnpjs: out };
}

module.exports = { painel, regraDe, ROTULOS };
