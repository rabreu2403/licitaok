'use strict';
// Histórico da situação (status) dos editais acompanhados: de qual para qual, quem mudou e quando.
// Pedido do Roberto (2026-12-07): saber quem marcou editais como "Descartada".
const db = require('./db');

/**
 * Registra uma mudança de situação. `q` é o db ou o cliente de uma transação; `user` = { id, name }.
 * `de` = situação anterior (null quando o edital começa a ser acompanhado). Uma falha aqui nunca
 * impede a alteração.
 */
async function registrar(q, companyId, licitacaoId, user, de, para, detalhe = null) {
  if (!para || de === para) return;
  try {
    await q.query(
      `INSERT INTO favoritos_status_historico (company_id, licitacao_id, de, para, user_id, user_nome, detalhe)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [companyId, licitacaoId, de || null, para, user ? user.id : null, user ? user.name : null, detalhe]);
  } catch (e) {
    console.error('[status-historico]', e.message);
  }
}

/** Mudanças de um edital, mais recentes primeiro. */
async function listar(companyId, licitacaoId, limite = 100) {
  const { rows } = await db.query(
    `SELECT h.*, coalesce(u.name, h.user_nome) AS quem FROM favoritos_status_historico h
       LEFT JOIN users u ON u.id = h.user_id
      WHERE h.company_id = $1 AND h.licitacao_id = $2 ORDER BY h.criado_em DESC, h.id DESC LIMIT $3`,
    [companyId, licitacaoId, limite]);
  return rows;
}

/**
 * Editais acompanhados antes do histórico existir: registra quem começou a acompanhar (created_by,
 * created_at) e, se a situação já não é "Em análise", a situação atual na data da última alteração
 * (autor desconhecido: antes não se gravava quem mudava a situação).
 */
async function importarAnteriores() {
  const r1 = await db.query(
    `INSERT INTO favoritos_status_historico (company_id, licitacao_id, de, para, user_id, user_nome, criado_em, detalhe)
     SELECT f.company_id, f.licitacao_id, NULL, 'em_analise', f.created_by, u.name, f.created_at, 'começou a acompanhar'
       FROM favoritos f LEFT JOIN users u ON u.id = f.created_by
      WHERE NOT EXISTS (SELECT 1 FROM favoritos_status_historico h WHERE h.company_id = f.company_id AND h.licitacao_id = f.licitacao_id)`);
  const r2 = await db.query(
    `INSERT INTO favoritos_status_historico (company_id, licitacao_id, de, para, user_id, user_nome, criado_em, detalhe)
     SELECT f.company_id, f.licitacao_id, NULL, f.status, NULL, NULL, f.updated_at, 'anterior ao histórico: quem alterou não foi registrado'
       FROM favoritos f
      WHERE f.status <> 'em_analise'
        AND NOT EXISTS (SELECT 1 FROM favoritos_status_historico h WHERE h.company_id = f.company_id AND h.licitacao_id = f.licitacao_id AND h.para = f.status)`);
  return `${r1.rowCount} início(s) de acompanhamento e ${r2.rowCount} situação(ões) anteriores importadas`;
}

module.exports = { registrar, listar, importarAnteriores };
