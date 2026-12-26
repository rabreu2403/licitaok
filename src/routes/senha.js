'use strict';
// "Esqueci minha senha": pedido pelo e-mail e definição da nova senha pelo link recebido.
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const email = require('../email');
const { appUrl } = require('../alertas');
const { flash } = require('../middleware');
const rs = require('../resetSenha');

const router = express.Router();
const porIp = rs.limitador(20, 60 * 60_000);    // 20 pedidos por hora por IP
const porEmail = rs.limitador(3, 60 * 60_000);  // 3 e-mails por hora por endereço
const tentativasIp = rs.limitador(30, 15 * 60_000); // envios do formulário de nova senha por IP

const semCache = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

router.get('/esqueci-senha', semCache, (req, res) => {
  if (req.user) return res.redirect('/conta');
  res.render('esqueci', { enviado: false, erro: null });
});

router.post('/esqueci-senha', semCache, async (req, res, next) => {
  try {
    const end = String(req.body.email || '').trim().toLowerCase().slice(0, 200);
    if (!porIp(req.ip)) return res.status(429).render('esqueci', { enviado: false, erro: 'Muitas solicitações deste computador. Tente de novo em uma hora.' });
    // A resposta é sempre a mesma; o trabalho (banco + e-mail) segue em segundo plano para não variar o tempo de resposta.
    if (end && porEmail(end)) pedir(end, req.ip).catch((e) => console.error('[reset senha]', e.message));
    res.render('esqueci', { enviado: true, erro: null });
  } catch (e) { next(e); }
});

/** Pedido feito por quem já está logado e ainda não tem senha (Minha conta). false = passou do limite. */
async function pedirPara(end, ip) {
  if (!porEmail(end.toLowerCase())) return false;
  await pedir(end.toLowerCase(), ip);
  return true;
}

async function pedir(end, ip) {
  const { rows: [u] } = await db.query('SELECT id, name, email, active FROM users WHERE lower(email) = $1', [end]);
  await db.query("DELETE FROM senha_resets WHERE criado_em < now() - interval '2 days'");
  if (!u || !u.active) return;
  const { verificador, hash } = rs.novoVerificador();
  const id = await db.tx(async (c) => {
    await c.query('UPDATE senha_resets SET usado_em = now() WHERE user_id = $1 AND usado_em IS NULL', [u.id]);
    const { rows: [r] } = await c.query(
      `INSERT INTO senha_resets (user_id, token_hash, expira_em, ip) VALUES ($1, $2, now() + make_interval(mins => $3), $4) RETURNING id`,
      [u.id, hash, rs.VALIDADE_MIN, ip]);
    return r.id;
  });
  const link = `${appUrl()}/nova-senha?t=${id}.${verificador}`;
  const esc = email.esc;
  await email.enviar({
    para: u.email, assunto: 'LicitaOK: criar uma nova senha', tipo: 'reset_senha',
    html: email.html({
      titulo: 'Criar uma nova senha',
      paragrafos: [`Olá, ${esc(u.name)}!`, 'Recebemos um pedido para criar uma nova senha da sua conta no LicitaOK.',
        `O link abaixo vale por <strong>${rs.VALIDADE_MIN} minutos</strong> e só pode ser usado uma vez.`],
      botao: { href: link, texto: 'Criar nova senha' },
      rodape: 'Se não foi você, ignore este e-mail: sua senha atual continua valendo.',
    }),
    texto: `Olá, ${u.name}!\nPara criar uma nova senha do LicitaOK, abra este link (vale ${rs.VALIDADE_MIN} minutos e uma única vez):\n${link}\nSe não foi você, ignore este e-mail.`,
  });
}

// Confere o token: devolve a linha de senha_resets + e-mail do usuário, ou null.
async function buscar(token) {
  const t = rs.lerToken(token);
  if (!t) return null;
  const { rows: [r] } = await db.query(
    `SELECT r.id, r.user_id, r.token_hash, r.usado_em, r.expira_em > now() AS valido, u.email, u.active
       FROM senha_resets r JOIN users u ON u.id = r.user_id WHERE r.id = $1`, [t.id]);
  // Compara sempre (com um hash qualquer quando não existe) para o tempo não revelar se o id existe.
  const ok = rs.confere(t.verificador, r ? r.token_hash : '0'.repeat(64));
  if (!r || !ok || r.usado_em || !r.valido || !r.active) return null;
  return r;
}

const INVALIDO = 'Este link é inválido, já foi usado ou expirou. Peça um novo abaixo.';

router.get('/nova-senha', semCache, async (req, res, next) => {
  try {
    const r = await buscar(req.query.t);
    if (!r) return res.status(400).render('esqueci', { enviado: false, erro: INVALIDO });
    res.render('nova-senha', { token: req.query.t, erro: null });
  } catch (e) { next(e); }
});

router.post('/nova-senha', semCache, async (req, res, next) => {
  try {
    const token = String(req.body.t || '');
    if (!tentativasIp(req.ip)) return res.status(429).render('esqueci', { enviado: false, erro: 'Muitas tentativas. Aguarde 15 minutos.' });
    const r = await buscar(token);
    if (!r) return res.status(400).render('esqueci', { enviado: false, erro: INVALIDO });
    const nova = String(req.body.nova || '');
    const erro = rs.erroSenha(nova, r.email) || (nova !== req.body.nova2 ? 'As senhas não conferem.' : null);
    if (erro) return res.status(400).render('nova-senha', { token, erro });
    const hash = await bcrypt.hash(nova, rs.BCRYPT_CUSTO);
    const usou = await db.tx(async (c) => {
      // Uso único: só um pedido consegue marcar o token como usado.
      const { rowCount } = await c.query('UPDATE senha_resets SET usado_em = now() WHERE id = $1 AND usado_em IS NULL AND expira_em > now()', [r.id]);
      if (!rowCount) return false;
      await c.query('UPDATE senha_resets SET usado_em = now() WHERE user_id = $1 AND usado_em IS NULL', [r.user_id]);
      await c.query('UPDATE users SET password_hash = $2, must_change_password = false, senha_temporaria_ate = NULL, sem_senha = false, email_confirmado = true WHERE id = $1', [r.user_id, hash]);
      await c.query("DELETE FROM session WHERE (sess->>'userId')::int = $1", [r.user_id]); // encerra sessões abertas
      return true;
    });
    if (!usou) return res.status(400).render('esqueci', { enviado: false, erro: INVALIDO });
    req.session.regenerate((err) => {
      if (err) return next(err);
      flash(req, 'ok', 'Senha criada. Entre com a nova senha. Por segurança, as sessões abertas em outros aparelhos foram encerradas.');
      res.redirect('/login');
    });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports.pedirPara = pedirPara;
