'use strict';
/**
 * API de diagnóstico SOMENTE LEITURA (para o Claude consultar a base de produção ao investigar problemas).
 *
 * Travas, todas ao mesmo tempo:
 *  1. Desligada se o secret DIAG_API_TOKEN não existir (ou tiver menos de 32 caracteres). Responde 404.
 *  2. Cada chamada precisa do cabeçalho "Authorization: Bearer <DIAG_API_TOKEN>" (nunca na URL).
 *  3. Cada consulta roda numa conexão própria, numa transação READ ONLY que termina sempre em ROLLBACK,
 *     com tempo máximo (statement_timeout) e limite de linhas; a conexão é fechada no fim.
 *  4. A conexão entra direto como o papel "licitaok_diag" (ou, se o banco não deixar, troca para ele com SET LOCAL ROLE), criado aqui ao iniciar,
 *     que só tem SELECT nas colunas permitidas: senhas, hashes, tokens, sessões, e-mails, WhatsApp, nomes
 *     de usuários e arquivos (bytea) ficam de fora. Sem esse papel, a consulta SQL livre fica bloqueada.
 *  5. SQL livre: um único comando SELECT/WITH/EXPLAIN/TABLE/VALUES, sem funções administrativas.
 *  6. Toda chamada fica registrada na tabela diag_consultas (Plataforma > API de diagnóstico) e no console.
 */
const crypto = require('crypto');
const express = require('express');
const { Client } = require('pg');
const config = require('./config');
const db = require('./db');

const PAPEL = 'licitaok_diag';
const TEMPO_MAXIMO_MS = 15000;
const LIMITE_PADRAO = 200;
const LIMITE_MAXIMO = 1000;
const TEXTO_MAXIMO = 4000;      // caracteres por valor
const RESPOSTA_MAXIMA = 2_000_000; // bytes aproximados por resposta

// ---------------------------------------------------------------- o que fica escondido
const TABELAS_PROIBIDAS = new Set(['session', 'whatsapp_auth', 'senha_resets', 'login_social']);
const COLUNAS_PROIBIDAS = { users: ['name', 'email', 'whatsapp'], perfil_historico: ['user_nome'], emails_enviados: ['para'], chamados: ['navegador'] };
const NOME_SENSIVEL = /(password|senha|hash|token|secret|segredo|^sess$|^sid$|e_?mail|whatsapp|telefone|celular|^cpf|^ip$|api_?key|credencia)/i;
const TIPOS_PROIBIDOS = new Set(['bytea']);
const COLUNAS_LIBERADAS = new Set(['must_change_password', 'alerta_whatsapp', 'whatsapp_desde']); // só preferências, sem dado pessoal

function colunaVisivel(tabela, coluna, tipo) {
  if (TABELAS_PROIBIDAS.has(tabela)) return false;
  if ((COLUNAS_PROIBIDAS[tabela] || []).includes(coluna)) return false;
  if (TIPOS_PROIBIDOS.has(tipo)) return false;
  if (COLUNAS_LIBERADAS.has(coluna)) return true;
  return !NOME_SENSIVEL.test(coluna);
}

// ---------------------------------------------------------------- token
function ativa() { return String(config.diagToken || '').length >= 32; }

function tokenConfere(enviado) {
  if (!ativa() || !enviado) return false;
  const a = crypto.createHash('sha256').update(String(enviado)).digest();
  const b = crypto.createHash('sha256').update(String(config.diagToken)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- papel só de leitura
let papelPronto = false;
let papelErro = 'ainda não preparado';
// Conexão entrando direto como licitaok_diag. Assim a consulta não tem para qual papel voltar: mesmo que passe da
// validação, não alcança as colunas escondidas. Se o banco não deixar, vale o jeito antigo (SET LOCAL ROLE).
let conexaoDireta = null;
const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

/** Cria o papel licitaok_diag (se faltar) e acerta as permissões coluna a coluna. Roda ao iniciar o app. */
async function prepararPapel() {
  const c = await db.pool.connect();
  try {
    await c.query("SET lock_timeout = '3s'");
    const { rows: [existe] } = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [PAPEL]);
    if (!existe) await c.query(`CREATE ROLE ${PAPEL} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    // O usuário do app precisa poder "virar" esse papel dentro da transação.
    if (!(await consegueTrocarPapel(c))) {
      await c.query(`GRANT ${PAPEL} TO CURRENT_USER`);
      if (!(await consegueTrocarPapel(c))) throw new Error('o usuário do banco não consegue assumir o papel de leitura');
    }
    await c.query(`GRANT USAGE ON SCHEMA public TO ${PAPEL}`);
    const { rows: cols } = await c.query(`
      SELECT c.relname AS tabela, a.attname AS coluna, format_type(a.atttypid, NULL) AS tipo,
             has_column_privilege($1, c.oid, a.attnum, 'SELECT') AS tem
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')`, [PAPEL]);
    const { rows: tabelasInteiras } = await c.query(`
      SELECT c.relname AS tabela FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') AND has_table_privilege($1, c.oid, 'SELECT')`, [PAPEL]);
    // Permissão de tabela inteira liberaria colunas proibidas: só usamos permissão por coluna.
    for (const t of tabelasInteiras) await c.query(`REVOKE SELECT ON ${ident(t.tabela)} FROM ${PAPEL}`);
    const revogadas = new Set(tabelasInteiras.map((t) => t.tabela));
    const dar = {}; const tirar = {};
    for (const col of cols) {
      const tem = col.tem && !revogadas.has(col.tabela);
      const pode = colunaVisivel(col.tabela, col.coluna, col.tipo);
      if (pode && !tem) (dar[col.tabela] = dar[col.tabela] || []).push(col.coluna);
      if (!pode && tem) (tirar[col.tabela] = tirar[col.tabela] || []).push(col.coluna);
    }
    for (const [t, cs] of Object.entries(tirar)) await c.query(`REVOKE SELECT (${cs.map(ident).join(', ')}) ON ${ident(t)} FROM ${PAPEL}`);
    for (const [t, cs] of Object.entries(dar)) await c.query(`GRANT SELECT (${cs.map(ident).join(', ')}) ON ${ident(t)} TO ${PAPEL}`);
    papelPronto = true; papelErro = null;
    conexaoDireta = await prepararLogin(c);
    const n = Object.values(dar).flat().length + Object.values(tirar).flat().length;
    if (n) console.log(`[diag] papel ${PAPEL} pronto (${n} permissão(ões) de coluna ajustada(s)).`);
  } catch (e) {
    papelPronto = false; papelErro = e.message;
    console.warn(`[diag] papel só de leitura indisponível (${e.message}). A consulta SQL livre fica bloqueada; os relatórios fixos continuam.`);
  } finally {
    c.release();
  }
}

/** Libera o login do papel e testa a conexão. A senha sai do token e do endereço do banco: não precisa ser guardada. */
async function prepararLogin(c) {
  try {
    const senha = crypto.createHmac('sha256', String(config.diagToken)).update(`${PAPEL}|${config.databaseUrl}`).digest('base64url');
    const u = new URL(config.databaseUrl);
    u.username = PAPEL; u.password = senha;
    const cx = { ...db.conexao, connectionString: u.toString() };
    await c.query(`ALTER ROLE ${PAPEL} LOGIN PASSWORD '${senha}' CONNECTION LIMIT 10`);
    const t = new Client({ ...cx, connectionTimeoutMillis: 5000 });
    t.on('error', () => {});
    try {
      await t.connect();
      const { rows: [r] } = await t.query('SELECT session_user::text AS s, (SELECT count(*)::int FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)) AS n', [PAPEL]);
      if (r.s !== PAPEL || r.n) throw new Error('a conexão não ficou só com o papel de leitura');
    } finally { await t.end().catch(() => {}); }
    return cx;
  } catch (e) {
    console.warn(`[diag] conexão própria do papel de leitura indisponível (${e.message}); segue trocando de papel dentro da conexão do app.`);
    return null;
  }
}

async function consegueTrocarPapel(c) {
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${PAPEL}`);
    return true;
  } catch {
    return false;
  } finally {
    await c.query('ROLLBACK').catch(() => {});
  }
}

// ---------------------------------------------------------------- execução
function limpaValor(v) {
  if (v == null) return v;
  if (Buffer.isBuffer(v)) return `[binário ${v.length} bytes]`;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return v.length > TEXTO_MAXIMO ? `${v.slice(0, TEXTO_MAXIMO)}… [+${v.length - TEXTO_MAXIMO} caracteres]` : v;
  if (typeof v === 'object') {
    const s = JSON.stringify(v);
    return s.length > TEXTO_MAXIMO ? `${s.slice(0, TEXTO_MAXIMO)}… [+${s.length - TEXTO_MAXIMO} caracteres]` : v;
  }
  return v;
}

/**
 * Roda UMA consulta numa conexão nova, em transação READ ONLY com tempo máximo, e devolve no máximo `limite` linhas.
 * `exigirPapel`: true para SQL livre (sem o papel restrito, recusa).
 */
async function executar(sql, params = [], { limite = LIMITE_PADRAO, exigirPapel = false } = {}) {
  if (exigirPapel && !papelPronto) {
    const e = new Error(`Consulta SQL livre bloqueada: o papel só de leitura não está pronto (${papelErro}). Use os relatórios fixos.`);
    e.status = 503; throw e;
  }
  const c = new Client({ ...(conexaoDireta || db.conexao), application_name: 'licitaok-diag', statement_timeout: TEMPO_MAXIMO_MS, query_timeout: TEMPO_MAXIMO_MS + 2000 });
  await c.connect();
  try {
    await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await c.query(`SET LOCAL statement_timeout = ${TEMPO_MAXIMO_MS}`);
    await c.query("SET LOCAL lock_timeout = '2s'");
    await c.query("SET LOCAL idle_in_transaction_session_timeout = '30s'");
    if (papelPronto && !conexaoDireta) await c.query(`SET LOCAL ROLE ${PAPEL}`);
    const r = await c.query({ text: sql, values: params, rowMode: 'array', queryMode: 'extended' });
    const colunas = r.fields.map((f) => f.name);
    let linhas = r.rows.slice(0, limite).map((l) => l.map(limpaValor));
    let cortado = r.rows.length > limite;
    // Corte por tamanho da resposta.
    let tam = 0;
    for (let i = 0; i < linhas.length; i++) {
      tam += JSON.stringify(linhas[i]).length;
      if (tam > RESPOSTA_MAXIMA) { linhas = linhas.slice(0, i); cortado = true; break; }
    }
    return { colunas, linhas, total_linhas: linhas.length, cortado };
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end().catch(() => {});
  }
}

// ---------------------------------------------------------------- validação do SQL livre
const PROIBIDO = /\b(set_config|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_promote|pg_sleep\w*|pg_(try_)?advisory\w*|lo_\w+|pg_read_\w+|pg_ls_\w+|pg_stat_file|pg_file_\w+|dblink\w*|pg_notify|pg_logical_\w+|pg_replication_\w+|pg_create_\w+|pg_drop_\w+|pg_switch_\w+|pg_stat_reset\w*|pg_import_\w+|query_to_xml\w*|table_to_xml\w*|cursor_to_xml\w*|database_to_xml\w*|schema_to_xml\w*|ts_stat|ts_rewrite|current_setting|pg_backend_pid)\b/i;

/**
 * O SQL sem comentários e com os textos trocados por '', lido caractere a caractere como o Postgres faz. Com expressões
 * regulares separadas dava para esconder uma função proibida dentro do que parecia texto ou comentário (dez/2026).
 * Lança erro no que não é preciso num diagnóstico e só complica a leitura: textos E'...' e U&'...', e aspas sem fim.
 */
function semComentariosNemTextos(sql) {
  const s = String(sql);
  const recusa = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  let out = '';
  let i = 0;
  const ateAspas = (q) => { // i está na aspa de abertura; devolve o conteúdo e deixa i depois da de fechamento
    let txt = '';
    for (i++; i < s.length; i++) {
      if (s[i] !== q) { txt += s[i]; continue; }
      if (s[i + 1] === q) { txt += q; i++; continue; }
      i++;
      return txt;
    }
    return recusa('Aspas sem fechamento.');
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      if (/(^|[^\w$])(e|u&)$/i.test(out)) recusa("Textos E'...' e U&'...' não são aceitos: use aspas simples comuns.");
      ateAspas("'");
      out += "''";
    } else if (c === '"') {
      if (/(^|[^\w$])u&$/i.test(out)) recusa('Identificadores U&"..." não são aceitos.');
      out += ` "${ateAspas('"')}" `;
    } else if (s.startsWith('--', i)) {
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
      out += ' ';
    } else if (s.startsWith('/*', i)) {
      let nivel = 0; // no Postgres um comentário pode ter outro dentro
      do {
        if (s.startsWith('/*', i)) { nivel++; i += 2; } else if (s.startsWith('*/', i)) { nivel--; i += 2; } else i++;
      } while (nivel && i < s.length);
      if (nivel) recusa('Comentário sem fechamento.');
      out += ' ';
    } else if (c === '$' && !/[\w$\u0080-\uffff]$/.test(out) && /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.test(s.slice(i, i + 80))) {
      const [marca] = /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(s.slice(i, i + 80));
      const fim = s.indexOf(marca, i + marca.length);
      if (fim < 0) recusa('Texto $$ sem fechamento.');
      i = fim + marca.length;
      out += "''";
    } else { out += c; i++; }
  }
  return out;
}

/** Devolve { sql, explain } pronto para rodar, ou lança erro com o motivo. */
function validarSql(bruto, limite) {
  let sql = String(bruto || '').trim().replace(/;+\s*$/, '');
  if (!sql) throw Object.assign(new Error('Informe o SQL em "sql".'), { status: 400 });
  if (sql.length > 20000) throw Object.assign(new Error('SQL grande demais (máx. 20.000 caracteres).'), { status: 400 });
  const limpo = semComentariosNemTextos(sql);
  if (limpo.includes(';')) throw Object.assign(new Error('Só um comando por vez (sem ";").'), { status: 400 });
  const normal = limpo.replace(/"/g, '');
  const primeira = (normal.trim().match(/^\(*\s*(\w+)/) || [])[1] || '';
  if (!/^(select|with|explain|table|values)$/i.test(primeira)) throw Object.assign(new Error('Só consultas de leitura: SELECT, WITH, EXPLAIN, TABLE ou VALUES.'), { status: 400 });
  const proibido = normal.match(PROIBIDO);
  if (proibido) throw Object.assign(new Error(`Função não permitida na API de diagnóstico: ${proibido[1]}.`), { status: 400 });
  if (/\binto\b/i.test(normal) && /^select$/i.test(primeira)) throw Object.assign(new Error('SELECT ... INTO não é permitido.'), { status: 400 });
  if (/^explain$/i.test(primeira)) return { sql, explain: true };
  return { sql: `SELECT * FROM (\n${sql}\n) AS _diag LIMIT ${limite + 1}`, explain: false };
}

// ---------------------------------------------------------------- registro
async function registrar(req, rota, sql, resultado, ms, erro) {
  const ip = req.ip;
  console.log(`[diag] ${rota} ${erro ? 'ERRO ' + erro : (resultado ? resultado.total_linhas + ' linha(s)' : '')} ${ms}ms${sql ? ' | ' + sql.replace(/\s+/g, ' ').slice(0, 300) : ''}`);
  db.query('INSERT INTO diag_consultas (rota, sql, linhas, ms, erro, ip) VALUES ($1, $2, $3, $4, $5, $6)',
    [rota, sql ? sql.slice(0, 20000) : null, resultado ? resultado.total_linhas : null, ms, erro ? String(erro).slice(0, 1000) : null, ip])
    .catch((e) => console.warn('[diag] não consegui registrar a consulta:', e.message));
}

// ---------------------------------------------------------------- limitadores
const falhas = new Map(); // ip -> { n, desde }
let janela = { desde: Date.now(), n: 0 };
function limitar(req, res, next) {
  const agora = Date.now();
  const f = falhas.get(req.ip);
  if (f && agora - f.desde < 15 * 60_000 && f.n >= 10) return res.status(429).json({ erro: 'Muitas tentativas com token errado. Aguarde 15 minutos.' });
  if (agora - janela.desde > 60_000) janela = { desde: agora, n: 0 };
  if (++janela.n > 120) return res.status(429).json({ erro: 'Limite de 120 consultas por minuto.' });
  next();
}
function autenticar(req, res, next) {
  const m = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (tokenConfere(m && m[1].trim())) { falhas.delete(req.ip); return next(); }
  const agora = Date.now();
  const f = falhas.get(req.ip);
  if (!f || agora - f.desde > 15 * 60_000) falhas.set(req.ip, { n: 1, desde: agora }); else f.n++;
  console.warn(`[diag] token inválido (ip ${req.ip})`);
  return res.status(401).json({ erro: 'Token ausente ou inválido. Envie o cabeçalho Authorization: Bearer <DIAG_API_TOKEN>.' });
}

// ---------------------------------------------------------------- rotas
const router = express.Router();
router.use('/diag', (req, res, next) => {
  if (!ativa()) return res.status(404).json({ erro: 'API de diagnóstico desligada (defina o secret DIAG_API_TOKEN com 32+ caracteres).' });
  res.set('Cache-Control', 'no-store');
  next();
}, limitar, autenticar, express.json({ limit: '100kb' }));

const lim = (v) => Math.max(1, Math.min(LIMITE_MAXIMO, parseInt(v, 10) || LIMITE_PADRAO));
const num = (v) => (/^\d{1,18}$/.test(String(v)) ? String(v) : null);

/** Envolve um relatório: mede, registra e responde em JSON. `partes` = { nome: [sql, params] }. */
function relatorio(nome, montar) {
  return async (req, res) => {
    const t0 = Date.now();
    let partes;
    try {
      partes = montar(req);
      const saida = {};
      for (const [k, [sql, params]] of Object.entries(partes)) saida[k] = await executar(sql, params, { limite: lim(req.query.limite) });
      const linhas = Object.values(saida).reduce((s, r) => s + r.total_linhas, 0);
      registrar(req, `${req.method} ${req.originalUrl}`, null, { total_linhas: linhas }, Date.now() - t0, null);
      res.json(saida);
    } catch (e) {
      registrar(req, `${req.method} ${req.originalUrl}`, null, null, Date.now() - t0, e.message);
      res.status(e.status || 400).json({ erro: e.message });
    }
  };
}

router.get('/diag', (req, res) => {
  res.json({
    sobre: 'API de diagnóstico somente leitura do LicitaOK. Toda chamada é registrada.',
    papel_somente_leitura: papelPronto ? 'pronto' : `indisponível: ${papelErro}`,
    limites: { tempo_maximo_ms: TEMPO_MAXIMO_MS, linhas_padrao: LIMITE_PADRAO, linhas_maximo: LIMITE_MAXIMO, caracteres_por_valor: TEXTO_MAXIMO },
    rotas: {
      'GET /diag/processo': 'desempenho do servidor: atraso (servidor ocupado), memória, conexões do banco e páginas lentas',
      'GET /diag/componentes?periodo=24h': 'desempenho por componente (telas, servidor, banco, coleta, IA, envios); periodo = 1h, 24h, 7d ou 30d',
      'GET /diag/tabelas': 'tabelas, linhas estimadas e colunas (visivel=false: escondida)',
      'GET /diag/fontes': 'fontes e as últimas coletas de cada uma',
      'GET /diag/saida-br': 'saída pelo Brasil (VPN/proxy): ligada?, último teste (IP/país) e sites que só abriram por ela; ?testar=1 testa agora',
      'GET /diag/buscar?url=...': 'lê uma página pública pelo servidor (com a saída pelo Brasil se o site recusar; &br=1 força o Brasil; &max=caracteres). POST com {url, metodo, corpo, cabecalhos, br} para formulários de busca',
      'GET /diag/licitacao/:id': 'licitação, notas de aderência por CNPJ, avisos de diário ligados e arquivos',
      'GET /diag/empresa/:id': 'perfil da empresa, CNPJs e distribuição das notas',
      'POST /diag/sql': 'corpo JSON {"sql": "SELECT ...", "params": [], "limite": 200}; um comando de leitura',
      'GET /diag/sql?q=SELECT...': 'o mesmo, pela URL (para consultas curtas)',
      'GET /diag/semantica': 'filtro por significado: chave Voyage configurada?, editais com vetor, limiar e teste de cada CNPJ',
    },
  });
});

router.get('/diag/processo', (req, res) => {
  const t0 = Date.now();
  registrar(req, `${req.method} /diag/processo`, null, null, Date.now() - t0, null);
  res.json(require('./desempenho').situacao());
});

router.get('/diag/componentes', async (req, res) => {
  const t0 = Date.now();
  try {
    const { grupos, periodo, desde, atencao, vitais, postgres } = await require('./componentes').painel(String(req.query.periodo || '24h'));
    registrar(req, `${req.method} /diag/componentes`, null, null, Date.now() - t0, null);
    res.json({ sobre: 'Tempos em ms. p95 = 95% das vezes em até esse tempo.', periodo, medindo_desde: desde, vitais, postgres, atencao: atencao.map((c) => c.id), grupos });
  } catch (e) {
    registrar(req, `${req.method} /diag/componentes`, null, null, Date.now() - t0, e.message);
    res.status(500).json({ erro: e.message });
  }
});

router.get('/diag/saida-br', async (req, res) => {
  const t0 = Date.now();
  const br = require('./sources/proxy-br');
  if (req.query.testar) await br.testar().catch(() => {});
  registrar(req, `${req.method} /diag/saida-br`, null, null, Date.now() - t0, null);
  res.json(br.situacao());
});

// Lê uma página pública pelo servidor, para conferir o formato de um portal que só abre do Brasil (ex.: Licitações
// CAIXA) antes de escrever o adaptador. Só endereços públicos (url-segura), até 5 MB, 30 s; nada é gravado.
async function buscarPagina(req, res) {
  const t0 = Date.now();
  const p = req.method === 'POST' ? (req.body || {}) : req.query;
  const url = String(p.url || '');
  const max = Math.max(1000, Math.min(1_000_000, parseInt(p.max, 10) || 100_000));
  try {
    if (!url) throw Object.assign(new Error('informe url'), { status: 400 });
    const metodo = String(p.metodo || req.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'HEAD'].includes(metodo)) throw Object.assign(new Error('metodo: GET, POST ou HEAD'), { status: 400 });
    const cab = p.cabecalhos && typeof p.cabecalhos === 'object' ? p.cabecalhos : {};
    const br = require('./sources/proxy-br');
    const pedir = () => require('./sources/url-segura').requisitar(url, { metodo, corpo: p.corpo, cabecalhos: cab, timeoutMs: 30000 });
    const forcar = p.br === true || p.br === '1' || p.br === 'true';
    const r = forcar ? await br.comFonte({ config: { proxy_br: true } }, pedir) : await pedir();
    registrar(req, `${req.method} /diag/buscar ${url.slice(0, 300)}`, null, { status: r.status }, Date.now() - t0, null);
    res.json({ status: r.status, tipo: r.tipo, url_final: r.url, tamanho: r.texto.length, cortado: r.texto.length > max, ms: Date.now() - t0, texto: r.texto.slice(0, max) });
  } catch (e) {
    registrar(req, `${req.method} /diag/buscar ${url.slice(0, 300)}`, null, null, Date.now() - t0, e.message);
    res.status(e.status || 502).json({ erro: e.message });
  }
}
router.get('/diag/buscar', buscarPagina);
router.post('/diag/buscar', buscarPagina);

router.get('/diag/tabelas', relatorio('tabelas', () => ({
  tabelas: [`
    SELECT c.relname AS tabela, c.reltuples::bigint AS linhas_estimadas,
           json_agg(json_build_object('coluna', a.attname, 'tipo', format_type(a.atttypid, a.atttypmod),
                    'visivel', has_column_privilege('${PAPEL}', c.oid, a.attnum, 'SELECT')) ORDER BY a.attnum) AS colunas
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
     GROUP BY c.oid, c.relname, c.reltuples ORDER BY c.relname`, []],
})));

router.get('/diag/fontes', relatorio('fontes', () => ({
  // config pode conter tokens (cabeçalhos de autenticação etc.); remove as chaves sensíveis antes de expor.
  fontes: ["SELECT id, slug, nome, tipo, (config - ARRAY['cabecalhos','headers','token','senha','password','authorization','auth','cookie']) AS config, ativo, site, created_at FROM fontes ORDER BY id", []],
  coletas: [`
    SELECT fonte, id, started_at, finished_at, status, recebidos, novos, left(mensagem, 600) AS mensagem
      FROM (SELECT s.*, row_number() OVER (PARTITION BY fonte ORDER BY id DESC) AS n FROM sync_runs s) x
     WHERE n <= 5 ORDER BY fonte, id DESC`, []],
})));

router.get('/diag/licitacao/:id', relatorio('licitacao', (req) => {
  const id = num(req.params.id);
  if (!id) throw Object.assign(new Error('id inválido'), { status: 400 });
  return {
    licitacao: [`SELECT to_jsonb(l) - 'busca' - 'busca_simples' - 'raw' AS licitacao, l.raw FROM licitacoes l WHERE l.id = $1`, [id]],
    aderencias: [`
      SELECT a.company_id, c.name AS empresa, a.cnpj_id, e.cnpj, a.nota, a.termos, a.motivo, a.especiais, a.catalogo, a.verificar, a.calculado_em
        FROM aderencias a JOIN companies c ON c.id = a.company_id JOIN empresa_cnpjs e ON e.id = a.cnpj_id
       WHERE a.licitacao_id = $1 ORDER BY a.nota DESC, a.company_id`, [id]],
    avisos_diario: [`SELECT id, chave, fonte, numero, processo, left(objeto, 500) AS objeto, orgao_nome, uf, data_publicacao, link, plataforma, casado_em, duplicata_mantida
                       FROM avisos_diario WHERE licitacao_id = $1 ORDER BY id`, [id]],
    arquivos: [`SELECT id, tipo, titulo, url_origem, tamanho, (conteudo IS NOT NULL) AS tem_conteudo, criado_em FROM licitacao_arquivos WHERE licitacao_id = $1 ORDER BY ordem, id`, [id]],
    acompanhamento: [`SELECT company_id, count(*) AS n FROM favoritos WHERE licitacao_id = $1 GROUP BY company_id`, [id]],
    irrelevantes: [`SELECT company_id, cnpj_id, nota_anterior, motivo_anterior, motivo_tipo, termos_fracos, excluir, comentario, criado_em FROM irrelevantes WHERE licitacao_id = $1`, [id]],
  };
}));

router.get('/diag/empresa/:id', relatorio('empresa', (req) => {
  const id = num(req.params.id);
  if (!id) throw Object.assign(new Error('id inválido'), { status: 400 });
  return {
    empresa: [`SELECT id, name, cnpj, plano, plano_desde, palavras_chave, palavras_excluir, palavras_especiais, palavras_combinadas, ufs_interesse,
                      licitante_classificacoes, licitante_esferas, licitante_administracoes, licitante_modalidades, created_at
                 FROM companies WHERE id = $1`, [id]],
    cnpjs: [`SELECT id, cnpj, razao_social, nome_fantasia, uf, municipio, situacao, cnaes, palavras_chave, termos_fracos, palavras_excluir, site,
                    pontuado_ate, pontuado_assinatura, catalogo_gerado_em, catalogo_erro, left(catalogo_resumo, 1000) AS catalogo_resumo
               FROM empresa_cnpjs WHERE company_id = $1 ORDER BY id`, [id]],
    categorias: ['SELECT * FROM cnpj_categorias WHERE cnpj_id IN (SELECT id FROM empresa_cnpjs WHERE company_id = $1)', [id]],
    notas: ['SELECT nota, verificar, count(*) AS n FROM aderencias WHERE company_id = $1 GROUP BY nota, verificar ORDER BY nota DESC', [id]],
    usuarios: ['SELECT id, role, active, is_platform_admin, last_login_at FROM users WHERE company_id = $1 ORDER BY id', [id]],
  };
}));

async function sqlLivre(req, res) {
  const t0 = Date.now();
  const corpo = req.method === 'POST' ? (req.body || {}) : { sql: req.query.q, limite: req.query.limite };
  const limite = lim(corpo.limite);
  let sql = String(corpo.sql || '');
  try {
    const params = Array.isArray(corpo.params) ? corpo.params.slice(0, 50).map((p) => (p == null ? null : String(p))) : [];
    const v = validarSql(sql, limite);
    const r = await executar(v.sql, params, { limite, exigirPapel: true });
    registrar(req, `${req.method} /diag/sql`, sql, r, Date.now() - t0, null);
    res.json(r);
  } catch (e) {
    registrar(req, `${req.method} /diag/sql`, sql, null, Date.now() - t0, e.message);
    const dica = e.code === '42501' ? ' Algumas colunas/tabelas são escondidas (dados pessoais e segredos): liste as colunas no SELECT em vez de "*". Veja GET /diag/tabelas.' : '';
    res.status(e.status || 400).json({ erro: e.message + dica, ...(e.code ? { codigo_pg: e.code } : {}) });
  }
}
router.get('/diag/semantica', async (req, res) => {
  const t0 = Date.now();
  try {
    const out = await require('./semantica').situacao();
    registrar(req, `${req.method} /diag/semantica`, null, null, Date.now() - t0, null);
    res.json(out);
  } catch (e) {
    registrar(req, `${req.method} /diag/semantica`, null, null, Date.now() - t0, e.message);
    res.status(500).json({ erro: e.message });
  }
});
router.get('/diag/sql', sqlLivre);
router.post('/diag/sql', sqlLivre);

// eslint-disable-next-line no-unused-vars
router.use('/diag', (err, req, res, next) => res.status(err.status || 400).json({ erro: err.type === 'entity.parse.failed' ? 'JSON inválido no corpo.' : String(err.message || err) }));
router.use('/diag', (req, res) => res.status(404).json({ erro: 'Rota não existe. Veja GET /diag.' }));

function situacao() { return { ativa: ativa(), papelPronto, papelErro }; }

module.exports = { router, prepararPapel, validarSql, colunaVisivel, tokenConfere, situacao, PAPEL };
