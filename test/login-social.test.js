'use strict';
// Entrar com Google, Apple e LinkedIn: regras do ID token e o caminho completo com provedores de mentira.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const SECRETS = { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-seg', LINKEDIN_CLIENT_ID: 'l-id', LINKEDIN_CLIENT_SECRET: 'l-seg',
  APPLE_CLIENT_ID: 'br.com.licitaok.web', APPLE_TEAM_ID: 'TIME', APPLE_KEY_ID: 'CHAVE', APPLE_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n') };
Object.assign(process.env, SECRETS);
const S = require('../src/login-social');
const jwt = (c) => `x.${Buffer.from(JSON.stringify(c)).toString('base64url')}.x`;
const seg = () => Math.floor(Date.now() / 1000);

test('ID token: emissor, destinatário, prazo e nonce são conferidos', () => {
  const bom = { iss: 'https://accounts.google.com', aud: 'g-id', exp: seg() + 60, nonce: 'n', sub: '1', email: 'Ana@X.com.br', email_verified: true, name: 'Ana' };
  assert.deepStrictEqual(S.lerIdToken('google', jwt(bom), 'n'), { provedor: 'google', sub: '1', email: 'ana@x.com.br', nome: 'Ana' });
  for (const ruim of [{ iss: 'https://outro.com' }, { aud: 'outro' }, { exp: seg() - 3600 }, { exp: undefined }, { nonce: 'z' }, { sub: '' }]) {
    assert.throws(() => S.lerIdToken('google', jwt({ ...bom, ...ruim }), 'n'), undefined, JSON.stringify(ruim));
  }
  assert.throws(() => S.lerIdToken('google', 'lixo', 'n'));
  for (const v of [false, 'false', undefined]) assert.strictEqual(S.lerIdToken('google', jwt({ ...bom, email_verified: v }), 'n').email, null, 'e-mail não confirmado é ignorado');
  assert.strictEqual(S.lerIdToken('apple', jwt({ ...bom, iss: 'https://appleid.apple.com', aud: 'br.com.licitaok.web', email_verified: 'true' }), 'n').email, 'ana@x.com.br');
});

test('segredo da Apple: JWT ES256 válido com a chave colada em uma linha', () => {
  const [h, c, a] = S.segredoApple().split('.');
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(a, 'base64url')));
  assert.strictEqual(JSON.parse(Buffer.from(c, 'base64url')).sub, 'br.com.licitaok.web');
});

test('sem os Secrets o provedor fica desligado', () => {
  delete process.env.LINKEDIN_CLIENT_SECRET;
  assert.deepStrictEqual(S.ativos().map((p) => p.id), ['google', 'apple']);
  process.env.LINKEDIN_CLIENT_SECRET = 'l-seg';
  assert.strictEqual(S.ativo('constructor'), false);
});

const portaLivre = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

test('login social pelo servidor de verdade', { skip: !BANCO && 'sem TEST_DATABASE_URL', timeout: 120_000 }, async () => {
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const DE = require('../src/duas-etapas');
  await db.migrate();
  const suf = Date.now().toString(36);
  const em = (n) => `${n}${suf}@teste.com.br`;
  const emails = [];
  const codigos = new Map(); // código -> o que o provedor devolve
  const ISS = { google: ['https://accounts.google.com', 'g-id'], apple: ['https://appleid.apple.com', 'br.com.licitaok.web'], linkedin: ['https://www.linkedin.com', 'l-id'] };
  const falso = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
      if (req.url === '/email') { emails.push(JSON.parse(b)); return res.end('{}'); }
      const q = new URLSearchParams(b); const c = codigos.get(q.get('code')); codigos.delete(q.get('code'));
      const pkceOk = !c || !c.desafio || c.desafio === crypto.createHash('sha256').update(q.get('code_verifier') || '').digest('base64url');
      if (!c || !pkceOk) { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
      const p = req.url.split('/')[1];
      res.end(JSON.stringify({ id_token: jwt({ iss: ISS[p][0], aud: ISS[p][1], exp: seg() + 300, nonce: c.nonce, ...c.pessoa }) }));
    });
  });
  await new Promise((ok) => falso.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${falso.address().port}`;
  const porta = await portaLivre();
  const base = `http://127.0.0.1:${porta}`;
  const { rows: [comp] } = await db.query("INSERT INTO companies (name) VALUES ('Social') RETURNING id");
  const novo = async (nome, extra = {}) => {
    const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, 'member') RETURNING id", [comp.id, nome, em(nome), await bcrypt.hash('Senha-boa-1', 4)]);
    for (const [k, v] of Object.entries(extra)) await db.query(`UPDATE users SET ${k} = $2 WHERE id = $1`, [u.id, v]);
    return u.id;
  };
  const ler = async (id) => (await db.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, ...SECRETS, DATABASE_URL: BANCO, PORT: String(porta), NODE_ENV: 'test', REPLIT_DEPLOYMENT: '', SYNC_SOURCES: 'nenhuma',
    LOGIN_SOCIAL_TESTE_URL: url, PLATFORM_ADMIN_EMAILS: em('chefe'), RESEND_API_KEY: 'x', EMAIL_FROM: 'x@teste.com.br', EMAIL_API_URL: `${url}/email`, APP_URL: base, ANTHROPIC_API_KEY: '', DIAG_API_TOKEN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; app.stdout.on('data', (d) => { log += d; }); app.stderr.on('data', (d) => { log += d; });

  const navegador = () => {
    let cookie = ''; let csrf = '';
    const pedir = async (u, opcoes = {}) => {
      const r = await fetch(u.startsWith('http') ? u : base + u, { redirect: 'manual', ...opcoes, headers: { cookie } });
      for (const c of r.headers.getSetCookie()) cookie = c.split(';')[0];
      const corpo = await r.text();
      const m = /name="_csrf" value="([^"]+)"/.exec(corpo); if (m) csrf = m[1];
      return { status: r.status, corpo, para: r.headers.get('location') };
    };
    const enviar = async (pagina, u, dados = {}) => { await pedir(pagina); return pedir(u, { method: 'POST', body: new URLSearchParams({ _csrf: csrf, ...dados }) }); };
    // Volta do provedor a partir do endereço de autorização.
    const voltar = async (destino, p, pessoa) => {
      const q = new URL(destino).searchParams;
      assert.strictEqual(q.get('redirect_uri'), `${base}/entrar/${p}/retorno`);
      const code = crypto.randomBytes(8).toString('hex');
      codigos.set(code, { nonce: q.get('nonce') || undefined, desafio: q.get('code_challenge'), pessoa });
      if (p !== 'apple') return pedir(`/entrar/${p}/retorno?code=${code}&state=${q.get('state')}`);
      const r = await fetch(`${base}/entrar/apple/retorno`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ code, state: q.get('state') }) }); // sem cookie, como no navegador
      assert.strictEqual(r.status, 303);
      return pedir(r.headers.get('location'));
    };
    const social = async (p, pessoa, next = '') => voltar((await pedir(`/entrar/${p}?next=${encodeURIComponent(next)}`)).para, p, { email_verified: true, ...pessoa });
    return { pedir, enviar, voltar, social };
  };
  const logado = async (n) => (await n.pedir('/conta')).status === 200;
  try {
    for (let i = 0; i < 200 && !/LicitaOK rodando/.test(log); i++) await new Promise((ok) => setTimeout(ok, 200));
    assert.match(log, /LicitaOK rodando/, log.slice(-1500));
    assert.match((await navegador().pedir('/login')).corpo, /Continuar com Google[\s\S]*Continuar com Apple[\s\S]*Continuar com LinkedIn/);

    // Usuário existente, nos três provedores: liga pelo e-mail confirmado; depois vale o sub, mesmo com outro e-mail.
    for (const p of ['google', 'apple', 'linkedin']) {
      const id = await novo(p);
      const n = navegador();
      const r = await n.social(p, { sub: `${p}${suf}`, email: em(p).toUpperCase() }, '/favoritos');
      assert.deepStrictEqual([r.status, r.para], [302, '/favoritos'], log.slice(-800)); assert.ok(await logado(n));
      assert.ok(await bcrypt.compare('Senha-boa-1', (await ler(id)).password_hash), 'a senha de quem já tinha e-mail confirmado continua');
      const n2 = navegador(); await n2.social(p, { sub: `${p}${suf}`, email: em('mudou') }); assert.ok(await logado(n2));
    }
    assert.strictEqual(emails.filter((e) => /ligada/.test(e.subject)).length, 3, 'avisa só na primeira vez');

    // state errado, repetido ou de outro navegador não entra; cancelar volta ao login com aviso; next externo é ignorado.
    const n = navegador();
    const ida = (await n.pedir('/entrar/google')).para;
    await n.pedir('/entrar/google/retorno?code=x&state=errado'); assert.ok(!await logado(n));
    await n.voltar(ida, 'google', { sub: `google${suf}` }); assert.ok(!await logado(n), 'pedido já gasto');
    const outra = (await n.pedir('/entrar/google')).para;
    await navegador().voltar(outra, 'google', { sub: `google${suf}` }); assert.ok(!await logado(n));
    const st = new URL((await n.pedir('/entrar/google')).para).searchParams.get('state');
    await n.pedir(`/entrar/google/retorno?error=access_denied&state=${st}`); assert.match((await n.pedir('/login')).corpo, /foi cancelada/);
    assert.strictEqual((await n.social('google', { sub: `google${suf}` }, '//site-falso.com')).para, '/licitacoes');

    // E-mail não confirmado pelo provedor não liga a ninguém.
    const bia = await novo('bia');
    const n3 = navegador(); await n3.social('linkedin', { sub: `b${suf}`, email: em('bia'), email_verified: false }); assert.ok(!await logado(n3));
    // Usuário desativado não entra; administrador da plataforma e suporte não são ligados só pelo e-mail.
    await novo('des', { active: false }); await novo('chefe'); await novo('sup', { is_suporte: true });
    for (const x of ['des', 'chefe', 'sup']) { const k = navegador(); await k.social('google', { sub: `${x}${suf}`, email: em(x) }); assert.ok(!await logado(k), x); }
    assert.strictEqual((await db.query('SELECT 1 FROM login_social WHERE sub = ANY($1)', [['des', 'chefe', 'sup', 'b'].map((x) => x + suf)])).rowCount, 0);

    // Conta criada por outra pessoa com o e-mail (nunca confirmado): a senha antiga e a sessão dela deixam de valer.
    const pre = await novo('pre', { email_confirmado: false });
    const intruso = navegador(); await intruso.enviar('/login', '/login', { email: em('pre'), senha: 'Senha-boa-1' }); assert.ok(await logado(intruso));
    const dona = navegador(); await dona.social('google', { sub: `pre${suf}`, email: em('pre') });
    assert.ok(await logado(dona)); assert.ok(!await logado(intruso));
    assert.strictEqual((await intruso.enviar('/login', '/login', { email: em('pre'), senha: 'Senha-boa-1' })).status, 401);
    // Sem senha não dá para tirar a única forma de entrar; o link por e-mail cria a senha.
    const vinc = async (id) => (await db.query('SELECT id FROM login_social WHERE user_id = $1', [id])).rows;
    await dona.enviar('/conta', `/conta/social/${(await vinc(pre))[0].id}/desvincular`); assert.strictEqual((await vinc(pre)).length, 1);
    await dona.enviar('/conta', '/conta/criar-senha');
    const link = /https?:\/\/\S+nova-senha\?t=\S+/.exec(emails.find((e) => e.to[0] === em('pre') && /nova senha/.test(e.subject)).text)[0];
    await dona.enviar(link, '/nova-senha', { t: link.split('t=')[1], nova: 'Outra-Senha-9', nova2: 'Outra-Senha-9' });
    assert.strictEqual((await ler(pre)).sem_senha, false);

    // Duas etapas continuam sendo pedidas depois do provedor.
    const segredo = DE.novoSegredo(); await novo('dois', { totp_segredo: segredo, totp_desde: new Date() });
    const d = navegador(); assert.strictEqual((await d.social('google', { sub: `dois${suf}`, email: em('dois') })).para, '/login/codigo');
    assert.ok(!await logado(d));
    await d.enviar('/login/codigo', '/login/codigo', { codigo: DE.codigo(segredo) }); assert.ok(await logado(d));

    // Vincular em Minha conta pede a senha, aceita outro e-mail e recusa conta de outra pessoa; desvincular só a própria.
    const v = navegador(); await v.enviar('/login', '/login', { email: em('bia'), senha: 'Senha-boa-1' });
    await v.enviar('/conta', '/conta/social/google/vincular', { senha: 'errada' }); assert.match((await v.pedir('/conta')).corpo, /Senha incorreta/);
    const abrir = async () => /href="([^"]+autorizar[^"]+)"/.exec((await v.enviar('/conta', '/conta/social/google/vincular', { senha: 'Senha-boa-1' })).corpo)[1].replace(/&amp;/g, '&');
    await v.voltar(await abrir(), 'google', { sub: `google${suf}` }); assert.match((await v.pedir('/conta')).corpo, /já está vinculada a outro usuário/);
    await v.voltar(await abrir(), 'google', { sub: `bia2${suf}`, email: `bia${suf}@pessoal.com`, email_verified: true }); assert.strictEqual((await vinc(bia)).length, 1);
    await v.enviar('/conta', `/conta/social/${(await vinc(pre))[0].id}/desvincular`); assert.strictEqual((await vinc(pre)).length, 1);
    await v.enviar('/conta', `/conta/social/${(await vinc(bia))[0].id}/desvincular`); assert.strictEqual((await vinc(bia)).length, 0);

    // Empresa nova: cadastro sem senha; o e-mail do formulário não vale, só o do provedor.
    const c = navegador(); assert.strictEqual((await c.social('google', { sub: `nova${suf}`, email: em('nova'), name: 'Nova Dona' })).para, '/cadastro');
    const tela = await c.pedir('/cadastro'); assert.match(tela.corpo, /Nova Dona/); assert.doesNotMatch(tela.corpo, /name="senha"/);
    await c.enviar('/cadastro', '/cadastro', { social: '1', empresa: 'Nova', nome: 'Nova Dona', cnpjs: '11222333000181', email: em('chefe') }); assert.ok(await logado(c), log.slice(-800));
    const { rows: [nova] } = await db.query('SELECT role, email_confirmado, sem_senha, is_platform_admin FROM users WHERE email = $1', [em('nova')]);
    assert.deepStrictEqual(nova, { role: 'admin', email_confirmado: true, sem_senha: true, is_platform_admin: false });
    const semPedido = await navegador().enviar('/cadastro', '/cadastro', { social: '1', empresa: 'X', nome: 'X', cnpjs: '11222333000181', email: em('x') });
    assert.strictEqual(semPedido.status, 400); assert.match(semPedido.corpo, /prazo para completar/);
  } finally { app.kill(); falso.closeAllConnections(); falso.close(); await db.pool.end(); }
});
