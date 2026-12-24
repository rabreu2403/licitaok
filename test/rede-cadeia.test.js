'use strict';
// Site com cadeia de certificado incompleta (caso do Jornal Minas Gerais em 02/12/2026): o servidor manda só
// o certificado do site; o intermediário está no endereço AIA. O fetch do Node recusa; rede.buscar completa.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');
const rede = require('../src/sources/rede');

function temOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function gerarCadeia(dir, aiaUrl) {
  const o = (...a) => execFileSync('openssl', a, { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  fs.writeFileSync(path.join(dir, 'leaf.ext'), `basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nauthorityInfoAccess=caIssuers;URI:${aiaUrl}\n`);
  o('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-days', '2', '-subj', '/CN=Raiz Teste', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  o('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'int.key', '-out', 'int.csr', '-subj', '/CN=Intermediaria Teste');
  o('x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'int.pem', '-days', '2', '-extfile', 'ca.ext');
  o('x509', '-in', 'int.pem', '-outform', 'DER', '-out', 'int.der');
  o('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=localhost');
  o('x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '2', '-extfile', 'leaf.ext');
}

const ouvir = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

test('rede.buscar completa a cadeia pelo AIA e o fetch puro continua recusando', { skip: !temOpenssl() && 'sem openssl' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadeia-'));
  let aiaChamadas = 0;
  let aiaComRaiz = false;
  const aia = http.createServer((req, res) => {
    aiaChamadas++;
    if (aiaComRaiz) res.end(fs.readFileSync(path.join(dir, 'int.pem'), 'utf8') + fs.readFileSync(path.join(dir, 'root.pem'), 'utf8'));
    else res.end(fs.readFileSync(path.join(dir, 'int.der')));
  });
  const portaAia = await ouvir(aia);
  gerarCadeia(dir, `http://127.0.0.1:${portaAia}/int.der`);
  const site = https.createServer({ key: fs.readFileSync(path.join(dir, 'leaf.key')), cert: fs.readFileSync(path.join(dir, 'leaf.pem')) }, (req, res) => {
    let corpo = '';
    req.on('data', (d) => { corpo += d; });
    req.on('end', () => {
      if (req.url === '/volta') { res.writeHead(302, { Location: '/api' }); res.end(); return; }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ metodo: req.method, corpo, auth: req.headers.authorization || null }));
    });
  });
  const porta = await ouvir(site);
  const url = `https://localhost:${porta}/api`;
  rede._setRaizesExtras([fs.readFileSync(path.join(dir, 'root.pem'), 'utf8')]);
  rede._setConferirAia(async () => {}); // no teste o AIA está em 127.0.0.1
  try {
    // o fetch do Node recusa (é o "fetch failed" da produção)
    await assert.rejects(fetch(url), (e) => e.message === 'fetch failed' && e.cause && e.cause.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');

    const r = await rede.buscar(url, { method: 'POST', body: '{"a":1}', headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json' } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await r.json(), { metodo: 'POST', corpo: '{"a":1}', auth: 'Bearer x' });
    assert.strictEqual(aiaChamadas, 1);

    // segunda chamada usa o ajuste guardado (não busca o intermediário de novo) e segue redirecionamento
    const r2 = await rede.buscar(`https://localhost:${porta}/volta`);
    assert.strictEqual((await r2.json()).metodo, 'GET');
    assert.strictEqual(aiaChamadas, 1);

    // pela saída no Brasil a correção é a mesma, e o certificado é lido pelo túnel (Teresina, 24/12/2026)
    const br = require('../src/sources/proxy-br');
    const tuneis = [];
    const px = http.createServer();
    px.on('connect', (req, sock) => {
      tuneis.push(req.url);
      const alvo = require('net').connect(porta, '127.0.0.1', () => { sock.write('HTTP/1.1 200 OK\r\n\r\n'); alvo.pipe(sock); sock.pipe(alvo); });
      alvo.on('error', () => sock.destroy()); sock.on('error', () => alvo.destroy());
    });
    const pp = await ouvir(px);
    rede._ajustes.clear();
    br._definir({ tipo: 'http', host: '127.0.0.1', porta: pp, usuario: '', senha: '' });
    try {
      const r3 = await br.comFonte({ config: { proxy_br: true } }, () => rede.buscar(url));
      assert.strictEqual((await r3.json()).metodo, 'GET');
      assert.strictEqual(tuneis.length, 3, 'pedido recusado, leitura do certificado e pedido certo, tudo pelo túnel');
      rede._ajustes.clear();
      rede._setRaizesExtras([]);
      await assert.rejects(br.comFonte({ config: { proxy_br: true } }, () => rede.buscar(url)), /pela saída no Brasil/);
    } finally { br._definir(null); px.close(); px.closeAllConnections(); }

    // sem a raiz conhecida, continua recusando (a verificação não foi desligada)
    rede._ajustes.clear();
    rede._setRaizesExtras([]);
    aiaChamadas = 0;
    await assert.rejects(rede.buscar(url), /falha de conexão com localhost/);

    // nem quando o próprio AIA traz a raiz junto: raiz vinda do site não é aceita
    aiaComRaiz = true;
    await assert.rejects(rede.buscar(url), /falha de conexão com localhost/);
  } finally {
    rede._setRaizesExtras([]);
    rede._setConferirAia(null);
    rede._ajustes.clear();
    site.close();
    aia.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rede.buscar explica "fetch failed" com o código do erro', async () => {
  rede._setFetchBase(async () => { const e = new TypeError('fetch failed'); e.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); throw e; });
  try {
    await assert.rejects(rede.buscar('https://exemplo.gov.br/x'), /falha de conexão com exemplo\.gov\.br: ECONNRESET \(read ECONNRESET\)/);
  } finally {
    rede._setFetchBase(null);
  }
});
