'use strict';
// CNPJs em que cada usuário está habilitado. Limita a escolha do CNPJ ao acompanhar um edital.
const db = require('./db');

// Todos os CNPJs da empresa, com a marca "habilitado" para o usuário.
async function daEmpresa(companyId, userId, q = db) {
  const { rows } = await q.query(
    `SELECT e.id, e.cnpj, e.razao_social, e.nome_fantasia, (uc.user_id IS NOT NULL) AS habilitado,
            coalesce(uc.pode_editar, false) AS pode_editar
       FROM empresa_cnpjs e LEFT JOIN usuario_cnpjs uc ON uc.cnpj_id = e.id AND uc.user_id = $2
      WHERE e.company_id = $1 ORDER BY e.razao_social NULLS LAST, e.id`, [companyId, userId]);
  return rows;
}

// CNPJs em que o usuário está habilitado (vê os acompanhamentos). Com { editar: true }, só os que ele também edita.
const habilitados = async (companyId, userId, q = db, { editar = false } = {}) =>
  (await daEmpresa(companyId, userId, q)).filter((c) => c.habilitado && (!editar || c.pode_editar));

const idsDe = (v) => [...new Set([].concat(v || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];

// Grava os CNPJs do usuário (só aceita CNPJs da própria empresa). ids = CNPJs em que vê os acompanhamentos;
// editarIds = em quais deles também edita (undefined: todos os vistos editam, como era antes do nível "só ver").
async function definir(companyId, userId, ids, q = db, editarIds) {
  const lista = idsDe(ids);
  const editar = editarIds === undefined ? lista : idsDe(editarIds).filter((i) => lista.includes(i));
  await q.query('DELETE FROM usuario_cnpjs WHERE user_id = $1 AND NOT (cnpj_id = ANY($2::int[]))', [userId, lista]);
  await q.query(
    `INSERT INTO usuario_cnpjs (user_id, cnpj_id, pode_editar)
     SELECT $1, e.id, e.id = ANY($4::int[]) FROM empresa_cnpjs e WHERE e.company_id = $2 AND e.id = ANY($3::int[])
     ON CONFLICT (user_id, cnpj_id) DO UPDATE SET pode_editar = EXCLUDED.pode_editar`, [userId, companyId, lista, editar]);
}

// O usuário pode vincular um acompanhamento a este CNPJ? (precisa poder editar nele)
async function pode(companyId, userId, cnpjId, q = db) {
  const { rows } = await q.query(
    `SELECT 1 FROM usuario_cnpjs uc JOIN empresa_cnpjs e ON e.id = uc.cnpj_id
      WHERE uc.user_id = $1 AND uc.cnpj_id = $2 AND e.company_id = $3 AND uc.pode_editar`, [userId, Number(cnpjId) || 0, companyId]);
  return rows.length > 0;
}

// ---------- Quem vê / edita cada acompanhamento ----------
// Regra (pedido do Roberto, 2026-12-17): no Acompanhamento o usuário só vê os editais cujo CNPJ do acompanhamento
// (favoritos.cnpj_id) está habilitado para ele, e só edita se tiver "pode editar" nesse CNPJ.
// O administrador da empresa vê e edita todos (é quem distribui os CNPJs em Usuários).
// Acompanhamento sem CNPJ vinculado (antigo) continua aberto a todos, para alguém poder vincular um CNPJ.
const ehAdmin = (user) => !!user && user.role === 'admin';

// Nível de acesso a partir da linha de usuario_cnpjs (ou ausência dela): 'editar', 'ver' ou null (não vê).
function nivel(user, cnpjId, hab) {
  if (ehAdmin(user) || !cnpjId) return 'editar';
  if (!hab) return null;
  return hab.pode_editar ? 'editar' : 'ver';
}

// Acesso do usuário a um acompanhamento vinculado ao CNPJ cnpjId.
async function acesso(user, cnpjId, q = db) {
  if (ehAdmin(user) || !cnpjId) return 'editar';
  const { rows: [hab] } = await q.query('SELECT pode_editar FROM usuario_cnpjs WHERE user_id = $1 AND cnpj_id = $2', [user.id, cnpjId]);
  return nivel(user, cnpjId, hab);
}

// Acesso a partir do edital (licitação) acompanhado pela empresa. null também quando a empresa não acompanha.
async function acessoEdital(user, licitacaoId, q = db) {
  const { rows: [f] } = await q.query('SELECT cnpj_id FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [user.company_id, Number(licitacaoId) || 0]);
  return f ? acesso(user, f.cnpj_id, q) : null;
}

// Trecho SQL para listas de acompanhamentos: "AND ..." que deixa só os que o usuário vê. alias = alias de favoritos;
// p = número do parâmetro que recebe o id do usuário (sempre passe req.user.id nele).
function filtroSql(user, alias, p) {
  // O administrador vê tudo; o parâmetro continua usado (o Postgres recusa parâmetro sobrando).
  if (ehAdmin(user)) return `AND $${p}::int IS NOT NULL`;
  return `AND (${alias}.cnpj_id IS NULL OR EXISTS (SELECT 1 FROM usuario_cnpjs ucv WHERE ucv.cnpj_id = ${alias}.cnpj_id AND ucv.user_id = $${p}))`;
}

// Nível no edital: não acompanhado pela empresa = livre ('editar'); acompanhado = pelo CNPJ do acompanhamento.
async function nivelEdital(user, licitacaoId, q = db) {
  const { rows: [f] } = await q.query('SELECT cnpj_id FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [user.company_id, Number(licitacaoId) || 0]);
  return f ? acesso(user, f.cnpj_id, q) : 'editar';
}

// Editais acompanhados que o usuário NÃO pode ver (CNPJ do acompanhamento sem habilitação). Vazio para o administrador.
// Usado pelo Time de Licitação: os agentes trabalham em tudo, mas não mostram nem comentam esses editais a quem não tem acesso.
async function editaisOcultos(user, q = db) {
  if (ehAdmin(user)) return new Set();
  const { rows } = await q.query(
    `SELECT f.licitacao_id FROM favoritos f
      WHERE f.company_id = $1 AND f.cnpj_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM usuario_cnpjs uc WHERE uc.cnpj_id = f.cnpj_id AND uc.user_id = $2)`, [user.company_id, user.id]);
  return new Set(rows.map((r) => Number(r.licitacao_id)));
}

// Tira da lista os itens de editais ocultos. campo = nome do id da licitação no item.
const semOcultos = (lista, ocultos, campo = 'licitacao_id') => (ocultos.size ? (lista || []).filter((x) => !ocultos.has(Number(x && x[campo]))) : lista || []);

module.exports = { daEmpresa, habilitados, definir, pode, ehAdmin, nivel, acesso, acessoEdital, filtroSql, nivelEdital, editaisOcultos, semOcultos };
