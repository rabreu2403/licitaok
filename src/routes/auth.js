'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const { requireLogin, flash, loginLimiter } = require('../middleware');
const perfil = require('../perfil');

const router = express.Router();
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : '/licitacoes');

router.get('/', (req, res) => (req.user ? res.redirect('/licitacoes') : res.render('home')));

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/licitacoes');
  res.render('login', { erro: null, email: '', next: req.query.next || '' });
});

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const { rows } = await db.query('SELECT * FROM users WHERE lower(email) = $1', [email]);
    const u = rows[0];
    const ok = u && (await bcrypt.compare(String(req.body.senha || ''), u.password_hash));
    if (!ok) return res.status(401).render('login', { erro: 'E-mail ou senha inválidos.', email, next: req.body.next || '' });
    if (!u.active) return res.status(403).render('login', { erro: 'Usuário desativado. Fale com o administrador da sua empresa.', email, next: '' });
    req.resetLoginLimiter();
    const isPlat = config.platformAdmins.includes(email);
    await db.query('UPDATE users SET last_login_at = now(), is_platform_admin = (is_platform_admin OR $2) WHERE id = $1', [u.id, isPlat]);
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = u.id;
      res.redirect(safeNext(req.body.next));
    });
  } catch (e) { next(e); }
});

router.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

router.get('/cadastro', (req, res) => {
  if (!config.allowSignup) return res.status(403).render('erro', { titulo: 'Cadastro fechado', mensagem: 'Novos cadastros de empresas estão desativados. Fale com o administrador da plataforma.' });
  res.render('cadastro', { erro: null, v: {} });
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
  const senha = String(req.body.senha || '');
  let erro = null;
  if (!v.empresa || !v.nome) erro = 'Preencha o nome da empresa e o seu nome.';
  const cnpjs = perfil.extrairCnpjs(v.cnpjs);
  const invalidos = cnpjs.filter((c) => !perfil.cnpjValido(c));
  if (!erro && !cnpjs.length) erro = 'Informe pelo menos um CNPJ que participará das licitações.';
  else if (!erro && invalidos.length) erro = `CNPJ inválido: ${invalidos.map(perfil.formatarCnpj).join(', ')}`;
  else if (!emailOk(v.email)) erro = 'E-mail inválido.';
  else if (senha.length < 8) erro = 'A senha deve ter pelo menos 8 caracteres.';
  else if (senha !== req.body.senha2) erro = 'As senhas não conferem.';
  if (erro) return res.status(400).render('cadastro', { erro, v });
  try {
    const hash = await bcrypt.hash(senha, 10);
    const userId = await db.tx(async (c) => {
      const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM users');
      const { rows: [comp] } = await c.query(
        `INSERT INTO companies (name, palavras_chave, licitante_classificacoes, licitante_esferas, licitante_administracoes, licitante_modalidades)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [v.empresa, perfil.parsePalavras(v.produtos), v.licitante.classificacoes, v.licitante.esferas, v.licitante.administracoes, v.licitante.modalidades]);
      for (const cnpj of cnpjs) await c.query('INSERT INTO empresa_cnpjs (company_id, cnpj) VALUES ($1, $2)', [comp.id, cnpj]);
      // O primeiro usuário da instalação também vira administrador da plataforma.
      const plat = n === 0 || config.platformAdmins.includes(v.email);
      const { rows: [u] } = await c.query(
        `INSERT INTO users (company_id, name, email, password_hash, role, is_platform_admin)
         VALUES ($1, $2, $3, $4, 'admin', $5) RETURNING id`,
        [comp.id, v.nome, v.email, hash, plat],
      );
      // O administrador começa habilitado em todos os CNPJs informados no cadastro (ajustável em Minha conta).
      await c.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id) SELECT $1, id FROM empresa_cnpjs WHERE company_id = $2', [u.id, comp.id]);
      return { userId: u.id, companyId: comp.id };
    }).then(async (r) => {
      // Consulta os CNPJs na Receita em segundo plano e sugere palavras-chave a partir dos CNAEs.
      perfil.adicionarCnpjs(r.companyId, cnpjs).catch((e) => console.error('[perfil]', e.message));
      return r.userId;
    });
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
  res.status(status).render('conta', { erro, cnpjs: await usuarioCnpjs.daEmpresa(req.user.company_id, req.user.id), formatarCnpj: perfil.formatarCnpj });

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

router.post('/conta/senha', requireLogin, async (req, res, next) => {
  try {
    const { rows: [u] } = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    const nova = String(req.body.nova || '');
    let erro = null;
    if (!(await bcrypt.compare(String(req.body.atual || ''), u.password_hash))) erro = 'Senha atual incorreta.';
    else if (nova.length < 8) erro = 'A nova senha deve ter pelo menos 8 caracteres.';
    else if (nova !== req.body.nova2) erro = 'As senhas não conferem.';
    if (erro) return renderConta(req, res, erro, 400);
    await db.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [req.user.id, await bcrypt.hash(nova, 10)]);
    flash(req, 'ok', 'Senha alterada.');
    res.redirect('/licitacoes');
  } catch (e) { next(e); }
});

module.exports = router;
