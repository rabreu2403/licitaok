'use strict';
// Carrega .env simples (sem dependência externa) quando existir.
const fs = require('fs');
const path = require('path');
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const int = (v, d) => (v === undefined || v === '' || isNaN(parseInt(v, 10)) ? d : parseInt(v, 10));

const isProd = process.env.NODE_ENV === 'production' || !!process.env.REPLIT_DEPLOYMENT;

module.exports = {
  port: int(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL,
  // Sem o secret em produção: uma chave aleatória a cada início (as pessoas entram de novo após reiniciar). Antes valia um
  // texto fixo, visível no código, com que dava para forjar o cookie de sessão.
  sessionSecret: process.env.SESSION_SECRET || (isProd ? require('crypto').randomBytes(32).toString('hex') : 'dev-inseguro-troque-isto'),
  semSessionSecret: !process.env.SESSION_SECRET,
  isProd,
  platformAdmins: (process.env.PLATFORM_ADMIN_EMAILS || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  allowSignup: (process.env.ALLOW_SIGNUP || 'true').toLowerCase() !== 'false',
  // API de diagnóstico somente leitura (src/diag.js). Sem este secret (ou curto demais), a API fica desligada.
  diagToken: process.env.DIAG_API_TOKEN || '',
  sync: {
    intervalMinutes: int(process.env.SYNC_INTERVAL_MINUTES, 60),
    daysBack: int(process.env.SYNC_DAYS_BACK, 3),
    maxPages: int(process.env.SYNC_MAX_PAGES, 100),
    // Limite de tempo de cada fonte numa coleta (o que chegou até lá fica gravado).
    prazoFonteMinutos: int(process.env.SYNC_PRAZO_FONTE_MIN, 90),
    sources: (process.env.SYNC_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean),
  },
};
