'use strict';
// Assistente de IA do perfil: conversa, sugestões (aceitar/recusar) e revisão periódica.
const express = require('express');
const path = require('path');
const ejs = require('ejs');
const db = require('../db');
const assistente = require('../assistente');
const { decidir } = require('../assistente/aplicar');
const { requireLogin, flash, ehPagina } = require('../middleware');

const router = express.Router();
router.use('/empresa/assistente', requireLogin);
const id = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
const viaFetch = (req) => req.get('x-requested-with') === 'fetch';

// Quantas sugestões aguardam decisão (badge no menu e no ícone de ajuda).
async function contador(req, res, next) {
  res.locals.assistenteLigado = assistente.configurado();
  res.locals.sugestoesPendentes = 0;
  if (!req.user || !ehPagina(req)) return next();
  try {
    const { rows: [r] } = await db.query("SELECT count(*)::int AS n FROM perfil_sugestoes WHERE company_id = $1 AND status = 'pendente'", [req.user.company_id]);
    res.locals.sugestoesPendentes = r.n;
    next();
  } catch (e) { next(e); }
}

async function carregar(req, conversaId) {
  const { rows: [c] } = await db.query("SELECT * FROM assistente_conversas WHERE id = $1 AND company_id = $2 AND (user_id = $3 OR tipo = 'revisao')", [conversaId, req.user.company_id, req.user.id]);
  return c;
}

async function sugestoesPorId(companyId, ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT s.*, u.name AS decidido_nome FROM perfil_sugestoes s LEFT JOIN users u ON u.id = s.decidido_por
      WHERE s.company_id = $1 AND s.id = ANY($2::int[])`, [companyId, ids]);
  return new Map(rows.map((s) => [s.id, s]));
}

async function itensDaTela(req, conv) {
  const itens = assistente.paraTela(conv.mensagens);
  const mapa = await sugestoesPorId(req.user.company_id, itens.flatMap((i) => i.sugestoes || []));
  for (const i of itens) i.cartoes = (i.sugestoes || []).map((s) => mapa.get(s)).filter(Boolean);
  return itens;
}

// HTML das mensagens (mesmo partial da página), para a tela inserir sem recarregar.
function renderizarItens(res, itens) {
  return ejs.renderFile(path.join(__dirname, '..', '..', 'views', 'partials', 'assistente-itens.ejs'),
    { itens, formatar: assistente.formatar, csrf: res.locals.csrf, dataHora: res.locals.dataHora });
}

// Abre a conversa mais recente do usuário (ou começa a configuração inicial).
router.get('/empresa/assistente', async (req, res, next) => {
  try {
    if (!assistente.configurado()) return res.render('assistente', { conv: null, itens: [], conversas: [], pendentes: [], desligado: true, aguardando: false });
    const { rows: [c] } = await db.query(
      "SELECT id FROM assistente_conversas WHERE company_id = $1 AND (user_id = $2 OR tipo = 'revisao') ORDER BY atualizado_em DESC LIMIT 1",
      [req.user.company_id, req.user.id]);
    if (c) return res.redirect(`/empresa/assistente/${c.id}`);
    const nova = await assistente.criarConversa({ companyId: req.user.company_id, userId: req.user.id, primeira: assistente.abertura(req.user) });
    res.redirect(`/empresa/assistente/${nova.id}`);
  } catch (e) { next(e); }
});

router.post('/empresa/assistente/nova', async (req, res, next) => {
  try {
    const primeira = String(req.body.tema || '') === 'inicio' ? assistente.abertura(req.user)
      : `${assistente.OCULTA}nova⟧ ${req.user.name} abriu uma nova conversa. Veja o perfil, diga em duas frases como ele está e pergunte o que a pessoa quer ajustar.`;
    const nova = await assistente.criarConversa({ companyId: req.user.company_id, userId: req.user.id, primeira });
    res.redirect(`/empresa/assistente/${nova.id}`);
  } catch (e) { next(e); }
});

router.get('/empresa/assistente/:id', async (req, res, next) => {
  try {
    if (!assistente.configurado()) return res.redirect('/empresa/assistente');
    const conv = await carregar(req, id(req.params.id));
    if (!conv) return res.status(404).render('erro', { titulo: 'Conversa não encontrada', mensagem: 'Esta conversa não existe ou é de outra empresa.' });
    const [itens, { rows: conversas }, { rows: pendentes }] = await Promise.all([
      itensDaTela(req, conv),
      db.query(`SELECT c.id, c.tipo, c.criado_em, c.atualizado_em, u.name AS autor FROM assistente_conversas c LEFT JOIN users u ON u.id = c.user_id
                 WHERE c.company_id = $1 AND (c.user_id = $2 OR c.tipo = 'revisao') ORDER BY c.atualizado_em DESC LIMIT 20`, [req.user.company_id, req.user.id]),
      db.query("SELECT * FROM perfil_sugestoes WHERE company_id = $1 AND status = 'pendente' ORDER BY criado_em DESC LIMIT 100", [req.user.company_id]),
    ]);
    res.render('assistente', {
      conv, itens, conversas, pendentes, desligado: false,
      aguardando: assistente.pendente(conv.mensagens) && !assistente.emAndamento.has(conv.id),
      respondendo: assistente.emAndamento.has(conv.id),
      formatar: assistente.formatar,
    });
  } catch (e) { next(e); }
});

// Envia uma mensagem (ou, sem texto, pede a resposta da mensagem pendente).
router.post('/empresa/assistente/:id/mensagem', async (req, res, next) => {
  try {
    const conv = await carregar(req, id(req.params.id));
    if (!conv) return viaFetch(req) ? res.status(404).json({ ok: false, erro: 'Conversa não encontrada.' }) : res.redirect('/empresa/assistente');
    const antes = assistente.paraTela(conv.mensagens).length;
    const r = await assistente.conversar(conv.id, { texto: req.body.texto, user: req.user, companyId: req.user.company_id });
    if (!viaFetch(req)) {
      if (!r.ok) flash(req, 'erro', r.erro);
      return res.redirect(`/empresa/assistente/${conv.id}#fim`);
    }
    const depois = await itensDaTela(req, await carregar(req, conv.id));
    // Devolve só o que é novo (a mensagem do usuário já está na tela).
    const novos = depois.slice(antes).filter((i) => i.papel === 'assistente');
    res.json({ ok: r.ok, erro: r.erro || null, html: await renderizarItens(res, novos), novas: r.sugestoes.length });
  } catch (e) {
    if (viaFetch(req)) { console.error('[assistente]', e.message); return res.status(500).json({ ok: false, erro: 'Erro inesperado. Tente de novo.' }); }
    next(e);
  }
});

router.post('/empresa/assistente/sugestoes/:id/:acao(aceitar|recusar)', async (req, res, next) => {
  try {
    const r = await decidir(id(req.params.id), req.user, req.params.acao === 'aceitar');
    if (viaFetch(req)) {
      const s = r.sugestao && (await sugestoesPorId(req.user.company_id, [r.sugestao.id])).get(r.sugestao.id);
      const html = s ? await renderizarItens(res, [{ papel: 'cartao', cartoes: [s] }]) : '';
      return res.json({ ok: r.ok, mensagem: r.mensagem, html });
    }
    flash(req, r.ok ? 'ok' : 'erro', r.mensagem);
    res.redirect(req.get('referer') || '/empresa/assistente');
  } catch (e) {
    if (viaFetch(req)) { console.error('[assistente]', e.message); return res.status(500).json({ ok: false, mensagem: 'Não foi possível aplicar a sugestão. Tente de novo.' }); }
    next(e);
  }
});

// Revisão do perfil sob demanda (a automática roda sozinha a cada ASSISTENTE_REVISAO_DIAS dias).
router.post('/empresa/assistente/revisar', async (req, res, next) => {
  try {
    if (!assistente.configurado()) return res.redirect('/empresa/assistente');
    const r = await require('../assistente/revisao').revisarEmpresa(req.user.company_id, { userId: req.user.id, forcar: true });
    if (r.erro) flash(req, 'erro', r.erro);
    else flash(req, 'ok', r.sugestoes.length ? `Revisão pronta: ${r.sugestoes.length} sugestão(ões) para você decidir.` : 'Revisão pronta: nenhum ajuste necessário por enquanto.');
    res.redirect(`/empresa/assistente/${r.conversaId}#fim`);
  } catch (e) { next(e); }
});

module.exports = { router, contador };
