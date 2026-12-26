'use strict';
// Rotas do login com Google, Apple e LinkedIn. As regras ficam em src/login-social.js.
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const S = require('../login-social');
const CE = require('../confirmarEmail');
const rs = require('../resetSenha');
const { requireLogin, flash } = require('../middleware');
const { entrar, safeNext } = require('./auth');

const router = express.Router();
const porIp = rs.limitador(60, 15 * 60_000);          // idas e voltas por IP
const senhasUsuario = rs.limitador(10, 15 * 60_000);  // senhas digitadas para vincular, por usuário

/**
 * A Apple responde com um POST vindo do site dela. Nesse POST o navegador não manda o cookie da sessão (SameSite=Lax),
 * então ele só é repassado como GET para a mesma rota dos outros provedores. Fica antes da sessão e do CSRF em
 * server.js; não confia em nada do que chegou: quem confere é o GET, com o state guardado na sessão.
 */
function ponteApple(req, res) {
  const q = new URLSearchParams();
  for (const k of ['code', 'state', 'error']) if (typeof req.body[k] === 'string') q.set(k, req.body[k].slice(0, 2000));
  res.set('Cache-Control', 'no-store').redirect(303, `/entrar/apple/retorno?${q}`);
}

const erroLogin = (req, res, msg, tipo = 'erro') => { flash(req, tipo, msg); res.redirect(req.user ? '/conta#social' : '/login'); };

router.get('/entrar/:provedor', (req, res, next) => {
  const id = req.params.provedor;
  if (!S.ativo(id)) return next();
  // O provedor sempre volta para APP_URL. Quem começou por outro endereço (www, replit.app) perderia a sessão na volta.
  const oficial = new URL(S.retorno(id)).host;
  if (req.get('host') !== oficial && !req.query.oficial) {
    const q = new URLSearchParams({ oficial: '1', next: String(req.query.next || '') });
    return res.redirect(`${new URL(S.retorno(id)).origin}/entrar/${id}?${q}`);
  }
  if (req.user) return res.redirect('/conta#social');
  req.session.social = S.novoPedido(id, { next: req.query.next ? safeNext(req.query.next) : '' });
  res.set('Cache-Control', 'no-store').redirect(S.urlAutorizacao(req.session.social));
});

router.get('/entrar/:provedor/retorno', async (req, res, next) => {
  const id = req.params.provedor;
  if (!S.ativo(id)) return next();
  res.set('Cache-Control', 'no-store');
  const nome = S.provedor(id).nome;
  try {
    const pedido = req.session.social;
    delete req.session.social; // cada pedido vale uma vez
    if (!porIp(req.ip)) return erroLogin(req, res, 'Muitas tentativas. Aguarde 15 minutos.');
    if (!S.pedidoVale(pedido, id, req.query.state)) return erroLogin(req, res, `A entrada com ${nome} venceu ou foi aberta em outra janela. Tente de novo.`);
    if (req.query.error || !req.query.code) return erroLogin(req, res, `A entrada com ${nome} foi cancelada.`, 'aviso');
    let i;
    try { i = await S.identidade(pedido, req.query.code); } catch (e) {
      console.error(`[login social] ${id}: ${e.message}`);
      return erroLogin(req, res, `Não conseguimos confirmar a sua conta ${nome} agora. Tente de novo ou use e-mail e senha.`);
    }

    // Minha conta > vincular: a mesma pessoa que pediu precisa continuar logada.
    if (pedido.vincular) {
      if (!req.user || req.user.id !== pedido.vincular) return erroLogin(req, res, 'Entre de novo no LicitaOK para vincular a conta.');
      const ok = await S.vincular(req.user.id, i);
      return erroLogin(req, res, ok ? `Conta ${nome} vinculada. Você já pode entrar com ela.` : `Esta conta ${nome} já está vinculada a outro usuário do LicitaOK.`, ok ? 'ok' : 'erro');
    }

    let u = await S.acharUsuario(i);
    if (!u) {
      if (!i.email) return erroLogin(req, res, `Sua conta ${nome} não informou um e-mail confirmado. Entre com e-mail e senha e vincule a conta ${nome} em Minha conta.`);
      const { rows: [mesmoEmail] } = await db.query('SELECT * FROM users WHERE lower(email) = $1', [i.email]);
      if (S.contaProtegida(i.email, mesmoEmail)) return erroLogin(req, res, `Por segurança, este usuário precisa entrar com e-mail e senha na primeira vez e vincular a conta ${nome} em Minha conta.`);
      if (!mesmoEmail) {
        // Ninguém com este e-mail: segue para o cadastro da empresa, já identificado.
        if (!config.allowSignup) return erroLogin(req, res, `Não há usuário do LicitaOK com o e-mail ${i.email}.`);
        req.session.socialNovo = S.paraCadastro(i);
        return res.redirect('/cadastro');
      }
      if (!mesmoEmail.active) return erroLogin(req, res, 'Usuário desativado. Fale com o administrador da sua empresa.');
      // O provedor confirmou o e-mail: vale como o link de "Esqueci minha senha", que também chega nesse endereço.
      if (!mesmoEmail.email_confirmado) await S.descartarSenha(mesmoEmail.id, { semVinculos: true });
      if (!await S.vincular(mesmoEmail.id, i)) return erroLogin(req, res, 'Tente entrar de novo.');
      await db.query('UPDATE users SET email_confirmado = true WHERE id = $1', [mesmoEmail.id]);
      avisar(mesmoEmail, nome).catch((e) => console.error('[login social] aviso:', e.message));
      ({ rows: [u] } = await db.query('SELECT * FROM users WHERE id = $1', [mesmoEmail.id]));
    }
    if (!u.active) return erroLogin(req, res, 'Usuário desativado. Fale com o administrador da sua empresa.');
    if (CE.exigir(u)) { const envio = await CE.enviar(u); return res.status(403).render('confirmar-email', { para: u.email, token: null, falhou: !envio.ok }); }
    if (u.must_change_password) { // senha temporária: entrou pelo provedor, não precisa mais dela
      await S.descartarSenha(u.id);
      ({ rows: [u] } = await db.query('SELECT * FROM users WHERE id = $1', [u.id]));
    }
    await entrar(req, res, next, u, pedido.next); // a verificação em duas etapas continua valendo
  } catch (e) { next(e); }
});

// Avisa a pessoa na primeira vez que uma conta de fora passa a abrir o usuário dela.
async function avisar(u, nome) {
  const email = require('../email');
  const { appUrl } = require('../compartilhar');
  await email.enviar({
    para: u.email, assunto: `LicitaOK: entrada com ${nome} ligada`, tipo: 'login_social',
    html: email.html({
      titulo: `Entrada com ${nome} ligada`,
      paragrafos: [`Olá, ${email.esc(u.name)}!`, `A sua conta ${nome} com este mesmo e-mail agora também abre o seu usuário no LicitaOK.`,
        'Se não foi você, desvincule a conta em Minha conta e fale com o administrador da sua empresa.'],
      botao: { href: `${appUrl()}/conta#social`, texto: 'Ver em Minha conta' },
    }),
    texto: `Olá, ${u.name}!\nA sua conta ${nome} com este mesmo e-mail agora também abre o seu usuário no LicitaOK.\nSe não foi você, desvincule em ${appUrl()}/conta#social e fale com o administrador da sua empresa.`,
  });
}

// Vincular pede a senha: uma sessão esquecida aberta não basta para criar outra forma de entrar.
router.post('/conta/social/:provedor/vincular', requireLogin, async (req, res, next) => {
  try {
    const id = req.params.provedor;
    if (!S.ativo(id)) return next();
    const { rows: [u] } = await db.query('SELECT password_hash, sem_senha FROM users WHERE id = $1', [req.user.id]);
    if (!senhasUsuario(req.user.id)) return erroLogin(req, res, 'Muitas tentativas. Aguarde 15 minutos.');
    if (u.sem_senha) return erroLogin(req, res, 'Crie uma senha no LicitaOK antes de vincular outra conta.');
    if (!(await bcrypt.compare(String(req.body.senha || ''), u.password_hash))) return erroLogin(req, res, 'Senha incorreta. A conta não foi vinculada.');
    req.session.social = S.novoPedido(id, { vincular: req.user.id });
    // Página intermediária em vez de redirecionar: a política de segurança (form-action) não deixa um formulário sair do site.
    res.set('Cache-Control', 'no-store').render('social-abrindo', { url: S.urlAutorizacao(req.session.social), nome: S.provedor(id).nome });
  } catch (e) { next(e); }
});

router.post('/conta/social/:id/desvincular', requireLogin, async (req, res, next) => {
  try {
    const r = await S.desvincular(req.user.id, req.params.id);
    if (r === 'ultima') return erroLogin(req, res, 'Crie uma senha no LicitaOK antes de desvincular: sem ela você não conseguiria mais entrar.');
    erroLogin(req, res, r === 'ok' ? 'Conta desvinculada.' : 'Esta conta já não estava vinculada.', r === 'ok' ? 'ok' : 'aviso');
  } catch (e) { next(e); }
});

// Quem entrou só pelo provedor cria a senha pelo mesmo link de "Esqueci minha senha".
router.post('/conta/criar-senha', requireLogin, async (req, res, next) => {
  try {
    const ok = await require('./senha').pedirPara(req.user.email, req.ip);
    erroLogin(req, res, ok ? `Enviamos para ${req.user.email} o link para criar a sua senha (vale 30 minutos).` : 'Muitos pedidos. Tente de novo em uma hora.', ok ? 'ok' : 'erro');
  } catch (e) { next(e); }
});

module.exports = { router, ponteApple };
