'use strict';
const crypto = require('crypto');
const db = require('./db');

// Carrega o usuário logado (e sua empresa) em req.user / res.locals.user.
async function loadUser(req, res, next) {
  res.locals.user = null;
  res.locals.path = req.path;
  res.locals.urlAtual = req.originalUrl; // para formulários voltarem à mesma página (o helmet não envia Referer)
  if (!req.session.userId) return next();
  try {
    const { rows } = await db.query(
      `SELECT u.id, u.name, u.email, u.role, u.active, u.whatsapp, u.alerta_whatsapp, u.alerta_nota_minima, u.must_change_password, u.is_platform_admin, u.is_suporte, u.gerente_bid, u.equipe_analise, u.equipe_juridica, u.layout,
              c.id AS company_id, c.name AS company_name, c.plano, c.plano_desde
         FROM users u JOIN companies c ON c.id = u.company_id
        WHERE u.id = $1`,
      [req.session.userId],
    );
    const u = rows[0];
    if (!u || !u.active) {
      req.session.destroy(() => {});
      return res.redirect('/login');
    }
    u.plano_nome = require('./planos').plano(u.plano).nome;
    req.user = u;
    res.locals.user = u;
    next();
  } catch (e) {
    next(e);
  }
}

function requireLogin(req, res, next) {
  if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  if (req.user.must_change_password && !['/conta', '/conta/senha', '/logout'].includes(req.path)) {
    flash(req, 'aviso', 'Defina uma nova senha para continuar.');
    return res.redirect('/conta');
  }
  next();
}

function requireCompanyAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Somente o administrador da empresa pode acessar esta página.' });
  next();
}

function requirePlatformAdmin(req, res, next) {
  if (!req.user || !req.user.is_platform_admin) return res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Somente administradores da plataforma podem acessar esta página.' });
  next();
}

// CSRF: token por sessão, enviado em todos os formulários POST como _csrf.
function csrf(req, res, next) {
  // O token só é criado quando a tela usa. Antes todo pedido sem sessão (robôs, página inicial, redirecionamentos)
  // gravava uma linha na tabela session.
  const token = () => {
    if (!req.session) return '';
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
    return req.session.csrf;
  };
  res.locals.csrf = req.session.csrf || { toString: token, toJSON: token };
  if (req.method === 'POST') {
    // Formulários com arquivo (multipart) enviam o token na URL, pois o corpo ainda não foi lido aqui.
    const sent = (req.body && req.body._csrf) || req.query._csrf || req.get('x-csrf-token');
    if (!sent || sent !== req.session.csrf) {
      Object.assign(res.locals, { user: null, path: req.path, flash: [] }); // usuário e avisos ainda não foram carregados aqui
      return res.status(403).render('erro', { titulo: 'Sessão expirada', mensagem: 'Recarregue a página e tente novamente.' });
    }
  }
  next();
}

function flash(req, tipo, msg) {
  req.session.flash = req.session.flash || [];
  req.session.flash.push({ tipo, msg });
}
function flashLocals(req, res, next) {
  res.locals.flash = req.session.flash || [];
  delete req.session.flash;
  next();
}

// Limitador de tentativas de login erradas (em memória, janelas de 15 minutos): por IP + e-mail, só por IP (uma senha
// testada em muitos e-mails) e só por e-mail (muitos IPs contra uma conta). Entrar com sucesso devolve a tentativa.
const JANELA_LOGIN = 15 * 60_000;
const LIMITES_LOGIN = { par: 10, ip: 50, email: 50 };
const tentativas = new Map();
function loginLimiter(req, res, next) {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 200);
  const agora = Date.now();
  if (tentativas.size > 20_000) for (const [k, t] of tentativas) if (agora - t.desde > JANELA_LOGIN) tentativas.delete(k);
  const chaves = [[`par|${req.ip}|${email}`, LIMITES_LOGIN.par], [`ip|${req.ip}`, LIMITES_LOGIN.ip], [`email|${email}`, LIMITES_LOGIN.email]];
  const usos = chaves.map(([k, max]) => {
    let t = tentativas.get(k);
    if (!t || agora - t.desde > JANELA_LOGIN) t = { n: 0, desde: agora };
    return { k, t, max };
  });
  if (usos.some(({ t, max }) => t.n >= max)) return res.status(429).render('login', { erro: 'Muitas tentativas. Aguarde 15 minutos.', email, next: '' });
  for (const { k, t } of usos) { t.n++; tentativas.set(k, t); }
  req.resetLoginLimiter = () => {
    tentativas.delete(usos[0].k);
    for (const { t } of usos.slice(1)) t.n = Math.max(0, t.n - 1);
  };
  next();
}

/** Roda middlewares que só preenchem res.locals ao mesmo tempo (cada um espera o banco; em fila, somavam-se). */
function emParalelo(...lista) {
  return (req, res, next) => {
    Promise.all(lista.map((mw) => new Promise((ok, erro) => { Promise.resolve(mw(req, res, (e) => (e ? erro(e) : ok()))).catch(erro); })))
      .then(() => next(), next);
  };
}

// Os números do menu (licitações novas, acompanhamento, ajuda...) só servem para páginas. As consultas de
// andamento (.json, chamadas a cada 1–1,5 s enquanto uma tarefa roda) não mostram menu: pulam essas contagens.
function ehPagina(req) {
  return req.method === 'GET' && !/\.json$/i.test(req.path);
}

module.exports = { emParalelo, ehPagina, loadUser, requireLogin, requireCompanyAdmin, requirePlatformAdmin, csrf, flash, flashLocals, loginLimiter };
