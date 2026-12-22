'use strict';
/**
 * Envio de mensagens por WhatsApp. Provedor escolhido por WHATSAPP_PROVIDER:
 *
 *  - "meta"   WhatsApp Cloud API oficial (Meta). Variáveis: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
 *             WHATSAPP_TEMPLATE (nome do modelo aprovado; obrigatório para mensagens iniciadas pela empresa),
 *             WHATSAPP_TEMPLATE_LANG (padrão pt_BR). O modelo deve ter 5 variáveis no corpo:
 *             {{1}} nota, {{2}} CNPJ/empresa, {{3}} objeto, {{4}} órgão/UF e prazo, {{5}} link.
 *  - "twilio" Twilio WhatsApp. Variáveis: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM (ex.: +14155238886).
 *  - "zapi"   Z-API (provedor brasileiro). Variáveis: ZAPI_INSTANCE, ZAPI_TOKEN, ZAPI_CLIENT_TOKEN.
 *  - "wweb"   PROVISÓRIO e NÃO OFICIAL: usa um número comum conectado por QR code (como o WhatsApp Web),
 *             em Plataforma → WhatsApp. Pode levar ao bloqueio do número. Ver src/whatsapp-web.js.
 *  - "log"    não envia: apenas escreve a mensagem no console. Útil para testes.
 *
 * Sem WHATSAPP_PROVIDER definido: usa "wweb" se houver um número conectado por QR code; senão "log".
 */
const wweb = require('./whatsapp-web');

function provedor() {
  if (process.env.WHATSAPP_PROVIDER) return process.env.WHATSAPP_PROVIDER.toLowerCase();
  return wweb.conectado() ? 'wweb' : 'log';
}

// Normaliza para formato internacional só com dígitos (ex.: 5511999998888).
function normalizarTelefone(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 || d.length === 11) d = `55${d}`; // número brasileiro sem DDI
  return d.length >= 12 && d.length <= 15 ? d : null;
}

async function post(url, { headers = {}, json, form }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, ...(json ? { 'Content-Type': 'application/json' } : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
    body: json ? JSON.stringify(json) : new URLSearchParams(form).toString(),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
  return body;
}

/**
 * Envia uma oportunidade. msg = { texto, params: [nota, empresa, objeto, orgaoPrazo, link] }
 */
async function enviar(telefone, msg) {
  const to = normalizarTelefone(telefone);
  if (!to) throw new Error('Telefone inválido');
  const canal = provedor();
  if (canal === 'log') return entregar(canal, to, msg); // só escreve no console: não é envio de verdade
  return require('./componentes').medir('whatsapp', NOMES[canal] || 'Outro provedor', () => entregar(canal, to, msg));
}

const NOMES = { wweb: 'Número conectado por QR code', meta: 'API oficial da Meta', twilio: 'Twilio', zapi: 'Z-API' };
async function entregar(canal, to, msg) {
  switch (canal) {
    case 'wweb':
      return wweb.enviar(to, msg.texto);
    case 'meta': {
      const url = `https://graph.facebook.com/v21.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
      const headers = { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` };
      const json = process.env.WHATSAPP_TEMPLATE
        ? {
          messaging_product: 'whatsapp', to, type: 'template',
          template: {
            name: process.env.WHATSAPP_TEMPLATE,
            language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'pt_BR' },
            components: [{ type: 'body', parameters: msg.params.map((p) => ({ type: 'text', text: String(p).slice(0, 900) })) }],
          },
        }
        : { messaging_product: 'whatsapp', to, type: 'text', text: { body: msg.texto, preview_url: true } };
      return post(url, { headers, json });
    }
    case 'twilio': {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
      return post(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        headers: { Authorization: `Basic ${auth}` },
        form: { From: `whatsapp:${process.env.TWILIO_WHATSAPP_FROM}`, To: `whatsapp:+${to}`, Body: msg.texto },
      });
    }
    case 'zapi': {
      const url = `https://api.z-api.io/instances/${process.env.ZAPI_INSTANCE}/token/${process.env.ZAPI_TOKEN}/send-text`;
      return post(url, { headers: { 'Client-Token': process.env.ZAPI_CLIENT_TOKEN || '' }, json: { phone: to, message: msg.texto } });
    }
    default:
      console.log(`[whatsapp:log] para +${to}:\n${msg.texto}\n`);
      return 'log';
  }
}

module.exports = { enviar, normalizarTelefone, provedor };
