'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

if (!config.databaseUrl) {
  console.error('\n[ERRO] DATABASE_URL não definido. No Replit, adicione um banco PostgreSQL (aba "Database").\n');
  process.exit(1);
}

const needsSsl = /sslmode=require|neon\.tech|replit/.test(config.databaseUrl);
// Mesma conexão do app; a API de diagnóstico (src/diag.js) abre conexões avulsas com ela.
const conexao = {
  connectionString: config.databaseUrl,
  // DB_SSL_VERIFICAR=1 confere o certificado do banco (ligar se o banco for externo e tiver certificado reconhecido).
  ssl: needsSsl ? { rejectUnauthorized: process.env.DB_SSL_VERIFICAR === '1' } : undefined,
};
// 20 conexões (eram 10): as páginas dividem o pool com as tarefas de fundo (coleta, aderência, sondagem...).
const pool = new Pool({ ...conexao, max: Number(process.env.DB_POOL_MAX || 20) });
// Monitor por componente (src/componentes.js): mede cada consulta, de todas as conexões do pool.
pool.on('connect', require('./componentes').medirConexao);
pool.on('error', (e) => console.error('[db] conexão parada caiu:', e.message)); // não derruba o app

async function query(text, params) {
  return pool.query(text, params);
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  // Proteção: o schema só pode criar o que falta. Se alguém colocar DROP/DELETE/TRUNCATE/UPDATE etc., não roda.
  require('./seguranca-sql').exigirSeguro(sql);
  await pool.query(sql); // vários comandos numa só chamada = uma transação: se algo falhar, nada muda.
}

module.exports = { conexao, pool, query, tx, migrate };
