'use strict';
// Fluxo monitorado de cada licitação selecionada (acompanhada) pela empresa.
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db');
const P = require('../processo');
const parecerIA = require('../parecer');
const { getJson } = require('../sources/http');
const { requireLogin, flash } = require('../middleware');

const router = express.Router();
const MAX_MB = 15;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_MB * 1024 * 1024, files: 10 } });

const id = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
const dataOuNull = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
const txt = (v, max = 10000) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
function num(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  let s = String(v).trim().replace(/[R$\s]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

router.use('/processos', requireLogin);

// Garante que a licitação é acompanhada pela empresa do usuário (isolamento entre empresas).
router.param('lid', async (req, res, next, lid) => {
  try {
    const { rows: [f] } = await db.query(
      `SELECT f.*, l.objeto, l.orgao_nome, l.uf, l.municipio, ${require('../sources/modalidades').rotuloModalidadeSql('l')} AS modalidade, l.valor_estimado, l.data_encerramento,
              l.data_abertura, l.unidade_nome, (SELECT o.sigla FROM orgaos o WHERE o.cnpj = l.orgao_cnpj) AS orgao_sigla, l.numero, l.link, l.link_origem, l.raw, ec.cnpj AS cnpj_numero, ec.razao_social AS cnpj_razao
         FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id LEFT JOIN empresa_cnpjs ec ON ec.id = f.cnpj_id
        WHERE f.company_id = $1 AND f.licitacao_id = $2`, [req.user.company_id, id(lid)]);
    if (!f) {
      flash(req, 'aviso', 'Clique em "Acompanhar" para incluir a licitação no fluxo da empresa.');
      return res.redirect(`/licitacoes/${id(lid)}`);
    }
    // Só quem está habilitado no CNPJ do acompanhamento vê o fluxo; alterar exige "edita" nesse CNPJ (src/usuarioCnpjs.js).
    const nivel = await require('../usuarioCnpjs').acesso(req.user, f.cnpj_id);
    const json = req.get('x-requested-with') === 'fetch' || /application\/json/.test(req.get('accept') || '');
    if (!nivel) {
      const msg = 'Este edital é acompanhado por um CNPJ em que você não está habilitado. Peça ao administrador da empresa (Usuários).';
      if (json) return res.status(403).json({ ok: false, erro: msg, mensagem: msg });
      flash(req, 'erro', msg);
      return res.redirect('/favoritos');
    }
    if (nivel === 'ver' && !['GET', 'HEAD'].includes(req.method)) {
      const msg = 'Você só tem acesso de leitura a este acompanhamento (o CNPJ dele está como "só vê" para você).';
      if (json) return res.status(403).json({ ok: false, erro: msg, mensagem: msg });
      flash(req, 'erro', msg);
      return res.redirect(`/processos/${f.licitacao_id}`);
    }
    res.locals.somenteLeitura = nivel === 'ver';
    if (!f.apelido) f.apelidoSugerido = require('../apelido').sugerirLocal(f); // acompanhado antes do apelido existir
    req.lic = f;
    await P.garantirFluxo(req.user.company_id, f.licitacao_id);
    next();
  } catch (e) { next(e); }
});

const base = (req) => `/processos/${req.lic.licitacao_id}`;
const voltar = (req, res, etapa, ancora = '') => res.redirect(`${base(req)}?etapa=${etapa}${ancora}`);
const K = (req) => [req.user.company_id, req.lic.licitacao_id];
// P3: monta "($1,$2,...),($9,...)" para INSERT em lote. `linhas` = array de arrays com `cols` valores cada.
const valoresEmLote = (linhas, cols) =>
  linhas.map((_, r) => `(${Array.from({ length: cols }, (_, c) => `$${r * cols + c + 1}`).join(',')})`).join(',');
const COLS_PRECO = 8; // company_id, licitacao_id, numero, descricao, unidade, quantidade, valor_referencia, ordem

router.get('/processos/:lid', async (req, res, next) => {
  try {
    const etapa = P.etapaValida(req.query.etapa);
    const [ci, li] = K(req);
    await P.sincronizarAnalise(ci, li);
    const [etapas, usuarios, checklist, docs, quest, itens, cont] = await Promise.all([
      db.query(`SELECT e.*, u.name AS responsavel FROM processo_etapas e LEFT JOIN users u ON u.id = e.responsavel_id
                 WHERE e.company_id=$1 AND e.licitacao_id=$2 ORDER BY e.etapa`, [ci, li]),
      db.query('SELECT id, name FROM users WHERE company_id=$1 AND active ORDER BY name', [ci]),
      db.query('SELECT * FROM processo_checklist WHERE company_id=$1 AND licitacao_id=$2 AND etapa=$3 ORDER BY ordem, id', [ci, li, etapa]),
      db.query(`SELECT d.id, d.etapa, d.checklist_id, d.registro_id, d.nome_arquivo, d.tamanho, d.descricao, d.validade, d.created_at, u.name AS autor
                  FROM documentos d LEFT JOIN users u ON u.id = d.enviado_por
                 WHERE d.company_id=$1 AND d.licitacao_id=$2 AND d.etapa=$3 ORDER BY d.created_at DESC`, [ci, li, etapa]),
      etapa === 4 ? db.query('SELECT * FROM questionamentos WHERE company_id=$1 AND licitacao_id=$2 ORDER BY coalesce(prazo, enviado_em, created_at::date), id', [ci, li]) : { rows: [] },
      etapa === 5 ? db.query('SELECT * FROM precos_itens WHERE company_id=$1 AND licitacao_id=$2 ORDER BY ordem, id', [ci, li]) : { rows: [] },
      etapa === 6 ? db.query('SELECT * FROM contestacoes WHERE company_id=$1 AND licitacao_id=$2 ORDER BY coalesce(prazo, created_at::date), id', [ci, li]) : { rows: [] },
    ]);
    const atual = etapas.rows.find((e) => e.etapa === etapa);
    const equipe = await dadosEquipe(req);
    const parecer = await parecerIA.obter(ci, li);
    const AL = require('../arquivos-licitacao');
    const [arquivos, arqSit] = [await AL.listar(li, ci), await AL.situacao(li)];
    // Totais da precificação por cenário.
    const tot = { referencia: 0, custo: 0, bom: 0, minimo: 0 };
    for (const i of itens.rows) {
      const q = Number(i.quantidade) || 0;
      tot.referencia += q * (Number(i.valor_referencia) || 0);
      tot.custo += q * (Number(i.custo) || 0);
      tot.bom += q * (Number(i.preco_bom) || 0);
      tot.minimo += q * (Number(i.preco_minimo) || 0);
    }
    const chkResumo = { total: checklist.rows.filter((c) => c.situacao !== 'nao_aplica').length, ok: checklist.rows.filter((c) => c.situacao === 'atendido').length };
    const atestados = etapa === 3 ? await require('../atestados').paraEdital(ci, req.lic) : null;
    res.render('processo', {
      atestados,
      ...equipe, lic: req.lic, etapa, etapas: etapas.rows, atual, usuarios: usuarios.rows, checklist: checklist.rows, chkResumo,
      docs: docs.rows, quest: quest.rows, itens: itens.rows, tot, cont: cont.rows, prog: P.progresso(etapas.rows), P, MAX_MB,
      parecer, parecerIA, arquivos, arqSit, formatarCnpj: require('../perfil').formatarCnpj,
      podeImportar: !!(req.lic.raw && req.lic.raw.orgaoEntidade && req.lic.raw.anoCompra && req.lic.raw.sequencialCompra),
    });
  } catch (e) { next(e); }
});

// ---------- Parecer de IA do edital ----------
router.post('/processos/:lid/parecer', async (req, res, next) => {
  try {
    const r = await parecerIA.iniciar(req.user.company_id, req.lic.licitacao_id, req.user.id);
    if (!r.ok) flash(req, 'erro', r.erro);
    else flash(req, 'ok', 'A IA está lendo o edital. O parecer fica pronto em 1 a 3 minutos; atualize a página.');
    res.redirect(`${base(req)}#parecer`);
  } catch (e) { next(e); }
});

router.get('/processos/:lid/parecer.pdf', async (req, res, next) => {
  try { await require('../parecer-pdf').enviar(req, res, req.lic.licitacao_id); } catch (e) { next(e); }
});

// ---------- Atestados da empresa x exigências técnicas (IA) ----------
router.post('/processos/:lid/atestados', async (req, res, next) => {
  try {
    const r = await require('../atestados').verificar(req.user, req.lic.licitacao_id);
    flash(req, r.ok ? 'ok' : 'erro', r.ok ? 'A IA está conferindo os atestados com o edital. Fica pronto em cerca de 1 minuto; atualize a página.' : r.erro);
    voltar(req, res, 3, '#atestados');
  } catch (e) { next(e); }
});

// ---------- Situação da etapa ----------
router.post('/processos/:lid/etapa/:n', async (req, res, next) => {
  try {
    const n = P.etapaValida(req.params.n);
    const status = P.STATUS_ETAPA[req.body.status] ? req.body.status : 'pendente';
    const resp = id(req.body.responsavel_id) || null;
    if (resp) {
      const { rows } = await db.query('SELECT 1 FROM users WHERE id=$1 AND company_id=$2', [resp, req.user.company_id]);
      if (!rows.length) return res.status(400).end();
    }
    const dados = n === 1 ? {
      decisao: ['participar', 'nao_participar', 'avaliando'].includes(req.body.decisao) ? req.body.decisao : 'avaliando',
      resumo: txt(req.body.resumo), pontos_atencao: txt(req.body.pontos_atencao), riscos: txt(req.body.riscos),
      data_sessao: dataOuNull(req.body.data_sessao),
    } : {};
    await db.query(
      `UPDATE processo_etapas SET status=$4, responsavel_id=$5, prazo=$6, notas=$7, dados = dados || $8::jsonb, updated_at=now()
        WHERE company_id=$1 AND licitacao_id=$2 AND etapa=$3`,
      [...K(req), n, status, resp, dataOuNull(req.body.prazo), txt(req.body.notas), JSON.stringify(dados)]);
    flash(req, 'ok', 'Etapa atualizada.');
    voltar(req, res, n);
  } catch (e) { next(e); }
});

// ---------- Checklist ----------
router.post('/processos/:lid/checklist/:n', async (req, res, next) => {
  try {
    const n = P.etapaValida(req.params.n);
    const d = txt(req.body.descricao, 500);
    if (d) await db.query('INSERT INTO processo_checklist (company_id, licitacao_id, etapa, descricao, ordem) VALUES ($1,$2,$3,$4,1000)', [...K(req), n, d]);
    voltar(req, res, n, '#checklist');
  } catch (e) { next(e); }
});

router.post('/processos/:lid/checklist-item/:iid', async (req, res, next) => {
  try {
    const situacao = P.SITUACAO_ITEM[req.body.situacao] ? req.body.situacao : 'pendente';
    const { rows: [it] } = await db.query(
      `UPDATE processo_checklist SET situacao=$4, observacao=$5, descricao=coalesce($6, descricao)
        WHERE company_id=$1 AND licitacao_id=$2 AND id=$3 RETURNING etapa`,
      [...K(req), id(req.params.iid), situacao, txt(req.body.observacao, 2000), txt(req.body.descricao, 500)]);
    voltar(req, res, it ? it.etapa : 1, '#checklist');
  } catch (e) { next(e); }
});

router.post('/processos/:lid/checklist-item/:iid/excluir', async (req, res, next) => {
  try {
    const { rows: [it] } = await db.query('DELETE FROM processo_checklist WHERE company_id=$1 AND licitacao_id=$2 AND id=$3 RETURNING etapa',
      [...K(req), id(req.params.iid)]);
    voltar(req, res, it ? it.etapa : 1, '#checklist');
  } catch (e) { next(e); }
});

// ---------- Repositório de documentos ----------
router.post('/processos/:lid/documentos/:n', (req, res, next) => {
  upload.array('arquivos', 10)(req, res, async (err) => {
    const n = P.etapaValida(req.params.n);
    if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${MAX_MB} MB.` : `Falha no envio: ${err.message}`); return voltar(req, res, n, '#documentos'); }
    try {
      const files = req.files || [];
      if (!files.length) { flash(req, 'erro', 'Selecione um arquivo.'); return voltar(req, res, n, '#documentos'); }
      let chk = id(req.body.checklist_id) || null;
      if (chk) {
        const { rows } = await db.query('SELECT 1 FROM processo_checklist WHERE id=$1 AND company_id=$2 AND licitacao_id=$3', [chk, ...K(req)]);
        if (!rows.length) chk = null;
      }
      for (const f of files) {
        await db.query(
          `INSERT INTO documentos (company_id, licitacao_id, etapa, checklist_id, registro_id, nome_arquivo, mime, tamanho, conteudo, descricao, validade, enviado_por)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [...K(req), n, chk, id(req.body.registro_id) || null, Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 250),
            f.mimetype, f.size, f.buffer, txt(req.body.descricao, 500), dataOuNull(req.body.validade), req.user.id]);
      }
      flash(req, 'ok', `${files.length} documento(s) enviado(s).`);
      voltar(req, res, n, '#documentos');
    } catch (e) { next(e); }
  });
});

router.get('/processos/:lid/documento/:did', async (req, res, next) => {
  try {
    const { rows: [d] } = await db.query('SELECT nome_arquivo, mime, conteudo FROM documentos WHERE company_id=$1 AND licitacao_id=$2 AND id=$3',
      [...K(req), id(req.params.did)]);
    if (!d) return res.status(404).render('erro', { titulo: 'Documento não encontrado', mensagem: 'O documento não existe ou foi removido.' });
    res.setHeader('Content-Type', d.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(d.nome_arquivo)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(d.conteudo);
  } catch (e) { next(e); }
});

router.post('/processos/:lid/documento/:did/excluir', async (req, res, next) => {
  try {
    const { rows: [d] } = await db.query('DELETE FROM documentos WHERE company_id=$1 AND licitacao_id=$2 AND id=$3 RETURNING etapa', [...K(req), id(req.params.did)]);
    flash(req, 'ok', 'Documento excluído.');
    voltar(req, res, d ? d.etapa : 1, '#documentos');
  } catch (e) { next(e); }
});

// ---------- 4. Questionamentos ----------
router.post('/processos/:lid/questionamentos', async (req, res, next) => {
  try {
    const pergunta = txt(req.body.pergunta);
    if (!pergunta) { flash(req, 'erro', 'Escreva o questionamento.'); return voltar(req, res, 4); }
    await db.query(
      `INSERT INTO questionamentos (company_id, licitacao_id, origem, autor, pergunta, enviado_em, prazo, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [...K(req), req.body.origem === 'terceiro' ? 'terceiro' : 'proprio', txt(req.body.autor, 200), pergunta,
        dataOuNull(req.body.enviado_em), dataOuNull(req.body.prazo), P.STATUS_QUEST[req.body.status] ? req.body.status : 'rascunho', req.user.id]);
    flash(req, 'ok', 'Questionamento registrado.');
    voltar(req, res, 4, '#questionamentos');
  } catch (e) { next(e); }
});

router.post('/processos/:lid/questionamentos/:qid', async (req, res, next) => {
  try {
    await db.query(
      `UPDATE questionamentos SET pergunta=coalesce($4, pergunta), autor=$5, enviado_em=$6, prazo=$7, resposta=$8, status=$9, impacto=$10
        WHERE company_id=$1 AND licitacao_id=$2 AND id=$3`,
      [...K(req), id(req.params.qid), txt(req.body.pergunta), txt(req.body.autor, 200), dataOuNull(req.body.enviado_em), dataOuNull(req.body.prazo),
        txt(req.body.resposta), P.STATUS_QUEST[req.body.status] ? req.body.status : 'rascunho', txt(req.body.impacto, 2000)]);
    flash(req, 'ok', 'Questionamento atualizado.');
    voltar(req, res, 4, `#q${id(req.params.qid)}`);
  } catch (e) { next(e); }
});

router.post('/processos/:lid/questionamentos/:qid/excluir', async (req, res, next) => {
  try {
    await db.query('DELETE FROM questionamentos WHERE company_id=$1 AND licitacao_id=$2 AND id=$3', [...K(req), id(req.params.qid)]);
    voltar(req, res, 4, '#questionamentos');
  } catch (e) { next(e); }
});

// ---------- 5. Precificação ----------
router.post('/processos/:lid/itens', async (req, res, next) => {
  try {
    // Aceita um item ou várias linhas coladas (descrição; unidade; quantidade; valor de referência).
    const linhas = String(req.body.lote || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const novos = linhas.length
      ? linhas.map((l) => { const c = l.split(/\t|;/); return { descricao: c[0], unidade: c[1], quantidade: num(c[2]) || 1, valor_referencia: num(c[3]) }; })
      : [{ descricao: req.body.descricao, unidade: req.body.unidade, quantidade: num(req.body.quantidade) || 1, valor_referencia: num(req.body.valor_referencia) }];
    const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM precos_itens WHERE company_id=$1 AND licitacao_id=$2', K(req));
    let i = n;
    const paraInserir = [];
    for (const it of novos) {
      if (!txt(it.descricao)) continue;
      i++;
      paraInserir.push([...K(req), String(i), txt(it.descricao, 2000), txt(it.unidade, 50), it.quantidade, it.valor_referencia, i]);
    }
    if (paraInserir.length) {
      await db.query(
        `INSERT INTO precos_itens (company_id, licitacao_id, numero, descricao, unidade, quantidade, valor_referencia, ordem)
         VALUES ${valoresEmLote(paraInserir, COLS_PRECO)}`, paraInserir.flat());
    }
    voltar(req, res, 5, '#itens');
  } catch (e) { next(e); }
});

router.post('/processos/:lid/itens/importar-pncp', async (req, res, next) => {
  try {
    const r = req.lic.raw || {};
    const cnpj = r.orgaoEntidade && r.orgaoEntidade.cnpj;
    if (!cnpj || !r.anoCompra || !r.sequencialCompra) { flash(req, 'erro', 'Esta licitação não tem identificação do PNCP para importar itens.'); return voltar(req, res, 5); }
    const itens = [];
    for (let pagina = 1; pagina <= 20; pagina++) {
      const data = await getJson(`https://pncp.gov.br/api/pncp/v1/orgaos/${cnpj}/compras/${r.anoCompra}/${r.sequencialCompra}/itens?pagina=${pagina}&tamanhoPagina=100`);
      const lote = Array.isArray(data) ? data : (data && data.data) || [];
      itens.push(...lote);
      if (lote.length < 100) break;
    }
    if (!itens.length) { flash(req, 'aviso', 'O PNCP não retornou itens para esta licitação.'); return voltar(req, res, 5); }
    await db.tx(async (c) => {
      // P3: uma consulta dos números já existentes + um INSERT em lote, em vez de SELECT+INSERT por item.
      const { rows: existentes } = await c.query('SELECT numero FROM precos_itens WHERE company_id=$1 AND licitacao_id=$2', K(req));
      const jaTem = new Set(existentes.map((r) => r.numero));
      const linhas = [];
      for (const it of itens) {
        const numero = String(it.numeroItem ?? '');
        if (jaTem.has(numero)) continue;
        jaTem.add(numero); // não duplicar se o PNCP repetir o mesmo número no próprio lote
        linhas.push([...K(req), numero, String(it.descricao || it.materialOuServicoNome || 'Item').slice(0, 2000), it.unidadeMedida || null,
          Number(it.quantidade) || 1, it.valorUnitarioEstimado ?? null, Number(it.numeroItem) || 0]);
      }
      if (linhas.length) {
        await c.query(
          `INSERT INTO precos_itens (company_id, licitacao_id, numero, descricao, unidade, quantidade, valor_referencia, ordem)
           VALUES ${valoresEmLote(linhas, COLS_PRECO)}`, linhas.flat());
      }
    });
    flash(req, 'ok', `${itens.length} item(ns) importado(s) do PNCP.`);
    voltar(req, res, 5, '#itens');
  } catch (e) {
    flash(req, 'erro', `Não foi possível importar do PNCP agora (${e.message}). Tente mais tarde ou inclua os itens manualmente.`);
    voltar(req, res, 5);
  }
});

// Salva todos os preços da tabela de uma vez.
router.post('/processos/:lid/itens/salvar', async (req, res, next) => {
  try {
    const campos = ['descricao', 'unidade', 'quantidade', 'valor_referencia', 'custo', 'preco_bom', 'preco_minimo', 'observacao'];
    // Campos vêm como preco_bom[i12]=... (prefixo "i" evita que números virem posições de array).
    const chaves = Object.keys(req.body.descricao || {}).filter((k) => /^i\d+$/.test(k));
    await db.tx(async (c) => {
      for (const chave of chaves) {
        const iid = id(chave.slice(1));
        const v = Object.fromEntries(campos.map((k) => [k, (req.body[k] || {})[chave]]));
        await c.query(
          `UPDATE precos_itens SET descricao=coalesce($4, descricao), unidade=$5, quantidade=coalesce($6, quantidade), valor_referencia=$7,
                  custo=$8, preco_bom=$9, preco_minimo=$10, observacao=$11
            WHERE company_id=$1 AND licitacao_id=$2 AND id=$3`,
          [...K(req), iid, txt(v.descricao, 2000), txt(v.unidade, 50), num(v.quantidade), num(v.valor_referencia), num(v.custo),
            num(v.preco_bom), num(v.preco_minimo), txt(v.observacao, 1000)]);
      }
    });
    flash(req, 'ok', 'Preços salvos.');
    voltar(req, res, 5, '#itens');
  } catch (e) { next(e); }
});

router.post('/processos/:lid/itens/:iid/excluir', async (req, res, next) => {
  try {
    await db.query('DELETE FROM precos_itens WHERE company_id=$1 AND licitacao_id=$2 AND id=$3', [...K(req), id(req.params.iid)]);
    voltar(req, res, 5, '#itens');
  } catch (e) { next(e); }
});

// Exporta a planilha de preços (CSV, abre no Excel).
router.get('/processos/:lid/itens.csv', async (req, res, next) => {
  try {
    const { rows } = await db.query('SELECT * FROM precos_itens WHERE company_id=$1 AND licitacao_id=$2 ORDER BY ordem, id', K(req));
    const br = (v) => (v === null || v === undefined ? '' : String(Number(v).toFixed(2)).replace('.', ','));
    // Texto que começa com = + - @ vira fórmula no Excel: o apóstrofo na frente faz ficar só texto.
    const esc = (s) => `"${String(s ?? '').replace(/^(?=[=+\-@\t\r])/, "'").replace(/"/g, '""')}"`;
    const linhas = [['Item', 'Descrição', 'Unidade', 'Quantidade', 'Valor referência', 'Custo', 'Cenário bom', 'Cenário mínimo / sem arrependimento', 'Observação'].join(';')];
    for (const r of rows) {
      linhas.push([esc(r.numero), esc(r.descricao), esc(r.unidade), br(r.quantidade), br(r.valor_referencia), br(r.custo),
        br(r.preco_bom), br(r.preco_minimo), esc(r.observacao)].join(';'));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="precificacao-${req.lic.licitacao_id}.csv"`);
    res.send(`﻿${linhas.join('\r\n')}`);
  } catch (e) { next(e); }
});

// ---------- 6. Contestações e defesas jurídicas ----------
router.post('/processos/:lid/contestacoes', async (req, res, next) => {
  try {
    const tipo = P.TIPOS_CONT.includes(req.body.tipo) ? req.body.tipo : 'Outro';
    await db.query(
      `INSERT INTO contestacoes (company_id, licitacao_id, tipo, polo, parte, resumo, prazo, protocolado_em, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [...K(req), tipo, req.body.polo === 'terceiro' ? 'terceiro' : 'proprio', txt(req.body.parte, 200), txt(req.body.resumo),
        dataOuNull(req.body.prazo), dataOuNull(req.body.protocolado_em), P.STATUS_CONT[req.body.status] ? req.body.status : 'em_elaboracao', req.user.id]);
    flash(req, 'ok', 'Registro incluído.');
    voltar(req, res, 6, '#contestacoes');
  } catch (e) { next(e); }
});

router.post('/processos/:lid/contestacoes/:cid', async (req, res, next) => {
  try {
    await db.query(
      `UPDATE contestacoes SET parte=$4, resumo=$5, prazo=$6, protocolado_em=$7, status=$8, decisao=$9
        WHERE company_id=$1 AND licitacao_id=$2 AND id=$3`,
      [...K(req), id(req.params.cid), txt(req.body.parte, 200), txt(req.body.resumo), dataOuNull(req.body.prazo), dataOuNull(req.body.protocolado_em),
        P.STATUS_CONT[req.body.status] ? req.body.status : 'em_elaboracao', txt(req.body.decisao)]);
    flash(req, 'ok', 'Registro atualizado.');
    voltar(req, res, 6, `#c${id(req.params.cid)}`);
  } catch (e) { next(e); }
});

router.post('/processos/:lid/contestacoes/:cid/excluir', async (req, res, next) => {
  try {
    await db.query('DELETE FROM contestacoes WHERE company_id=$1 AND licitacao_id=$2 AND id=$3', [...K(req), id(req.params.cid)]);
    voltar(req, res, 6, '#contestacoes');
  } catch (e) { next(e); }
});

// ---------- Gerente do bid e Análise Inicial ----------
const RECOMENDACOES = { participar: 'Participar', nao_participar: 'Não participar', precisa_mais_info: 'Precisa de mais informações' };

async function dadosEquipe(req) {
  const [ci, li] = K(req);
  const [{ rows: [ger] }, { rows: membros }, { rows: [analise] }] = await Promise.all([
    db.query('SELECT id, name FROM users WHERE id = $1', [req.lic.gerente_id || 0]),
    db.query(`SELECT id, name, equipe_analise, equipe_juridica, gerente_bid FROM users
               WHERE company_id = $1 AND active ORDER BY name`, [ci]),
    db.query(`SELECT a.*, u.name AS solicitante FROM analises a LEFT JOIN users u ON u.id = a.solicitante_id
               WHERE a.company_id = $1 AND a.licitacao_id = $2 ORDER BY a.criado_em DESC LIMIT 1`, [ci, li]),
  ]);
  let pareceres = [];
  if (analise) {
    ({ rows: pareceres } = await db.query(
      `SELECT p.*, u.name FROM analise_pareceres p JOIN users u ON u.id = p.user_id WHERE p.analise_id = $1 ORDER BY u.name`, [analise.id]));
  }
  const destinatarios = await destinatariosPossiveis(req);
  const meu = pareceres.find((p) => p.user_id === req.user.id) || null;
  const podeDelegar = req.user.role === 'admin' || (req.lic.gerente_id ? req.lic.gerente_id === req.user.id : !!req.user.gerente_bid);
  return { gerente: ger || null, membros, destinatarios, analise: analise || null, pareceres, meuParecer: meu, podeDelegar, RECOMENDACOES,
    PRAZO_HORAS: require('../notificacoes').PRAZO_HORAS };
}

// O gerente do bid (ou o administrador) passa a gerência a outro usuário ativo da empresa.
router.post('/processos/:lid/gerente', async (req, res, next) => {
  try {
    const { podeDelegar } = await dadosEquipe(req);
    if (!podeDelegar) { flash(req, 'erro', 'Só o gerente do bid (ou o administrador da empresa) pode delegar a gerência.'); return res.redirect(base(req)); }
    const novo = id(req.body.gerente_id);
    const { rows: [u] } = await db.query('SELECT id, name FROM users WHERE id = $1 AND company_id = $2 AND active', [novo, req.user.company_id]);
    if (!u) { flash(req, 'erro', 'Escolha um usuário ativo da empresa.'); return res.redirect(base(req)); }
    await db.query('UPDATE favoritos SET gerente_id = $3, updated_at = now() WHERE company_id = $1 AND licitacao_id = $2', [...K(req), u.id]);
    flash(req, 'ok', u.id === req.user.id ? 'Você agora é o gerente deste bid.' : `Gerência do bid delegada a ${u.name}.`);
    res.redirect(`${base(req)}#equipe`);
  } catch (e) { next(e); }
});

// Tela da Análise Inicial (link dos e-mails): resumo do edital, pareceres e formulário do usuário.
router.get('/processos/:lid/analise', async (req, res, next) => {
  try {
    res.render('analise', { lic: req.lic, ...(await dadosEquipe(req)) });
  } catch (e) { next(e); }
});

// Quem pode receber o pedido da Análise Inicial: usuários ativos habilitados no CNPJ do acompanhamento
// (sem CNPJ vinculado, todos os usuários ativos da empresa), menos quem pede. Vêm marcados os da equipe de Análise.
async function destinatariosPossiveis(req, q = db) {
  const ci = req.user.company_id;
  const { rows } = req.lic.cnpj_id
    ? await q.query(
      `SELECT u.id, u.name, u.email, u.equipe_analise FROM users u
         JOIN usuario_cnpjs uc ON uc.user_id = u.id AND uc.cnpj_id = $2
        WHERE u.company_id = $1 AND u.active AND u.id <> $3 ORDER BY u.name`, [ci, req.lic.cnpj_id, req.user.id])
    : await q.query(
      'SELECT id, name, email, equipe_analise FROM users WHERE company_id = $1 AND active AND id <> $2 ORDER BY name', [ci, req.user.id]);
  return rows;
}

const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

// Pessoas novas digitadas no "Vai para" (nome + e-mail), em pares na ordem do formulário.
function pessoasNovas(body) {
  const nomes = [].concat(body.novo_nome ?? []);
  const emails = [].concat(body.novo_email ?? []);
  const lista = [];
  for (let i = 0; i < Math.max(nomes.length, emails.length); i++) {
    const nome = String(nomes[i] ?? '').trim().slice(0, 200);
    const email = String(emails[i] ?? '').trim().toLowerCase().slice(0, 254);
    if (!nome && !email) continue;
    lista.push({ nome, email });
  }
  return lista;
}

// Cadastra (ou reaproveita) a pessoa do "Vai para": fica na equipe de Análise Inicial e habilitada no CNPJ
// do acompanhamento (sem CNPJ vinculado, em todos os CNPJs da empresa, como qualquer usuário novo).
async function garantirAnalista(c, req, { nome, email }) {
  const ci = req.user.company_id;
  const { rows: [existente] } = await c.query('SELECT id, name, email, company_id, active FROM users WHERE lower(email) = $1', [email]);
  let u;
  let senha = null;
  if (existente) {
    if (existente.company_id !== ci) return { erro: `O e-mail ${email} já está cadastrado no LicitaOK por outra empresa.` };
    if (!existente.active) return { erro: `${existente.name} (${email}) está desativado. O administrador reativa em Usuários.` };
    await c.query('UPDATE users SET equipe_analise = true WHERE id = $1', [existente.id]);
    u = existente;
  } else {
    senha = crypto.randomBytes(6).toString('base64url');
    ({ rows: [u] } = await c.query(
      `INSERT INTO users (company_id, name, email, password_hash, role, must_change_password, equipe_analise, email_confirmado, senha_temporaria_ate)
       VALUES ($1, $2, $3, $4, 'member', true, true, false, now() + interval '48 hours') RETURNING id, name, email`,
      [ci, nome, email, await bcrypt.hash(senha, 10)]));
  }
  if (req.lic.cnpj_id) {
    await c.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [u.id, req.lic.cnpj_id]);
  } else if (!existente) {
    await c.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id) SELECT $1, id FROM empresa_cnpjs WHERE company_id = $2', [u.id, ci]);
  }
  return { user: { id: u.id, name: u.name, email: u.email }, senha };
}

// Pede a avaliação para as pessoas marcadas no "Vai para" e para as pessoas novas digitadas ali.
router.post('/processos/:lid/analise', async (req, res, next) => {
  try {
    const [ci, li] = K(req);
    const voltarEquipe = () => res.redirect(`${base(req)}?etapa=0#analise-inicial`);
    const possiveis = await destinatariosPossiveis(req);
    const marcados = new Set([].concat(req.body.destinatarios ?? []).map(id));
    const escolhidos = possiveis.filter((u) => marcados.has(u.id));
    const novos = pessoasNovas(req.body).filter((p) => p.email !== String(req.user.email || '').toLowerCase());
    for (const p of novos) {
      if (!p.nome || !emailOk(p.email)) { flash(req, 'erro', `Informe nome e e-mail válidos para a pessoa nova (${p.nome || p.email}).`); return voltarEquipe(); }
    }
    if (!escolhidos.length && !novos.length) {
      flash(req, 'erro', 'Marque ao menos uma pessoa em "Vai para" ou inclua o nome e o e-mail de alguém.');
      return voltarEquipe();
    }
    const observacao = txt(req.body.observacao, 2000);
    let falha = null;
    const cadastrados = [];
    const resultado = await db.tx(async (c) => {
      const equipe = [...escolhidos];
      for (const p of novos) {
        const r = await garantirAnalista(c, req, p);
        if (r.erro) { falha = r.erro; throw Object.assign(new Error(r.erro), { tratado: true }); }
        if (r.senha) cadastrados.push({ ...r.user, senha: r.senha });
        if (!equipe.some((u) => u.id === r.user.id)) equipe.push(r.user);
      }
      await c.query('UPDATE analises SET encerrada_em = now() WHERE company_id = $1 AND licitacao_id = $2 AND encerrada_em IS NULL', [ci, li]);
      const { rows: [a] } = await c.query(
        'INSERT INTO analises (company_id, licitacao_id, solicitante_id, observacao) VALUES ($1, $2, $3, $4) RETURNING *', [ci, li, req.user.id, observacao]);
      for (const u of equipe) await c.query('INSERT INTO analise_pareceres (analise_id, user_id) VALUES ($1, $2)', [a.id, u.id]);
      return { analise: a, equipe };
    }).catch((e) => { if (e.tratado) return null; throw e; });
    if (!resultado) { flash(req, 'erro', falha); return voltarEquipe(); }
    const { analise, equipe } = resultado;
    await P.sincronizarAnalise(ci, li, { novoPedido: true });

    const N = require('../notificacoes');
    // Quem acabou de ser cadastrado recebe o acesso (senha temporária) antes do pedido.
    const senhasNaoEnviadas = [];
    for (const u of cadastrados) {
      const env = await N.boasVindas({ nome: u.name, email: u.email, senha: u.senha, empresa: req.user.company_name, por: req.user.name });
      // A senha só foi para o e-mail: quem a recebeu provou que o endereço é seu (igual a /empresa/usuarios).
      if (env.ok) await db.query('UPDATE users SET email_confirmado = true WHERE id = $1', [u.id]);
      else senhasNaoEnviadas.push(`${u.name} (${u.email}): ${u.senha}`);
    }
    let enviados = 0;
    for (const u of equipe) {
      const r = await N.pedidoAnalise({ analiseId: analise.id, licitacaoId: li, para: u.email, nome: u.name, solicitante: req.user.name, observacao });
      await db.query('UPDATE analise_pareceres SET convite_enviado_em = now() WHERE analise_id = $1 AND user_id = $2', [analise.id, u.id]);
      if (r.ok) enviados++;
    }
    const nomes = equipe.map((u) => u.name).join(', ');
    const novosTxt = cadastrados.length ? ` ${cadastrados.map((u) => u.name).join(', ')} ${cadastrados.length > 1 ? 'foram cadastrados' : 'foi cadastrado(a)'} no LicitaOK na equipe de Análise Inicial${req.lic.cnpj_id ? ' e habilitado(s) no CNPJ deste acompanhamento' : ''}.` : '';
    const senhasTxt = senhasNaoEnviadas.length ? ` O e-mail de acesso não saiu; passe a senha temporária: ${senhasNaoEnviadas.join('; ')}.` : '';
    flash(req, enviados === equipe.length && !senhasTxt ? 'ok' : 'aviso', (enviados === equipe.length
      ? `Avaliação pedida. E-mail enviado para ${nomes}. Prazo: ${N.PRAZO_HORAS}h; depois disso, quem não respondeu recebe um e-mail de urgência.`
      : `Avaliação pedida para ${nomes}, mas ${equipe.length - enviados} e-mail(s) não saíram (envio de e-mail não configurado ou com falha). Eles veem o pedido em Acompanhamento → este edital → Análise Inicial.`) + novosTxt + senhasTxt);
    res.redirect(`${base(req)}/analise`);
  } catch (e) {
    if (e.code === '23505') { flash(req, 'erro', 'Este e-mail já está cadastrado no LicitaOK.'); return res.redirect(`${base(req)}?etapa=0#analise-inicial`); }
    next(e);
  }
});

router.post('/processos/:lid/analise/:aid/parecer', async (req, res, next) => {
  try {
    const aid = id(req.params.aid);
    const rec = RECOMENDACOES[req.body.recomendacao] ? req.body.recomendacao : null;
    const parecer = txt(req.body.parecer, 10000);
    if (!rec) { flash(req, 'erro', 'Escolha a sua recomendação.'); return res.redirect(`${base(req)}/analise#parecer`); }
    const { rowCount } = await db.query(
      `UPDATE analise_pareceres p SET recomendacao = $3, parecer = $4, respondido_em = now()
         FROM analises a WHERE p.analise_id = a.id AND a.id = $1 AND a.company_id = $5 AND a.licitacao_id = $6 AND p.user_id = $2`,
      [aid, req.user.id, rec, parecer, ...K(req)]);
    if (!rowCount) { flash(req, 'erro', 'Você não está na lista desta avaliação.'); return res.redirect(`${base(req)}/analise`); }
    // Todos responderam: a avaliação é encerrada.
    await db.query(`UPDATE analises SET encerrada_em = now() WHERE id = $1 AND encerrada_em IS NULL
                      AND NOT EXISTS (SELECT 1 FROM analise_pareceres WHERE analise_id = $1 AND respondido_em IS NULL)`, [aid]);
    await P.sincronizarAnalise(...K(req));
    flash(req, 'ok', 'Seu parecer foi registrado. Obrigado!');
    res.redirect(`${base(req)}/analise`);
  } catch (e) { next(e); }
});

module.exports = router;
module.exports._pessoasNovas = pessoasNovas;
