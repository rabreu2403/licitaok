'use strict';
/**
 * Envio de e-mail pela API da Resend (https://resend.com), sem dependências extras.
 * Configure nos Secrets do Replit:
 *   RESEND_API_KEY  chave da API (começa com "re_")
 *   EMAIL_FROM      remetente, ex.: "LicitaOK <avisos@seudominio.com.br>" (domínio verificado na Resend)
 * Sem configuração, o e-mail não sai: fica registrado em emails_enviados como "nao_configurado"
 * e o conteúdo aparece no console (útil para testes).
 */
const db = require('./db');

const configurado = () => !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
const LIMITE_HORA = 60; // máximo de e-mails enviados por hora para o MESMO destinatário (trava loops/abuso)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Layout no visual do app (verde-mata, creme e limão), só com tabelas e estilos inline,
// para ficar igual no Gmail, Outlook e celular. Títulos em fonte serifada com alternativas seguras.
const COR = { mata: '#0e3b32', creme: '#f5f1e8', papel: '#fffdf8', borda: '#e2dccd', tinta: '#10201c', muted: '#66706a', lima: '#c8f169', verde: '#1e7a4c' };
const SERIF = "'Instrument Serif',Georgia,'Times New Roman',serif";
const SANS = "Inter,'Segoe UI',Helvetica,Arial,sans-serif";

function html({ titulo, paragrafos = [], botao = null, rodape = '' }) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Inter:wght@400;600;700&display=swap" rel="stylesheet">
<title>${esc(titulo)}</title></head>
<body style="margin:0;padding:0;background:${COR.creme};font-family:${SANS};color:${COR.tinta}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COR.creme}"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:${COR.papel};border:1px solid ${COR.borda};border-radius:20px;overflow:hidden">
<tr><td style="background:${COR.mata};padding:22px 28px;border-radius:20px 20px 0 0">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="background:${COR.lima};color:${COR.mata};width:28px;height:28px;border-radius:9px;text-align:center;font-size:15px;font-weight:800;line-height:28px">&#10003;</td>
<td style="padding-left:10px;font-family:${SANS};font-size:21px;font-weight:700;letter-spacing:-0.5px;color:#ffffff">Licita<span style="color:${COR.lima}">OK</span></td>
</tr></table></td></tr>
<tr><td style="padding:30px 28px 28px">
<h1 style="font-family:${SERIF};font-weight:400;font-size:32px;line-height:1.1;margin:0 0 18px;color:${COR.tinta}">${esc(titulo)}</h1>
${paragrafos.map((p) => `<p style="font-size:15px;line-height:1.6;margin:0 0 14px;color:${COR.tinta}">${p}</p>`).join('\n')}
${botao ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 14px"><tr><td style="background:${COR.mata};border-radius:999px">
<a href="${esc(botao.href)}" style="display:inline-block;padding:13px 26px;font-family:${SANS};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:999px">${esc(botao.texto)} &rarr;</a></td></tr></table>
<p style="font-size:12px;line-height:1.5;color:${COR.muted};margin:0;word-break:break-all">Se o botão não abrir, copie este endereço: <a href="${esc(botao.href)}" style="color:${COR.verde}">${esc(botao.href)}</a></p>` : ''}
${rodape ? `<p style="font-size:12px;line-height:1.5;color:${COR.muted};margin:20px 0 0;padding-top:16px;border-top:1px solid ${COR.borda}">${rodape}</p>` : ''}
</td></tr></table>
<p style="font-size:11px;color:${COR.muted};margin:16px 0 0;font-family:${SANS}">LicitaOK · licitações compatíveis com a sua empresa</p>
</td></tr></table></body></html>`;
}

async function registrar(para, assunto, tipo, status, erro = null) {
  try {
    await db.query('INSERT INTO emails_enviados (para, assunto, tipo, status, erro) VALUES ($1, $2, $3, $4, $5)',
      [para, assunto, tipo, status, erro ? String(erro).slice(0, 500) : null]);
  } catch (e) { console.error('[email] não registrou:', e.message); }
}

/** Envia um e-mail. Retorna { ok, status }. Nunca lança erro (o fluxo do app não para por causa do e-mail). */
async function enviar({ para, assunto, html: corpo, texto, tipo = null }) {
  if (!configurado()) {
    console.log(`[email] (não configurado) para ${para}: ${assunto}\n${texto || ''}`);
    await registrar(para, assunto, tipo, 'nao_configurado');
    return { ok: false, status: 'nao_configurado' };
  }
  // Limite de taxa por destinatário: trava loops e abuso de envio (spam/phishing pelo domínio do produto).
  // Conta só os que saíram de fato na última hora.
  try {
    const { rows: [lim] } = await db.query(
      "SELECT count(*)::int AS n FROM emails_enviados WHERE para = $1 AND status = 'enviado' AND criado_em > now() - interval '1 hour'", [para]);
    if (lim.n >= LIMITE_HORA) {
      console.warn(`[email] limite de ${LIMITE_HORA}/h para ${para}: ${assunto} (não enviado)`);
      await registrar(para, assunto, tipo, 'limite');
      return { ok: false, status: 'limite' };
    }
  } catch (e) { console.error('[email] checagem de limite:', e.message); }
  const t0 = performance.now();
  const medida = (erro) => require('./componentes').registrar('email', tipo ? `E-mail: ${tipo.replace(/_/g, ' ')}` : 'E-mail', performance.now() - t0, erro);
  try {
    const r = await fetch(process.env.EMAIL_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [para], subject: assunto, html: corpo, text: texto }),
      signal: AbortSignal.timeout(15000),
    });
    medida(!r.ok);
    if (!r.ok) {
      const msg = `${r.status} ${(await r.text()).slice(0, 300)}`;
      console.error('[email] falha:', msg);
      await registrar(para, assunto, tipo, 'erro', msg);
      return { ok: false, status: 'erro', erro: msg };
    }
    await registrar(para, assunto, tipo, 'enviado');
    return { ok: true, status: 'enviado' };
  } catch (e) {
    medida(true);
    console.error('[email] falha:', e.message);
    await registrar(para, assunto, tipo, 'erro', e.message);
    return { ok: false, status: 'erro', erro: e.message };
  }
}

module.exports = { enviar, html, esc, configurado };
