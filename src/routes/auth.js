'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const { requireLogin, flash, loginLimiter } = require('../middleware');
const rs = require('../resetSenha');
const CE = require('../confirmarEmail');
const DE = require('../duas-etapas');
const perfil = require('../perfil');
const layout = require('../layout');
const social = require('../login-social');

const router = express.Router();
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
// Só caminhos do próprio site. "/\\site" conta como outro site: o navegador lê a barra invertida como "//".
const safeNext = (n) => (typeof n === 'string' && /^\/(?![\/\\])/.test(n) && !/[\u0000-\u001f]/.test(n) ? n : '/licitacoes');

const SEM_SENHA = 'Você ainda não tem senha no LicitaOK. Crie uma em Minha conta.';
const HASH_FALSO = bcrypt.hashSync(require('crypto').randomBytes(16).toString('hex'), 10);
const cadastrosIp = rs.limitador(5, 60 * 60_000);      // 5 cadastros por hora por IP
const codigosUsuario = rs.limitador(10, 15 * 60_000);   // 10 códigos de verificação por 15 minutos por usuário
const confirmacoes = rs.limitador(3, 60 * 60_000);     // 3 reenvios de confirmação por hora por usuário

router.get('/', (req, res) => (req.user ? res.redirect(layout.telaInicial(req.user, req)) : res.render('home')));

// Abre a sessão da pessoa (depois da senha e, se ligada, da verificação em duas etapas).
async function abrirSessao(req, res, next, u, destino) {
  // Administrador da plataforma: só com o e-mail confirmado (senão bastava se cadastrar com o endereço de outra pessoa).
  const isPlat = u.email_confirmado && config.platformAdmins.includes(u.email.toLowerCase());
  await db.query('UPDATE users SET last_login_at = now(), is_platform_admin = (is_platform_admin OR $2) WHERE id = $1', [u.id, isPlat]);
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId = u.id;
    res.redirect(destino ? safeNext(destino) : layout.telaInicial(u, req)); // sem destino: a tela inicial escolhida pela pessoa
  });
}

// Depois de saber quem é a pessoa (senha ou login social): pede o código, se a verificação em duas etapas estiver ligada, ou entra.
async function entrar(req, res, next, u, destino) {
  if (!u.totp_segredo) return abrirSessao(req, res, next, u, destino);
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.duasEtapas = DE.pendente(u, destino ? safeNext(destino) : '');
    res.redirect('/login/codigo');
  });
}

router.get('/login', (req, res) => {
  if (req.user) return res.redirect(layout.telaInicial(req.user, req));
  res.render('login', { erro: null, email: '', next: req.query.next || '' });
});

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const { rows } = await db.query('SELECT * FROM users WHERE lower(email) = $1', [email]);
    const u = rows[0];
    // Sem usuário, compara com um hash qualquer: o tempo de resposta não conta se o e-mail existe.
    const ok = (await bcrypt.compare(String(req.body.senha || ''), u ? u.password_hash : HASH_FALSO)) && !!u;
    if (!ok) return res.status(401).render('login', { erro: 'E-mail ou senha inválidos.', email, next: req.body.next || '' });
    if (!u.active) return res.status(403).render('login', { erro: 'Usuário desativado. Fale com o administrador da sua empresa.', email, next: '' });
    if (u.must_change_password && u.senha_temporaria_ate && new Date(u.senha_temporaria_ate) < new Date()) {
      return res.status(403).render('login', { erro: 'A senha temporária venceu. Use "Esqueci minha senha" para criar a sua, ou peça outra ao administrador da empresa.', email, next: '' });
    }
    if (CE.exigir(u)) {
      const env = confirmacoes(u.id) ? await CE.enviar(u) : { ok: true }; // acima do limite, valem os links já enviados
      return res.status(403).render('confirmar-email', { para: u.email, token: null, falhou: !env.ok });
    }
    req.resetLoginLimiter();
    await entrar(req, res, next, u, req.body.next);
  } catch (e) { next(e); }
});

// Segunda etapa: código do aplicativo autenticador ou de reserva.
router.get('/login/codigo', (req, res) => {
  if (!req.session.duasEtapas) return res.redirect('/login');
  res.render('login-codigo', { erro: null });
});
router.post('/login/codigo', async (req, res, next) => {
  try {
    const p = req.session.duasEtapas;
    const { rows: [u] } = p ? await db.query('SELECT * FROM users WHERE id = $1', [p.id]) : { rows: [] };
    if (!DE.pendenteVale(p, u)) {
      delete req.session.duasEtapas;
      flash(req, 'erro', 'O prazo para digitar o código acabou. Entre de novo.');
      return res.redirect('/login');
    }
    if (!codigosUsuario(u.id)) return res.status(429).render('login-codigo', { erro: 'Muitas tentativas. Aguarde 15 minutos.' });
    if (!(await DE.usar(u.id, req.body.codigo))) return res.status(401).render('login-codigo', { erro: 'Código inválido ou já usado. Espere o próximo código do aplicativo e tente de novo.' });
    await abrirSessao(req, res, next, u, p.next);
  } catch (e) { next(e); }
});

router.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

// O link abre uma página com o botão: programas de e-mail abrem links sozinhos e confirmariam sem a pessoa.
router.get('/confirmar-email', (req, res) => {
  res.set('Cache-Control', 'no-store').render('confirmar-email', { para: null, token: String(req.query.t || ''), falhou: false });
});
router.post('/confirmar-email', async (req, res, next) => {
  try {
    const ok = await CE.confirmar(req.body.t);
    if (ok) flash(req, 'ok', 'E-mail confirmado. Entre com o seu e-mail e senha.');
    else flash(req, 'erro', 'Este link é inválido ou venceu. Entre com o seu e-mail e senha para receber outro.');
    res.redirect(ok ? `/login?next=${encodeURIComponent(require('../assistente').configurado() ? '/empresa/assistente' : '/empresa/perfil')}` : '/login');
  } catch (e) { next(e); }
});

router.get('/cadastro', (req, res) => {
  if (!config.allowSignup) return res.status(403).render('erro', { titulo: 'Cadastro fechado', mensagem: 'Novos cadastros de empresas estão desativados. Fale com o administrador da plataforma.' });
  if (req.query.senha) delete req.session.socialNovo; // "prefiro usar e-mail e senha"
  const s = social.cadastroPendente(req);
  res.render('cadastro', { erro: null, v: s ? { nome: s.nome, email: s.email, social: s } : {} });
});

// Cadastro de nova empresa: quem cadastra vira o ADMINISTRADOR (único) da empresa.
router.post('/cadastro', async (req, res, next) => {
  if (!config.allowSignup) return res.status(403).end();
  const v = {
    empresa: String(req.body.empresa || '').trim(),
    cnpjs: String(req.body.cnpjs || ''),
    produtos: String(req.body.produtos || ''),
    nome: String(req.body.nome || '').trim(),
    email: String(req.body.email || '').trim().toLowerCase(),
    licitante: require('../licitante').prefsDoForm(req.body),
  };
  // Quem veio do Google, Apple ou LinkedIn: o e-mail é o que o provedor confirmou (não o do formulário) e não há senha.
  const s = social.cadastroPendente(req);
  if (s) { v.email = s.email; v.social = s; }
  const senha = String(req.body.senha || '');
  if (req.body.social && !s) return res.status(400).render('cadastro', { erro: 'O prazo para completar o cadastro acabou. Entre de novo com a sua conta ou crie uma senha abaixo.', v });
  let erro = null;
  if (!v.empresa || !v.nome) erro = 'Preencha o nome da empresa e o seu nome.';
  const cnpjs = perfil.extrairCnpjs(v.cnpjs);
  const invalidos = cnpjs.filter((c) => !perfil.cnpjValido(c));
  if (!erro && !cnpjs.length) erro = 'Informe pelo menos um CNPJ que participará das licitações.';
  else if (!erro && invalidos.length) erro = `CNPJ inválido: ${invalidos.map(perfil.formatarCnpj).join(', ')}`;
  else if (!emailOk(v.email)) erro = 'E-mail inválido.';
  else if (!s && rs.erroSenha(senha, v.email)) erro = rs.erroSenha(senha, v.email);
  else if (!s && senha !== req.body.senha2) erro = 'As senhas não conferem.';
  if (erro) return res.status(400).render('cadastro', { erro, v });
  if (!cadastrosIp(req.ip)) return res.status(429).render('cadastro', { erro: 'Muitos cadastros deste computador. Tente de novo em uma hora.', v });
  try {
    const hash = s ? await social.senhaDesconhecida() : await bcrypt.hash(senha, rs.BCRYPT_CUSTO);
    let confirmado = false;
    const userId = await db.tx(async (c) => {
      const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM users');
      const { rows: [comp] } = await c.query(
        `INSERT INTO companies (name, palavras_chave, licitante_classificacoes, licitante_esferas, licitante_administracoes, licitante_modalidades)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [v.empresa, perfil.parsePalavras(v.produtos), v.licitante.classificacoes, v.licitante.esferas, v.licitante.administracoes, v.licitante.modalidades]);
      for (const cnpj of cnpjs) await c.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2)', [comp.id, cnpj]);
      // O primeiro usuário da instalação também vira administrador da plataforma.
      // Os de PLATFORM_ADMIN_EMAILS só viram administradores ao entrar com o e-mail confirmado (POST /login).
      const plat = n === 0;
      confirmado = plat || !!s; // instalação nova: o dono entra direto, antes de configurar o e-mail
      const { rows: [u] } = await c.query(
        `INSERT INTO users (company_id, name, email, password_hash, role, is_platform_admin, email_confirmado, sem_senha)
         VALUES ($1, $2, $3, $4, 'admin', $5, $6, $7) RETURNING id`,
        [comp.id, v.nome, v.email, hash, plat, confirmado, !!s],
      );
      if (s && !await social.vincular(u.id, s, c)) throw Object.assign(new Error('identidade já vinculada'), { code: '23505' });
      // O administrador começa habilitado em todos os CNPJs informados no cadastro (ajustável em Minha conta).
      await c.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id) SELECT $1, id FROM empresa_cnpjs WHERE company_id = $2', [u.id, comp.id]);
      return { userId: u.id, companyId: comp.id };
    }).then(async (r) => {
      // Consulta os CNPJs na Receita em segundo plano e sugere palavras-chave a partir dos CNAEs.
      perfil.adicionarCnpjs(r.companyId, cnpjs).catch((e) => console.error('[perfil]', e.message));
      return r.userId;
    });
    if (CE.exigir({ role: 'admin', email_confirmado: confirmado })) {
      const env = await CE.enviar({ id: userId, name: v.nome, email: v.email });
      return res.render('confirmar-email', { para: v.email, token: null, falhou: !env.ok });
    }
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = userId;
      // Com o assistente de IA ligado, o cliente novo cai direto na conversa de configuração do perfil.
      if (require('../assistente').configurado()) {
        flash(req, 'ok', 'Empresa criada! Você é o administrador. O assistente vai ajudar a montar o perfil de oportunidades.');
        return res.redirect('/empresa/assistente');
      }
      flash(req, 'ok', 'Empresa criada! Você é o administrador. Estamos consultando os CNPJs na Receita para montar o perfil de busca; revise as palavras-chave em "Perfil".');
      res.redirect('/empresa/perfil');
    });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(400).render('cadastro', { erro: 'Este e-mail já está cadastrado.', v });
    }
    next(e);
  }
});

const usuarioCnpjs = require('../usuarioCnpjs');
const renderConta = async (req, res, erro = null, status = 200) =>
  res.status(status).render('conta', { erro, cnpjs: await usuarioCnpjs.daEmpresa(req.user.company_id, req.user.id), formatarCnpj: perfil.formatarCnpj,
    vinculadas: await social.daPessoa(req.user.id),
    ...(await db.query('SELECT totp_desde AS "duasEtapas", sem_senha AS "semSenha" FROM users WHERE id = $1', [req.user.id])).rows[0] });

router.get('/conta', requireLogin, async (req, res, next) => {
  try { await renderConta(req, res); } catch (e) { next(e); }
});

// Minha conta → CNPJs em que o usuário está habilitado (limita a escolha ao acompanhar um edital).
// Só o administrador altera (ele mesmo, aqui; os demais em Usuários): os CNPJs limitam o que cada um vê no Acompanhamento.
router.post('/conta/cnpjs', requireLogin, async (req, res, next) => {
  try {
    if (req.user.role !== 'admin') {
      if (req.get('x-requested-with') === 'fetch') return res.status(403).json({ ok: false, mensagem: 'Só o administrador da empresa altera os CNPJs.' });
      flash(req, 'erro', 'Só o administrador da empresa altera os CNPJs (Usuários).');
      return res.redirect('/conta#cnpjs');
    }
    await usuarioCnpjs.definir(req.user.company_id, req.user.id, req.body.cnpj);
    if (req.get('x-requested-with') === 'fetch') return res.json({ ok: true, mensagem: 'Salvo' });
    flash(req, 'ok', 'CNPJs atualizados.');
    res.redirect('/conta#cnpjs');
  } catch (e) { next(e); }
});

router.post('/conta', requireLogin, async (req, res, next) => {
  try {
    const nome = String(req.body.nome || '').trim();
    const { normalizarTelefone } = require('../whatsapp');
    const bruto = String(req.body.whatsapp || '').trim();
    const whats = bruto ? normalizarTelefone(bruto) : null;
    if (bruto && !whats) { flash(req, 'erro', 'Número de WhatsApp inválido. Use DDD + número, ex.: (11) 98888-7777.'); return res.redirect('/conta'); }
    const nota = req.body.alerta_nota_minima === '5' ? 5 : 4;
    await db.query(
      `UPDATE users SET name = coalesce(nullif($2, ''), name), whatsapp = $3::text, alerta_whatsapp = $4::boolean, alerta_nota_minima = $5,
              whatsapp_desde = CASE WHEN $3::text IS NOT NULL AND (whatsapp IS DISTINCT FROM $3::text OR NOT alerta_whatsapp) AND $4::boolean THEN now() ELSE whatsapp_desde END
        WHERE id = $1`,
      [req.user.id, nome, whats, req.body.alerta_whatsapp === '1', nota]);
    flash(req, 'ok', 'Dados atualizados.');
    res.redirect('/conta');
  } catch (e) { next(e); }
});

// Tela inicial em blocos (layout "Início em blocos" do celular): todos os itens do menu em quadros grandes.
router.get('/inicio', requireLogin, (req, res) => res.render('inicio'));

// Minha conta > Layout do app: cada pessoa escolhe o seu, com opções separadas para computador e celular.
router.get('/conta/layout', requireLogin, (req, res) => {
  const prefs = layout.ler(req.user.layout);
  res.render('layout', { prefs, L: layout, noCelular: layout.ehCelular(req),
    itens: Object.fromEntries(layout.APARELHOS.map((a) => [a, layout.itensDo(a, prefs, req.user, res.locals.ehSuporte)])) });
});
router.post('/conta/layout', requireLogin, async (req, res, next) => {
  try {
    const padrao = req.body.acao === 'padrao';
    await layout.gravar(req.user.id, padrao ? null : layout.doForm(req.body));
    flash(req, 'ok', padrao ? 'O layout voltou ao padrão no computador e no celular.' : 'Layout salvo. Ele vale para a sua conta em todos os seus aparelhos.');
    res.redirect('/conta/layout');
  } catch (e) { next(e); }
});

router.post('/conta/senha', requireLogin, async (req, res, next) => {
  try {
    const { rows: [u] } = await db.query('SELECT password_hash, sem_senha FROM users WHERE id = $1', [req.user.id]);
    const nova = String(req.body.nova || '');
    let erro = null;
    if (u.sem_senha) erro = SEM_SENHA;
    else if (!(await bcrypt.compare(String(req.body.atual || ''), u.password_hash))) erro = 'Senha atual incorreta.';
    else if (rs.erroSenha(nova, req.user.email)) erro = rs.erroSenha(nova, req.user.email);
    else if (nova !== req.body.nova2) erro = 'As senhas não conferem.';
    if (erro) return renderConta(req, res, erro, 400);
    await db.query('UPDATE users SET password_hash = $2, must_change_password = false, senha_temporaria_ate = NULL WHERE id = $1', [req.user.id, await bcrypt.hash(nova, rs.BCRYPT_CUSTO)]);
    await db.query("DELETE FROM session WHERE (sess->>'userId')::int = $1 AND sid <> $2", [req.user.id, req.sessionID]);
    flash(req, 'ok', 'Senha alterada. As sessões abertas em outros aparelhos foram encerradas.');
    res.redirect(layout.telaInicial(req.user, req));
  } catch (e) { next(e); }
});

// Verificação em duas etapas (opcional). Ligar e desligar pedem a senha: uma sessão esquecida aberta não basta.
const telaDuasEtapas = async (req, res, { erro = null, reserva = null, status = 200 } = {}) => {
  const { rows: [u] } = await db.query('SELECT totp_desde, cardinality(totp_reserva_hash) AS restam FROM users WHERE id = $1', [req.user.id]);
  if (!u.totp_desde && !req.session.totpNovo) req.session.totpNovo = DE.novoSegredo();
  const segredo = u.totp_desde ? null : req.session.totpNovo;
  res.status(status).set('Cache-Control', 'no-store').render('duas-etapas', { erro, reserva, ligada: u.totp_desde, restam: u.restam, segredo, qr: segredo && await DE.qr(segredo, req.user.email) });
};
const erroConfirmacao = async (req) => {
  if (!codigosUsuario(req.user.id)) return 'Muitas tentativas. Aguarde 15 minutos.';
  const { rows: [u] } = await db.query('SELECT password_hash, sem_senha FROM users WHERE id = $1', [req.user.id]);
  if (u.sem_senha) return SEM_SENHA;
  return (await bcrypt.compare(String(req.body.senha || ''), u.password_hash)) ? null : 'Senha atual incorreta.';
};

router.get('/conta/duas-etapas', requireLogin, async (req, res, next) => {
  try { await telaDuasEtapas(req, res); } catch (e) { next(e); }
});
router.post('/conta/duas-etapas', requireLogin, async (req, res, next) => {
  try {
    const segredo = req.session.totpNovo;
    const { rows: [u] } = await db.query('SELECT totp_desde FROM users WHERE id = $1', [req.user.id]);
    if (!segredo || u.totp_desde) return res.redirect('/conta/duas-etapas');
    let erro = await erroConfirmacao(req);
    const passo = erro ? null : DE.conferir(segredo, req.body.codigo);
    if (!erro && !passo) erro = 'Código inválido. Confira se a hora do celular está certa e digite o código que aparece agora.';
    if (erro) return telaDuasEtapas(req, res, { erro, status: 400 });
    const reserva = await DE.ligar(req.user.id, segredo, passo);
    delete req.session.totpNovo;
    await db.query("DELETE FROM session WHERE (sess->>'userId')::int = $1 AND sid <> $2", [req.user.id, req.sessionID]);
    await telaDuasEtapas(req, res, { reserva });
  } catch (e) { next(e); }
});
router.post('/conta/duas-etapas/desligar', requireLogin, async (req, res, next) => {
  try {
    const erro = (await erroConfirmacao(req)) || ((await DE.usar(req.user.id, req.body.codigo)) ? null : 'Código inválido ou já usado.');
    if (erro) return telaDuasEtapas(req, res, { erro, status: 400 });
    await DE.desligar(req.user.id);
    flash(req, 'ok', 'Verificação em duas etapas desligada.');
    res.redirect('/conta');
  } catch (e) { next(e); }
});

module.exports = router;
Object.assign(module.exports, { entrar, safeNext });
