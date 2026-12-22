'use strict';
// Cadastro com confirmação de e-mail, limites de login, senhas e arquivos por empresa, pelo servidor de verdade.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const zlib = require('zlib');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';

const PDF = Buffer.from('%PDF-1.4 teste');
function zipar(nome, conteudo) {
  const n = Buffer.from(nome); const d = zlib.deflateRawSync(conteudo);
  const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(conteudo.length, 22); l.writeUInt16LE(n.length, 26);
  const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(conteudo.length, 24); c.writeUInt16LE(n.length, 28);
  const f = Buffer.alloc(22); f.writeUInt32LE(0x06054b50, 0); f.writeUInt16LE(1, 10); f.writeUInt32LE(46 + n.length, 12); f.writeUInt32LE(30 + n.length + d.length, 16);
  return Buffer.concat([l, n, d, c, n, f]);
}

test('ZIP de edital é aberto fora do processo do site, com o mesmo resultado', async () => {
  const EA = require('../src/edital-arquivos');
  const entrada = [{ titulo: 'Edital e anexos.zip', tipoInformado: 'Edital', buf: zipar('Termo de Referencia.pdf', PDF) }, { titulo: 'x.docx', buf: Buffer.from('nao') }];
  const fora = await EA.extrairPdfsFora(entrada);
  assert.deepStrictEqual(fora, EA.extrairPdfs(entrada));
  assert.ok(Buffer.isBuffer(fora.pdfs[0].buf));
  assert.strictEqual(fora.pdfs[0].tipo, 'tr');
});

test('código de verificação segue a RFC 6238 e tem folga de um passo', () => {
  const DE = require('../src/duas-etapas');
  const s = DE.base32(Buffer.from('12345678901234567890'));
  assert.strictEqual(DE.deBase32(s).toString(), '12345678901234567890');
  // Vetores da RFC (SHA-1), nos 6 últimos dígitos.
  for (const [seg, cod] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']]) {
    assert.strictEqual(DE.codigo(s, DE.passoDe(seg * 1000)), cod);
    assert.ok(DE.conferir(s, cod, 0, (seg + 30) * 1000)); assert.strictEqual(DE.conferir(s, cod, 0, (seg + 90) * 1000), null);
  }
  assert.strictEqual(DE.conferir(s, '287082', DE.passoDe(59_000), 59_000), null, 'código já usado');
  assert.ok(DE.novosReserva().every((c) => /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(c)));
});

const portaLivre = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

test('cadastro, login e arquivos por empresa', { skip: !BANCO && 'sem TEST_DATABASE_URL', timeout: 120_000 }, async () => {
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const emails = [];
  const correio = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { emails.push(JSON.parse(b)); res.end('{}'); }); });
  await new Promise((ok) => correio.listen(0, '127.0.0.1', ok));
  const porta = await portaLivre();
  const base = `http://127.0.0.1:${porta}`;
  const suf = Date.now().toString(36);
  const dono = `dono${suf}@teste.com.br`;
  // Já existe um usuário: a regra "primeiro da instalação é o administrador" não vale neste teste.
  await db.migrate();
  const { rows: [c1] } = await db.query("INSERT INTO companies (name) VALUES ('A') RETURNING id");
  const { rows: [c2] } = await db.query("INSERT INTO companies (name) VALUES ('B') RETURNING id");
  const novo = async (comp, nome, extra = '') => (await db.query(
    `INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, 'admin') RETURNING id, email`, [comp, nome, `${nome}${suf}@teste.com.br`, await bcrypt.hash(`Senha-boa-1${extra}`, 4)])).rows[0];
  const ana = await novo(c1.id, 'ana'); const beto = await novo(c2.id, 'beto');
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DATABASE_URL: BANCO, PORT: String(porta), NODE_ENV: 'test', SYNC_SOURCES: 'nenhuma',
    PLATFORM_ADMIN_EMAILS: dono, RESEND_API_KEY: 'x', EMAIL_FROM: 'x@teste.com.br', EMAIL_API_URL: `http://127.0.0.1:${correio.address().port}/`, APP_URL: base, ANTHROPIC_API_KEY: '', DIAG_API_TOKEN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; app.stdout.on('data', (d) => { log += d; }); app.stderr.on('data', (d) => { log += d; });

  // Navegador mínimo: guarda o cookie e o _csrf da última página.
  const navegador = () => {
    let cookie = ''; let csrf = '';
    const pedir = async (url, opcoes = {}) => {
      const r = await fetch(url.startsWith('http') ? url : base + url, { redirect: 'manual', ...opcoes, headers: { ...opcoes.headers, cookie } });
      for (const c of r.headers.getSetCookie()) cookie = c.split(';')[0];
      const corpo = await r.text();
      const m = /name="_csrf" value="([^"]+)"/.exec(corpo); if (m) csrf = m[1];
      return { status: r.status, corpo, para: r.headers.get('location') };
    };
    const enviar = async (pagina, url, dados) => { await pedir(pagina); return pedir(url, { method: 'POST', body: new URLSearchParams({ _csrf: csrf, ...dados }) }); };
    const arquivo = async (pagina, url, buf, tipo = 'tr', nome = 'TR.pdf') => { await pedir(pagina); const f = new FormData(); f.append('tipo', tipo); f.append('arquivo', new Blob([buf]), nome); return pedir(`${url}?_csrf=${csrf}`, { method: 'POST', body: f }); };
    return { pedir, enviar, arquivo };
  };
  try {
    for (let i = 0; i < 200 && !/LicitaOK rodando/.test(log); i++) await new Promise((ok) => setTimeout(ok, 200));
    assert.match(log, /LicitaOK rodando/, log.slice(-1500));

    // Visitante sem login: página comprimida, estático da versão atual guardado por um ano e nenhuma sessão gravada
    // (só a tela com formulário cria uma).
    const sessoes = async () => (await db.query('SELECT count(*)::int AS n FROM session')).rows[0].n;
    const home = await fetch(`${base}/`, { headers: { 'accept-encoding': 'gzip' } });
    assert.strictEqual(home.headers.get('content-encoding'), 'gzip');
    const css = /\/static\/style\.css\?v=\w+/.exec(await home.text())[0];
    assert.match((await fetch(base + css)).headers.get('cache-control'), /max-age=31536000, immutable/);
    assert.match((await fetch(`${base}/static/style.css?v=x`)).headers.get('cache-control'), /max-age=3600/);
    for (const u of ['/saude', '/nao-existe', '/licitacoes']) await (await fetch(base + u, { redirect: 'manual' })).text();
    assert.strictEqual(await sessoes(), 0);
    await (await fetch(`${base}/login`)).text(); assert.strictEqual(await sessoes(), 1);

    // Senha fraca recusada; cadastro com o e-mail de administrador da plataforma não entra nem vira administrador.
    const n = navegador();
    const dados = { empresa: 'Nova', nome: 'Dono', email: dono, cnpjs: '11222333000181', produtos: '', senha: '12345678', senha2: '12345678' };
    assert.match((await n.enviar('/cadastro', '/cadastro', dados)).corpo, /pelo menos 10 caracteres/);
    const forte = { senha: 'Outra-Senha-9', senha2: 'Outra-Senha-9' };
    const cad = await n.enviar('/cadastro', '/cadastro', { ...dados, ...forte });
    assert.match(cad.corpo, /Enviamos um link de confirmação/);
    assert.strictEqual((await n.pedir('/licitacoes')).status, 302, 'não ficou logado');
    const usuario = async () => (await db.query('SELECT id, email_confirmado, is_platform_admin FROM users WHERE email = $1', [dono])).rows[0];
    assert.deepStrictEqual([(await usuario()).email_confirmado, (await usuario()).is_platform_admin], [false, false]);
    const antes = await n.enviar('/login', '/login', { email: dono, senha: forte.senha });
    assert.strictEqual(antes.status, 403); assert.match(antes.corpo, /link de confirmação/);
    assert.strictEqual((await usuario()).is_platform_admin, false);

    // Abrir o link não confirma sozinho; o botão confirma; aí o login entra e vale a regra de administrador.
    const link = /https?:\/\/\S+confirmar-email\?t=\S+/.exec(emails.find((e) => e.to[0] === dono).text)[0];
    const pag = await n.pedir(link);
    assert.match(pag.corpo, /Confirmar e-mail/); assert.strictEqual((await usuario()).email_confirmado, false);
    await n.enviar(link, '/confirmar-email', { t: `${link.split('t=')[1].split('.')[0]}.${'A'.repeat(43)}` });
    assert.strictEqual((await usuario()).email_confirmado, false, 'token errado não confirma');
    await n.enviar(link, '/confirmar-email', { t: link.split('t=')[1] });
    assert.strictEqual((await usuario()).email_confirmado, true);
    const entrou = await n.enviar('/login', '/login', { email: dono, senha: forte.senha, next: '/\\site-falso.com' });
    assert.strictEqual(entrou.status, 302); assert.strictEqual(entrou.para, '/licitacoes', 'next para outro site é ignorado');
    assert.strictEqual((await usuario()).is_platform_admin, true);

    // Trocar a senha encerra as outras sessões e mantém a atual.
    const outro = navegador(); await outro.enviar('/login', '/login', { email: dono, senha: forte.senha });
    assert.strictEqual((await outro.pedir('/conta')).status, 200);
    await n.enviar('/conta', '/conta/senha', { atual: forte.senha, nova: 'Mais-Uma-77', nova2: 'Mais-Uma-77' });
    assert.strictEqual((await n.pedir('/conta')).status, 200); assert.strictEqual((await outro.pedir('/conta')).status, 302);

    // Senha temporária vencida não entra; no prazo entra.
    await db.query("UPDATE users SET must_change_password = true, senha_temporaria_ate = now() - interval '1 hour' WHERE id = $1", [beto.id]);
    const b = navegador();
    const venc = await b.enviar('/login', '/login', { email: beto.email, senha: 'Senha-boa-1' });
    assert.strictEqual(venc.status, 403); assert.match(venc.corpo, /temporária venceu/);
    await db.query('UPDATE users SET must_change_password = false, senha_temporaria_ate = NULL WHERE id = $1', [beto.id]);
    assert.strictEqual((await b.enviar('/login', '/login', { email: beto.email, senha: 'Senha-boa-1' })).status, 302);

    // Verificação em duas etapas: liga com senha e código; o login passa a pedir o código, que não vale duas vezes.
    const DE = require('../src/duas-etapas');
    const tela = await b.pedir('/conta/duas-etapas');
    assert.match(tela.corpo, /src="data:image\/png;base64/);
    const segredo = /<code>([A-Z2-7 ]+)<\/code>/.exec(tela.corpo)[1].replace(/ /g, '');
    const doBeto = async () => (await db.query('SELECT totp_segredo, cardinality(totp_reserva_hash) AS n FROM users WHERE id = $1', [beto.id])).rows[0];
    assert.strictEqual((await b.enviar('/conta/duas-etapas', '/conta/duas-etapas', { senha: 'errada', codigo: DE.codigo(segredo) })).status, 400);
    assert.strictEqual((await doBeto()).totp_segredo, null);
    const ligou = await b.enviar('/conta/duas-etapas', '/conta/duas-etapas', { senha: 'Senha-boa-1', codigo: DE.codigo(segredo) });
    const reserva = [...ligou.corpo.matchAll(/<code>([A-Z2-7]{5}-[A-Z2-7]{5})<\/code>/g)].map((m) => m[1]);
    assert.strictEqual(reserva.length, 8); assert.strictEqual((await doBeto()).totp_segredo, segredo);
    const b2 = navegador();
    const senhaOk = await b2.enviar('/login', '/login', { email: beto.email, senha: 'Senha-boa-1', next: '/conta' });
    assert.strictEqual(senhaOk.para, '/login/codigo');
    assert.strictEqual((await b2.pedir('/conta')).status, 302, 'só com a senha nenhuma tela abre');
    assert.strictEqual((await b2.enviar('/login/codigo', '/login/codigo', { codigo: DE.codigo(segredo, DE.passoDe() - 5) })).status, 401);
    const entrouComReserva = await b2.enviar('/login/codigo', '/login/codigo', { codigo: reserva[0].toLowerCase() });
    assert.strictEqual(entrouComReserva.para, '/conta'); assert.strictEqual((await b2.pedir('/conta')).status, 200);
    assert.strictEqual((await doBeto()).n, 7);
    const b3 = navegador(); await b3.enviar('/login', '/login', { email: beto.email, senha: 'Senha-boa-1' });
    assert.strictEqual((await b3.enviar('/login/codigo', '/login/codigo', { codigo: reserva[0] })).status, 401, 'código de reserva vale uma vez');
    await db.query('UPDATE users SET totp_ultimo = 0 WHERE id = $1', [beto.id]);
    const agora = DE.codigo(segredo);
    assert.deepStrictEqual((await Promise.all([DE.usar(beto.id, agora), DE.usar(beto.id, agora)])).sort(), [false, true], 'o mesmo código não entra duas vezes');
    assert.strictEqual((await b2.enviar('/conta/duas-etapas', '/conta/duas-etapas/desligar', { senha: 'Senha-boa-1', codigo: reserva[1] })).para, '/conta');
    assert.strictEqual((await doBeto()).totp_segredo, null);

    // Arquivo enviado pela empresa A não aparece, não abre e não é removido pela empresa B; o baixado da fonte é de todos.
    const a = navegador(); await a.enviar('/login', '/login', { email: ana.email, senha: 'Senha-boa-1' });
    const { rows: [l] } = await db.query("INSERT INTO licitacoes (fontes, chave, objeto) VALUES ('{pncp}', $1, 'Teste') RETURNING id", [`t${suf}`]);
    const contar = async () => (await db.query('SELECT count(*)::int AS n FROM licitacao_arquivos WHERE licitacao_id = $1', [l.id])).rows[0].n;
    await a.arquivo('/conta', `/licitacoes/${l.id}/arquivos/enviar`, PDF);
    assert.strictEqual(await contar(), 0, 'sem acompanhar não envia');
    for (const [c, u] of [[c1.id, ana.id], [c2.id, beto.id]]) await db.query('INSERT INTO favoritos (company_id, licitacao_id, created_by) VALUES ($1, $2, $3)', [c, l.id, u]);
    await a.arquivo('/conta', `/licitacoes/${l.id}/arquivos/enviar`, PDF);
    const { rows: [arq] } = await db.query('SELECT id, company_id FROM licitacao_arquivos WHERE licitacao_id = $1', [l.id]);
    assert.strictEqual(arq.company_id, c1.id);
    const end = `/licitacoes/${l.id}/arquivos/${arq.id}`;
    assert.strictEqual((await a.pedir(end)).status, 200); assert.strictEqual((await b.pedir(end)).status, 404);
    await b.enviar('/conta', `${end}/excluir`, {}); assert.strictEqual(await contar(), 1);
    await db.query("INSERT INTO licitacao_arquivos (licitacao_id, tipo, titulo, conteudo, ordem) VALUES ($1, 'edital', 'E.pdf', $2, 0)", [l.id, PDF]);
    const AL = require('../src/arquivos-licitacao');
    assert.deepStrictEqual([(await AL.listar(l.id, c1.id)).length, (await AL.listar(l.id, c2.id)).length], [2, 1]);

    // Telas de lista (com busca) e de detalhe.
    const busca = await a.pedir('/licitacoes?q=teste'); assert.strictEqual(busca.status, 200);
    const det = await a.pedir(`/licitacoes/${l.id}`); assert.strictEqual(det.status, 200); assert.match(det.corpo, /TR\.pdf/);

    // Mesmo com o edital já baixado da fonte, a tela oferece o envio manual; o arquivo enviado vai para o parecer da empresa
    // (e só dela) e aparece antes do baixado.
    assert.match(det.corpo, /<summary[^>]*>Enviar arquivo<\/summary>/);
    assert.match(det.corpo, new RegExp(`action="/licitacoes/${l.id}/arquivos/enviar`));
    const env = await a.arquivo(`/licitacoes/${l.id}`, `/licitacoes/${l.id}/arquivos/enviar`, PDF, 'edital', 'certo.pdf');
    assert.strictEqual(env.para, `/licitacoes/${l.id}#documentos-edital`);
    const fluxo = await a.pedir(`/processos/${l.id}`);
    assert.match(fluxo.corpo, /arquivos\/enviar\?_csrf=[^"]+de=fluxo"/); assert.match(fluxo.corpo, /arquivos\/baixar\?de=fluxo"/);
    assert.strictEqual((await a.enviar('/conta', `${end}/excluir?de=fluxo`, {})).para, `/processos/${l.id}#documentos-edital`);
    await a.arquivo('/conta', `/licitacoes/${l.id}/arquivos/enviar`, PDF);
    assert.deepStrictEqual((await AL.listar(l.id, c1.id)).map((x) => [x.tipo, x.titulo, x.enviado]), [['edital', 'certo.pdf', true], ['edital', 'E.pdf', false], ['tr', 'TR.pdf', true]]);
    const { arquivosEmpresa } = require('../src/parecer')._internos;
    assert.deepStrictEqual((await arquivosEmpresa(c1.id, l.id)).map((x) => [x.titulo, x.tipoInformado]),
      [['TR.pdf (anexado pela empresa)', 'Termo de Referência'], ['certo.pdf (anexado pela empresa)', 'Edital']]);
    assert.deepStrictEqual(await arquivosEmpresa(c2.id, l.id), []);

    // 10 erros no mesmo e-mail bloqueiam, mesmo com a senha certa depois.
    const x = navegador();
    for (let i = 0; i < 10; i++) assert.strictEqual((await x.enviar('/login', '/login', { email: ana.email, senha: 'errada' })).status, 401);
    assert.strictEqual((await x.enviar('/login', '/login', { email: ana.email, senha: 'Senha-boa-1' })).status, 429);
  } finally {
    app.kill(); correio.close(); await db.pool.end();
  }
});
