'use strict';
// B1: quando o WhatsApp não está conectado, o canal é "log" (só escreve no console). Antes, enviarAlertas
// gravava cada oportunidade como notificação 'enviado' e o NOT EXISTS impedia nova tentativa — o alerta
// sumia para sempre. Agora a rodada não envia nem marca nada; a próxima (já conectado) cuida.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const test = require('node:test');
const assert = require('node:assert');
const whatsapp = require('../src/whatsapp');
const alertas = require('../src/alertas');

test('B1: WhatsApp desconectado não envia nem marca alertas (não chega a consultar o banco)', async () => {
  const orig = whatsapp.provedor;
  whatsapp.provedor = () => 'log';
  try {
    const n = await alertas.enviarAlertas({ log: () => {} });
    assert.strictEqual(n, 0, 'nada deve ser enviado quando o canal é só "log"');
  } finally {
    whatsapp.provedor = orig;
  }
});
