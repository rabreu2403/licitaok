'use strict';
const db = require('./db');

// Contador de perguntas de IA por pessoa, por tipo (chat dos agentes x Sala do Time) e por dia, guardado à
// parte das conversas. "Limpar conversa" apaga o histórico (põe user_id = NULL nas mensagens), mas NÃO zera
// este contador — antes a contagem era feita sobre as próprias mensagens e dava para burlar o limite limpando.
// Registra a tentativa e devolve o total do dia (já incluindo esta). > limite = barrar.
async function registrar(companyId, userId, tipo, q = db) {
  const { rows: [r] } = await q.query(
    `INSERT INTO ia_perguntas_dia (company_id, user_id, tipo, dia, n) VALUES ($1, $2, $3, current_date, 1)
       ON CONFLICT (user_id, tipo, dia) DO UPDATE SET n = ia_perguntas_dia.n + 1 RETURNING n`,
    [companyId, userId, tipo]);
  return r.n;
}

module.exports = { registrar };
