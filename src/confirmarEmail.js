'use strict';
/**
 * Confirmação do e-mail no cadastro de uma empresa nova (dez/2026).
 *
 * Por quê: sem confirmar, qualquer pessoa podia se cadastrar com o e-mail de outra. Se fosse um endereço de
 * PLATFORM_ADMIN_EMAILS ainda sem conta, ela virava administradora da plataforma.
 *
 * - O link leva um token como o de "Esqueci minha senha" (src/resetSenha.js): só o hash fica no banco. Vale 24 horas.
 * - Sem envio de e-mail configurado (testes, instalação nova) o cadastro entra direto, mas o e-mail continua não
 *   confirmado e nunca dá acesso de administrador da plataforma.
 */
const db = require('./db');
const email = require('./email');
const rs = require('./resetSenha');

const VALIDADE_H = 24;
/** A pessoa precisa confirmar antes de entrar? */
const exigir = (u) => !!u && u.role === 'admin' && u.email_confirmado === false && email.configurado();

async function enviar(u) {
  const { verificador, hash } = rs.novoVerificador();
  const { rows: [r] } = await db.query(
    'INSERT INTO email_confirmacoes (user_id, token_hash, expira_em) VALUES ($1, $2, now() + make_interval(hours => $3)) RETURNING id', [u.id, hash, VALIDADE_H]);
  const link = `${require('./alertas').appUrl()}/confirmar-email?t=${r.id}.${verificador}`;
  return email.enviar({
    para: u.email, assunto: 'LicitaOK: confirme o seu e-mail', tipo: 'confirmar_email',
    html: email.html({
      titulo: 'Confirme o seu e-mail',
      paragrafos: [`Olá, ${email.esc(u.name)}!`, `Falta um passo para usar o LicitaOK: confirme que este e-mail é seu. O link vale por <strong>${VALIDADE_H} horas</strong>.`],
      botao: { href: link, texto: 'Confirmar e-mail' },
      rodape: 'Se não foi você que fez o cadastro, ignore este e-mail.',
    }),
    texto: `Olá, ${u.name}!\nConfirme o seu e-mail no LicitaOK (o link vale ${VALIDADE_H} horas):\n${link}\nSe não foi você que fez o cadastro, ignore este e-mail.`,
  });
}

/** Confirma pelo token. Usar o link de novo dentro da validade também dá certo. */
async function confirmar(token) {
  const t = rs.lerToken(token);
  if (!t) return false;
  const { rows: [r] } = await db.query('SELECT user_id, token_hash, expira_em > now() AS valido FROM email_confirmacoes WHERE id = $1', [t.id]);
  const ok = rs.confere(t.verificador, r ? r.token_hash : '0'.repeat(64));
  if (!r || !ok || !r.valido) return false;
  await db.query('UPDATE users SET email_confirmado = true WHERE id = $1', [r.user_id]);
  return true;
}

module.exports = { VALIDADE_H, exigir, enviar, confirmar };
