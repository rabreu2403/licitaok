'use strict';
// Sala do Time: conversa com o Time de Licitação inteiro sobre os editais, com pedidos de ação confirmados pela pessoa.
const express = require('express');
const S = require('../sala-time');
const T = require('../time-licitacao');
const db = require('../db');
const { requireLogin } = require('../middleware');

const router = express.Router();
router.use('/time/sala', requireLogin);

const paraTela = (m) => ({
  id: m.id, papel: m.papel, agente: m.agente,
  html: m.papel === 'agente' ? S.formatar(m.texto) : null, texto: m.papel === 'pessoa' ? m.texto : null,
  acoes: (m.acoes || []).map((a) => ({ id: a.id, agente: a.agente, resumo: a.resumo, status: a.expirada ? 'expirada' : a.status, resultado: a.resultado, link: a.link })),
});

router.get('/time/sala', async (req, res, next) => {
  try {
    const { agentes } = await T.listar(req.user.company_id);
    let inicio = '';
    const lid = Number(req.query.edital) || 0;
    if (lid) {
      const { rows: [l] } = await db.query(
        'SELECT l.id, l.objeto, f.apelido FROM licitacoes l LEFT JOIN favoritos f ON f.company_id = $1 AND f.licitacao_id = l.id WHERE l.id = $2', [req.user.company_id, lid]);
      if (l && !(await require('../usuarioCnpjs').nivelEdital(req.user, lid))) { /* edital de CNPJ sem acesso: não cita */ } else if (l) inicio = `Sobre o edital ${l.id} (${l.apelido || String(l.objeto || '').slice(0, 60)}): `;
    }
    res.render('time-sala', { agentes, inicio, iaLigada: S.configurado(), LIMITE: S.LIMITE_DIA });
  } catch (e) { next(e); }
});

router.get('/time/sala/mensagens', async (req, res, next) => {
  try {
    const msgs = await S.historico(req.user.company_id, req.user.id);
    res.json({ ok: true, ligado: S.configurado(), mensagens: msgs.map(paraTela) });
  } catch (e) { next(e); }
});

router.post('/time/sala/mensagens', async (req, res) => {
  try {
    const novas = await S.conversar(req.user.company_id, req.user, req.body.texto);
    res.json({ ok: true, mensagens: novas.map(paraTela) });
  } catch (e) {
    if (!e.publico) console.error('[sala do time]', e.message);
    res.status(e.publico ? 400 : 500).json({ ok: false, erro: e.publico ? e.message : 'Não consegui responder agora. Tente de novo em instantes.' });
  }
});

router.post('/time/sala/acao/:id', async (req, res) => {
  try {
    const a = await S.decidir(req.user.company_id, req.user, req.params.id, String(req.body.decisao || ''));
    res.json({ ok: true, acao: { id: a.id, agente: a.agente, resumo: a.resumo, status: a.status, resultado: a.resultado, link: a.link } });
  } catch (e) {
    if (!e.publico) console.error('[sala do time] ação', e.message);
    res.status(e.publico ? 400 : 500).json({ ok: false, erro: e.publico ? e.message : 'Não consegui fazer agora. Tente de novo em instantes.' });
  }
});

router.post('/time/sala/limpar', async (req, res, next) => {
  try {
    await S.limpar(req.user.company_id, req.user.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
