'use strict';
// Página pública da licitação (sem login), aberta pelo link compartilhado no WhatsApp.
const express = require('express');
const db = require('../db');
const compartilhar = require('../compartilhar');
const config = require('../config');
const { resumo, moeda, dataHora } = require('../format');

const router = express.Router();

router.get('/edital/:ref', async (req, res, next) => {
  try {
    const id = Number(String(req.params.ref).split('-')[0]);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(404).render('erro', { titulo: 'Licitação não encontrada', mensagem: 'O link está incompleto ou a licitação não existe mais.' });
    const { rows: [l] } = await db.query(
      `SELECT id, numero, processo, objeto, informacao_complementar, ${require('../sources/modalidades').rotuloModalidadeSql('licitacoes')} AS modalidade, modo_disputa, situacao, srp, orgao_nome, unidade_nome,
              esfera, uf, municipio, valor_estimado, data_publicacao, data_abertura, data_encerramento, link, link_origem
         FROM licitacoes WHERE id = $1`, [id]);
    if (!l) return res.status(404).render('erro', { titulo: 'Licitação não encontrada', mensagem: 'O link está incompleto ou a licitação não existe mais.' });
    // Endereço canônico (com o nome do objeto), bom para quem busca no Google.
    const canonico = compartilhar.caminho(l);
    if (req.path !== canonico) return res.redirect(301, canonico);
    const local = [l.municipio, l.uf].filter(Boolean).join('/');
    const og = {
      titulo: resumo(l.objeto || 'Licitação', 110),
      descricao: [l.orgao_nome, local, l.valor_estimado ? `Valor estimado ${moeda(l.valor_estimado)}` : null,
        l.data_encerramento ? `Propostas até ${dataHora(l.data_encerramento)}` : null].filter(Boolean).join(' · '),
      url: compartilhar.url(l),
    };
    res.render('edital-publico', {
      titulo: resumo(l.objeto || 'Licitação', 70), og, l, wa: compartilhar.linkWhatsapp(l),
      cta: req.user ? `/licitacoes/${l.id}` : (config.allowSignup ? '/cadastro?origem=link-edital' : '/login'),
    });
  } catch (e) { next(e); }
});

module.exports = router;
