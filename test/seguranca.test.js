'use strict';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@127.0.0.1:1/x';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const S = require('../src/sources/url-segura');

const servidor = (fn) => new Promise((ok) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => ok(s)); });

test('ipPrivado: IPv4 escondido em IPv6 também é interno', () => {
  for (const ip of ['127.0.0.1', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:0a00:0001', '64:ff9b::7f00:1',
    '2002:7f00:1::', 'fd00::1', 'fe80::1%eth0', '169.254.169.254', '100.64.0.1', '10.1.2.3', 'ff02::1']) assert.equal(S.ipPrivado(ip), true, ip);
  for (const ip of ['8.8.8.8', '200.198.10.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '2606:4700::1111']) assert.equal(S.ipPrivado(ip), false, ip);
});

test('endereço de usuário: site, documento e arquivo não leem a rede interna', async () => {
  let pedidos = 0;
  const s = await servidor((req, res) => { pedidos++; res.statusCode = 403; res.end('SEGREDO-INTERNO'); });
  const porta = s.address().port;
  try {
    const catalogo = require('../src/catalogo');
    for (const u of [`http://127.0.0.1:${porta}/`, `http://localhost:${porta}/`, `http://[::ffff:7f00:1]:${porta}/`]) {
      await assert.rejects(catalogo.lerSite(u), (e) => /interno não permitido/.test(e.message) && !/SEGREDO/.test(e.message), u);
      await assert.rejects(require('../src/sources/http').getBuffer(u, { publico: true }), /interno não permitido/, u);
    }
    assert.equal(pedidos, 0);
  } finally { s.close(); }
});

test('conexão: o IP é conferido na hora de conectar (DNS que muda de resposta)', async () => {
  const s = await servidor((req, res) => res.end('oi'));
  try {
    // requisitarNode direto = o urlSegura já passou, e agora o DNS responde 127.0.0.1
    await assert.rejects(require('../src/sources/rede').requisitarNode(`http://localhost:${s.address().port}/`, { publico: true }, {}), /interno não permitido/);
  } finally { s.close(); }
});

test('download para ao passar do tamanho; erro de endereço público não repete a resposta', async () => {
  let enviados = 0;
  const s = await servidor((req, res) => {
    if (req.url === '/erro') { res.statusCode = 403; return res.end('SEGREDO'); }
    const t = setInterval(() => { enviados += 65536; res.write(Buffer.alloc(65536)); }, 2);
    res.on('close', () => clearInterval(t));
  });
  const base = `http://127.0.0.1:${s.address().port}`;
  S._permitirInternos(true);
  try {
    const { getBuffer, getText } = require('../src/sources/http');
    await assert.rejects(getBuffer(`${base}/x`, { maxBytes: 200_000 }), /grande demais/);
    assert.ok(enviados < 5_000_000);
    await assert.rejects(getText(`${base}/erro`, { retries: 0, publico: true }), (e) => e.message === 'HTTP 403');
  } finally { S._permitirInternos(false); s.closeAllConnections(); s.close(); }
});
