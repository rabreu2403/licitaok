'use strict';
/**
 * Entrar com Google, Apple ou LinkedIn (OpenID Connect, fluxo com código no servidor).
 *
 * - Cada botão só aparece quando os Secrets daquele provedor existem (ver README, "Entrar com Google, Apple e LinkedIn").
 * - A pessoa é reconhecida pelo identificador fixo do provedor (`sub`), nunca só pelo e-mail, que pode mudar de dono.
 * - Só o ID token recebido direto do endereço de tokens do provedor (HTTPS, com o nosso segredo) é aceito. Por isso a
 *   assinatura não é conferida de novo (OpenID Connect Core, 3.1.3.7); emissor, destinatário, prazo e nonce são.
 * - Os tokens do provedor não são guardados.
 */
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const { appUrl } = require('./compartilhar');

const VALIDADE_MS = 10 * 60_000; // prazo para voltar do provedor
const CADASTRO_MS = 60 * 60_000; // prazo para completar o cadastro da empresa depois de se identificar

const env = (n) => String(process.env[n] || '').trim();
// Só nos testes: troca os endereços dos provedores por um servidor local.
const teste = () => (config.isProd ? '' : env('LOGIN_SOCIAL_TESTE_URL'));

const PROVEDORES = {
  google: {
    nome: 'Google', secrets: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    autorizar: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    emissores: ['https://accounts.google.com', 'accounts.google.com'],
    escopo: 'openid email profile', extras: { prompt: 'select_account' }, nonce: true, pkce: true,
  },
  apple: {
    nome: 'Apple', secrets: ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'],
    autorizar: 'https://appleid.apple.com/auth/authorize', token: 'https://appleid.apple.com/auth/token',
    emissores: ['https://appleid.apple.com'],
    // Com escopo, a Apple só responde por POST (form_post): ver a ponte em src/routes/social.js.
    escopo: 'email', extras: { response_mode: 'form_post' }, nonce: true,
  },
  linkedin: {
    nome: 'LinkedIn', secrets: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
    autorizar: 'https://www.linkedin.com/oauth/v2/authorization', token: 'https://www.linkedin.com/oauth/v2/accessToken',
    emissores: ['https://www.linkedin.com', 'https://www.linkedin.com/oauth'],
    escopo: 'openid profile email',
  },
};

const provedor = (id) => (Object.hasOwn(PROVEDORES, id) ? PROVEDORES[id] : null);
const ativo = (id) => !!provedor(id) && PROVEDORES[id].secrets.every((s) => env(s));
/** Provedores configurados, na ordem dos botões. */
const ativos = () => Object.keys(PROVEDORES).filter(ativo).map((id) => ({ id, nome: PROVEDORES[id].nome }));
const retorno = (id) => `${appUrl()}/entrar/${id}/retorno`;
const aleatorio = () => crypto.randomBytes(32).toString('base64url');
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('base64url');

/** O que fica na sessão enquanto a pessoa está no provedor. vincular = id do usuário logado que está ligando a conta. */
const novoPedido = (id, { next = '', vincular = null } = {}) =>
  ({ provedor: id, state: aleatorio(), nonce: aleatorio(), verificador: aleatorio(), next, vincular, ate: Date.now() + VALIDADE_MS });

function urlAutorizacao(pedido) {
  const p = PROVEDORES[pedido.provedor];
  const u = new URL(teste() ? `${teste()}/${pedido.provedor}/autorizar` : p.autorizar);
  const q = { client_id: env(p.secrets[0]), redirect_uri: retorno(pedido.provedor), response_type: 'code', scope: p.escopo, state: pedido.state, ...p.extras };
  if (p.nonce) q.nonce = pedido.nonce;
  if (p.pkce) Object.assign(q, { code_challenge: sha256(pedido.verificador), code_challenge_method: 'S256' });
  // %20 em vez de "+": a Apple não aceita "+" como espaço.
  u.search = Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return u.href;
}

/** O pedido guardado na sessão combina com a volta do provedor? */
function pedidoVale(pedido, id, state) {
  if (!pedido || pedido.provedor !== id || Date.now() > pedido.ate) return false;
  const a = Buffer.from(String(pedido.state)); const b = Buffer.from(String(state || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** A Apple não dá um segredo fixo: é um JWT assinado (ES256) com a chave .p8. Vale 5 minutos e é refeito a cada login. */
function segredoApple(agora = Math.floor(Date.now() / 1000)) {
  // No campo de Secrets a chave pode ter sido colada com "\n" escrito no lugar das quebras, ou numa linha só.
  const miolo = env('APPLE_PRIVATE_KEY').replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const chave = crypto.createPrivateKey({ key: Buffer.from(miolo, 'base64'), format: 'der', type: 'pkcs8' });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const corpo = `${b64({ alg: 'ES256', kid: env('APPLE_KEY_ID') })}.${b64({ iss: env('APPLE_TEAM_ID'), iat: agora, exp: agora + 300, aud: 'https://appleid.apple.com', sub: env('APPLE_CLIENT_ID') })}`;
  return `${corpo}.${crypto.sign('sha256', Buffer.from(corpo), { key: chave, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** Confere o ID token e devolve { sub, email, nome }. O e-mail só vem quando o provedor diz que foi confirmado. */
function lerIdToken(id, idToken, nonce, agora = Date.now()) {
  const p = PROVEDORES[id];
  let c;
  try { c = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')); } catch { throw new Error('ID token ilegível'); }
  if (!c || typeof c !== 'object') throw new Error('ID token ilegível');
  if (!p.emissores.includes(c.iss)) throw new Error('emissor inesperado no ID token');
  if (![].concat(c.aud).includes(env(p.secrets[0]))) throw new Error('ID token de outro aplicativo');
  if (!(Number(c.exp) * 1000 > agora - 60_000)) throw new Error('ID token vencido');
  if (p.nonce && c.nonce !== nonce) throw new Error('nonce não confere');
  if (!c.sub || typeof c.sub !== 'string') throw new Error('ID token sem identificador');
  const confirmado = c.email_verified === true || c.email_verified === 'true'; // a Apple pode mandar como texto
  const email = confirmado && typeof c.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email) ? c.email.trim().toLowerCase() : null;
  return { provedor: id, sub: c.sub, email, nome: String(c.name || '').trim().slice(0, 120) };
}

/** Troca o código recebido pela identidade da pessoa. */
async function identidade(pedido, code) {
  const id = pedido.provedor; const p = PROVEDORES[id];
  const corpo = { grant_type: 'authorization_code', code: String(code), redirect_uri: retorno(id), client_id: env(p.secrets[0]),
    client_secret: id === 'apple' ? segredoApple() : env(p.secrets[1]) };
  if (p.pkce) corpo.code_verifier = pedido.verificador;
  const r = await fetch(teste() ? `${teste()}/${id}/token` : p.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(corpo), redirect: 'error', signal: AbortSignal.timeout(15_000) });
  const j = await r.json().catch(() => ({}));
  // Só o código do erro vai para o log (ex.: invalid_client = secret errado); nunca tokens.
  if (!r.ok || !j.id_token) throw new Error(`o provedor recusou o código (HTTP ${r.status}, ${String(j.error || 'sem ID token').slice(0, 60)})`);
  return lerIdToken(id, j.id_token, pedido.nonce);
}

// ------------------------------------------------------------------ banco
const acharUsuario = async (i) => (await db.query(
  `UPDATE login_social s SET ultimo_uso = now() FROM users u WHERE s.provedor = $1 AND s.sub = $2 AND u.id = s.user_id RETURNING u.*`, [i.provedor, i.sub])).rows[0];
const daPessoa = async (userId) => (await db.query('SELECT id, provedor, email, criado_em FROM login_social WHERE user_id = $1 ORDER BY id', [userId])).rows;

/** Liga a identidade ao usuário. false = ela já está ligada a outra conta do LicitaOK. */
async function vincular(userId, i, c = db) {
  const { rows: [r] } = await c.query(
    `INSERT INTO login_social (user_id, provedor, sub, email, ultimo_uso) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (provedor, sub) DO UPDATE SET ultimo_uso = now() RETURNING user_id`, [userId, i.provedor, i.sub, i.email]);
  return r.user_id === userId;
}

/** Desliga uma identidade. Quem nunca criou senha não pode ficar sem nenhuma forma de entrar. */
async function desvincular(userId, id) {
  return db.tx(async (c) => {
    const { rows: [u] } = await c.query('SELECT sem_senha FROM users WHERE id = $1 FOR UPDATE', [userId]); // dois pedidos juntos: um espera o outro
    const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM login_social WHERE user_id = $1', [userId]);
    if (u.sem_senha && n <= 1) return 'ultima';
    return (await c.query('DELETE FROM login_social WHERE id = $1 AND user_id = $2', [Number(id) || 0, userId])).rowCount ? 'ok' : 'nao_encontrada';
  });
}

/** Hash de uma senha aleatória que ninguém conhece (coluna sem_senha = true). */
const senhaDesconhecida = () => require('bcryptjs').hash(aleatorio(), require('./resetSenha').BCRYPT_CUSTO);

/**
 * Descarta a senha atual. Usado quando a pessoa provou quem é pelo provedor e a senha é temporária, ou foi criada
 * por alguém que nunca confirmou o e-mail (senão quem se cadastrou com o e-mail dos outros continuaria entrando;
 * nesse caso, `semVinculos` também tira as contas que essa pessoa tenha ligado).
 */
async function descartarSenha(userId, { semVinculos = false } = {}) {
  const hash = await senhaDesconhecida();
  await db.tx(async (c) => {
    await c.query('UPDATE users SET password_hash = $2, sem_senha = true, must_change_password = false, senha_temporaria_ate = NULL WHERE id = $1', [userId, hash]);
    await c.query("DELETE FROM session WHERE (sess->>'userId')::int = $1", [userId]);
    if (semVinculos) await c.query('DELETE FROM login_social WHERE user_id = $1', [userId]);
  });
}

/** Contas com poder sobre a plataforma nunca são ligadas só pelo e-mail: precisam entrar com a senha e ligar em Minha conta. */
const contaProtegida = (email, u = null) => config.platformAdmins.includes(String(email || '').toLowerCase()) || !!(u && (u.is_platform_admin || u.is_suporte));

// Identidade à espera do cadastro da empresa (fica na sessão).
const paraCadastro = (i) => ({ ...i, nomeProvedor: PROVEDORES[i.provedor].nome, ate: Date.now() + CADASTRO_MS });
const cadastroPendente = (req) => { const p = req.session.socialNovo; return p && Date.now() < p.ate ? p : null; };

module.exports = { PROVEDORES, provedor, ativo, ativos, retorno, novoPedido, urlAutorizacao, pedidoVale, segredoApple, lerIdToken, identidade,
  acharUsuario, daPessoa, vincular, desvincular, senhaDesconhecida, descartarSenha, contaProtegida, paraCadastro, cadastroPendente };
