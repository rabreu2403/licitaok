'use strict';
// Time de Licitação: página dos agentes de IA, job description, ativo/pausado e pessoa parceira.
const express = require('express');
const T = require('../time-licitacao');
const Alana = require('../agente-alana');
const Vin = require('../agente-vinicius');
const Mac = require('../agente-machado');
const Pre = require('../agente-precificador');
const Jur = require('../agente-juridico');
const Ger = require('../agente-gerente');
const MAX_DOC_MB = 20;
const uploadDoc = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: MAX_DOC_MB * 1024 * 1024, files: 1 } });
const parecerIA = require('../parecer');
const Chat = require('../agente-chat');
const db = require('../db');
const { requireLogin, flash } = require('../middleware');

const UC = require('../usuarioCnpjs');

const router = express.Router();
router.use('/time', requireLogin);

// Edital acompanhado por um CNPJ em que o usuário não está habilitado: o Time não mostra nem comenta nada dele.
// Com "só vê" no CNPJ, o usuário vê o trabalho dos agentes mas não pede nem decide nada.
const SEM_ACESSO = 'Este edital é acompanhado por uma empresa (CNPJ) em que você não está habilitado. Peça ao administrador (Usuários).';
const SO_LEITURA = 'Você só tem acesso de leitura a este edital (o CNPJ dele está como "só vê" para você).';
router.param('lid', async (req, res, next, lid) => {
  try {
    const nivel = await UC.nivelEdital(req.user, lid);
    if (nivel === 'editar' || (nivel === 'ver' && ['GET', 'HEAD'].includes(req.method))) return next();
    const msg = nivel ? SO_LEITURA : SEM_ACESSO;
    if (!nivel) return res.status(403).render('erro', { titulo: 'Sem acesso', mensagem: msg });
    flash(req, 'erro', msg);
    res.redirect(`/licitacoes/${Number(lid) || 0}`);
  } catch (e) { next(e); }
});
// Mesmo controle para páginas por id (minuta): devolve true se pode seguir.
async function liberado(req, res, licitacaoId) {
  const nivel = await UC.nivelEdital(req.user, licitacaoId);
  if (nivel === 'editar' || (nivel === 'ver' && req.method === 'GET')) return true;
  res.status(403).render('erro', { titulo: 'Sem acesso', mensagem: nivel ? SO_LEITURA : SEM_ACESSO });
  return false;
}

const ehAdmin = (req) => req.user && req.user.role === 'admin';
function soAdmin(req, res, next) {
  if (ehAdmin(req)) return next();
  flash(req, 'erro', 'Somente o administrador da empresa altera os agentes.');
  res.redirect(req.params.codigo ? `/time/${req.params.codigo}` : '/time');
}
function agenteValido(req, res, next) {
  if (T.ehCodigo(req.params.codigo)) return next();
  res.status(404).render('erro', { titulo: 'Agente não encontrado', mensagem: 'Este agente não existe no Time de Licitação.' });
}
const voltar = (req, padrao) => {
  const v = String((req.body && req.body.voltar) || '');
  return v.startsWith('/time') ? v : padrao;
};

router.get('/time', async (req, res, next) => {
  try {
    const { agentes, usuarios } = await T.listar(req.user.company_id);
    const numeros = { alana: await Alana.numeros(req.user.company_id), vinicius: await Vin.numeros(req.user.company_id), machado: await Mac.numeros(req.user.company_id), precificador: await Pre.numeros(req.user.company_id), juridico: await Jur.numeros(req.user.company_id), gerente: await Ger.numeros(req.user.company_id) };
    res.render('time', { agentes, usuarios, numeros, podeEditar: ehAdmin(req), iaLigada: parecerIA.configurado() });
  } catch (e) { next(e); }
});

// ---------- Agente Alana: pareceres para revisão ----------
async function podeRevisar(req) {
  if (ehAdmin(req)) return true;
  const { agente } = await T.obter(req.user.company_id, 'alana');
  return !!(agente && agente.parceiro && agente.parceiro.id === req.user.id);
}
const FILTROS = { aguardando: 'Aguardando revisão', documentos: 'Precisam de documentos', aprovado: 'Aprovados', descartado: 'Descartados', andamento: 'Lendo ou com erro' };

router.get('/time/alana/pareceres', async (req, res, next) => {
  try {
    const filtro = FILTROS[req.query.f] ? req.query.f : 'aguardando';
    const [{ agente }, lista, numeros, pode] = await Promise.all([
      T.obter(req.user.company_id, 'alana'), Alana.listar(req.user.company_id, filtro), Alana.numeros(req.user.company_id), podeRevisar(req)]);
    const ocultos = await UC.editaisOcultos(req.user);
    const { rows: [cont] } = await db.query(
      `SELECT count(*) FILTER (WHERE revisao = 'aprovado')::int AS aprovado, count(*) FILTER (WHERE revisao = 'descartado')::int AS descartado,
              count(*) FILTER (WHERE status IN ('gerando', 'erro') AND cardinality(faltando) = 0)::int AS andamento,
              count(*) FILTER (WHERE cardinality(faltando) > 0)::int AS documentos
         FROM pareceres_ia WHERE company_id = $1 AND origem = 'alana'`, [req.user.company_id]);
    res.render('time-alana', { agente, lista: UC.semOcultos(lista, ocultos), filtro, FILTROS, contagem: { aguardando: numeros.aguardando, ...cont }, podeRevisar: pode, podeEditar: ehAdmin(req), VEREDITOS: parecerIA.VEREDITOS, iaLigada: parecerIA.configurado() });
  } catch (e) { next(e); }
});

router.get('/time/alana/parecer/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const parecer = await parecerIA.obter(req.user.company_id, lid);
    const { rows: [l] } = await db.query('SELECT id, objeto, orgao_nome, numero, uf, data_encerramento FROM licitacoes WHERE id = $1', [lid]);
    if (!parecer || !l) return res.status(404).render('erro', { titulo: 'Parecer não encontrado', mensagem: 'A Agente Alana ainda não analisou este edital.' });
    const { rows: [fav] } = await db.query('SELECT 1 FROM favoritos WHERE company_id = $1 AND licitacao_id = $2', [req.user.company_id, lid]);
    res.render('time-alana-parecer', { l, parecer, parecerIA, acompanhado: !!fav, podeRevisar: await podeRevisar(req), base: `/time/alana/parecer/${lid}`, revMachado: await Mac.obter(req.user.company_id, lid) });
  } catch (e) { next(e); }
});

router.get('/time/alana/parecer/:lid/parecer.pdf', async (req, res, next) => {
  try { await require('../parecer-pdf').enviar(req, res, Number(req.params.lid) || 0); } catch (e) { next(e); }
});

// "Gerar de novo" do parecer (mesmo formulário do fluxo).
router.post('/time/alana/parecer/:lid/parecer', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    if (!(await podeRevisar(req))) { flash(req, 'erro', 'Somente a pessoa parceira da Alana ou o administrador.'); return res.redirect(`/time/alana/parecer/${lid}`); }
    const r = await parecerIA.iniciar(req.user.company_id, lid, req.user.id, { origem: 'alana' });
    flash(req, r.ok ? 'ok' : 'erro', r.ok ? 'A Alana está lendo o edital de novo. Fica pronto em 1 a 3 minutos; atualize a página.' : r.erro);
    res.redirect(`/time/alana/parecer/${lid}#parecer`);
  } catch (e) { next(e); }
});

// Envio do Edital/TR que a Alana não conseguiu baixar. Com o arquivo, ela escreve o parecer na hora.
// A permissão é conferida antes de receber o arquivo.
const soRevisor = async (req, res, next) => {
  try {
    if (await podeRevisar(req)) return next();
    flash(req, 'erro', 'Somente a pessoa parceira da Alana ou o administrador.');
    res.redirect(`/time/alana/parecer/${Number(req.params.lid) || 0}`);
  } catch (e) { next(e); }
};
router.post('/time/alana/parecer/:lid/documentos', soRevisor, (req, res, next) => {
  uploadDoc.single('arquivo')(req, res, async (err) => {
    const lid = Number(req.params.lid) || 0;
    const volta = `/time/alana/parecer/${lid}`;
    if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${MAX_DOC_MB} MB.` : `Falha no envio: ${err.message}`); return res.redirect(volta); }
    try {
      const p = await parecerIA.obter(req.user.company_id, lid);
      if (!p || p.origem !== 'alana') return res.status(404).render('erro', { titulo: 'Parecer não encontrado', mensagem: 'A Agente Alana ainda não analisou este edital.' });
      if (!req.file) { flash(req, 'erro', 'Selecione o arquivo.'); return res.redirect(volta); }
      const nome = await Alana.guardarDocumento(req.user.company_id, lid, {
        tipo: req.body.tipo, arquivo: { nome: Buffer.from(req.file.originalname, 'latin1').toString('utf8'), mime: req.file.mimetype, buffer: req.file.buffer },
      }, req.user);
      const falta = (p.faltando || []).filter((f) => f !== nome);
      if (falta.length && req.body.seguir !== '1') {
        await db.query("UPDATE pareceres_ia SET faltando = $3, erro = $4 WHERE company_id = $1 AND licitacao_id = $2",
          [req.user.company_id, lid, falta, `Recebi o ${nome}. Ainda falta: ${falta.join(' e ')}.`]);
        flash(req, 'ok', `${nome} guardado. Falta ${falta.join(' e ')}: envie ou clique em "Seguir sem esse arquivo".`);
        return res.redirect(volta);
      }
      const r = await parecerIA.iniciar(req.user.company_id, lid, req.user.id, { origem: 'alana', seguirSemDocs: true });
      flash(req, r.ok ? 'ok' : 'erro', r.ok ? `${nome} guardado. A Alana está lendo o edital; o parecer fica pronto em 1 a 3 minutos.` : r.erro);
      res.redirect(volta);
    } catch (e) {
      if (e.publico) { flash(req, 'erro', e.message); return res.redirect(volta); }
      next(e);
    }
  });
});

// A pessoa decide seguir sem o arquivo que faltou (ex.: o TR está dentro do edital).
router.post('/time/alana/parecer/:lid/seguir', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    if (!(await podeRevisar(req))) { flash(req, 'erro', 'Somente a pessoa parceira da Alana ou o administrador.'); return res.redirect(`/time/alana/parecer/${lid}`); }
    const r = await parecerIA.iniciar(req.user.company_id, lid, req.user.id, { origem: 'alana', seguirSemDocs: true });
    flash(req, r.ok ? 'ok' : 'erro', r.ok ? 'A Alana está lendo o que tem; o parecer fica pronto em 1 a 3 minutos.' : r.erro);
    res.redirect(`/time/alana/parecer/${lid}`);
  } catch (e) { next(e); }
});

router.post('/time/alana/parecer/:lid/revisao', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    if (!(await podeRevisar(req))) { flash(req, 'erro', 'Somente a pessoa parceira da Alana ou o administrador.'); return res.redirect('/time/alana/pareceres'); }
    const decisao = String(req.body.decisao || '');
    const ok = await Alana.revisar(req.user.company_id, lid, decisao, req.body.nota, req.user);
    if (ok) flash(req, 'ok', { aprovado: 'Parecer aprovado.', descartado: 'Parecer descartado.', aguardando: 'Parecer voltou para revisão.' }[decisao]);
    const v = String(req.body.voltar || '');
    res.redirect(v.startsWith('/time/alana/') ? v : '/time/alana/pareceres');
  } catch (e) {
    if (/Decisão inválida/.test(e.message)) { flash(req, 'erro', e.message); return res.redirect('/time/alana/pareceres'); }
    next(e);
  }
});

router.post('/time/alana/rodar', soAdmin, async (req, res, next) => {
  try {
    if (!parecerIA.configurado()) { flash(req, 'erro', 'A IA está desligada: falta a chave ANTHROPIC_API_KEY nos Secrets.'); return res.redirect('/time/alana/pareceres'); }
    const ci = req.user.company_id;
    Alana.rodarEmpresa(ci, { maximo: 5 }).catch((e) => console.error('[alana] analisar agora:', e.message));
    flash(req, 'ok', 'A Alana começou a analisar os próximos editais (até 5 agora). Cada parecer leva de 1 a 3 minutos.');
    res.redirect('/time/alana/pareceres?f=andamento');
  } catch (e) { next(e); }
});

// ---------- Agente Vinicius: cofre de documentos e pedidos ----------
router.get('/time/vinicius/documentos', async (req, res, next) => {
  try {
    const ci = req.user.company_id;
    const [cof, { agente, usuarios }, todosPedidos, ocultos] = await Promise.all([Vin.cofre(ci), T.obter(ci, 'vinicius'), Vin.pedidosRecentes(ci), UC.editaisOcultos(req.user)]);
    const pedidos = UC.semOcultos(todosPedidos, ocultos);
    // Permissão por CNPJ: o não-administrador só vê o cofre dos CNPJs em que está habilitado.
    let { cnpjs } = cof;
    if (!ehAdmin(req)) {
      const hab = new Set((await UC.habilitados(ci, req.user.id)).map((c) => Number(c.id)));
      cnpjs = cnpjs.filter((c) => hab.has(Number(c.id)));
    }
    const editais = [];
    for (const l of UC.semOcultos(await Vin.editaisAcompanhados(ci), ocultos)) {
      const ch = await Vin.checklistEdital(ci, l.licitacao_id, cof);
      if (ch) editais.push(ch);
    }
    res.render('time-vinicius', { cnpjs, agente, usuarios, editais, pedidos, TIPOS: Vin.TIPOS, MOTIVOS: Vin.MOTIVOS, podeEditar: ehAdmin(req), MAX_DOC_MB, formatarCnpj: require('../perfil').formatarCnpj });
  } catch (e) { next(e); }
});

router.post('/time/vinicius/documentos', (req, res, next) => {
  uploadDoc.single('arquivo')(req, res, async (err) => {
    const volta = `/time/vinicius/documentos#cnpj-${Number(req.body && req.body.cnpj_id) || ''}`;
    if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${MAX_DOC_MB} MB.` : `Falha no envio: ${err.message}`); return res.redirect(volta); }
    try {
      if (!req.file) { flash(req, 'erro', 'Selecione o arquivo do documento.'); return res.redirect(volta); }
      if ((await UC.acesso(req.user, Number(req.body.cnpj_id) || -1)) !== 'editar') { flash(req, 'erro', 'Você não tem permissão para enviar documentos deste CNPJ.'); return res.redirect(volta); }
      const docNovo = await Vin.guardar(req.user.company_id, {
        cnpjId: req.body.cnpj_id, tipo: req.body.tipo, titulo: req.body.titulo, validade: req.body.validade,
        arquivo: { nome: Buffer.from(req.file.originalname, 'latin1').toString('utf8'), mime: req.file.mimetype, buffer: req.file.buffer },
      }, req.user);
      if (req.body.tipo === 'atestados') await require('../atestado-leitura').iniciar(docNovo);
      flash(req, 'ok', `${Vin.POR_TIPO.get(req.body.tipo).nome}: documento guardado.`);
      res.redirect(volta);
    } catch (e) {
      if (e.publico) { flash(req, 'erro', e.message); return res.redirect(volta); }
      next(e);
    }
  });
});

router.get('/time/vinicius/documento/:id', async (req, res, next) => {
  try {
    const docId = Number(req.params.id) || 0;
    // Permissão por CNPJ: não entrega documento de um CNPJ em que o usuário não está habilitado.
    if (!ehAdmin(req)) {
      const { rows: [dc] } = await db.query('SELECT cnpj_id FROM documentos_empresa WHERE id = $1 AND company_id = $2', [docId, req.user.company_id]);
      if (!dc || (dc.cnpj_id && (await UC.acesso(req.user, dc.cnpj_id)) === null)) return res.status(404).render('erro', { titulo: 'Documento não encontrado', mensagem: 'O documento não existe.' });
    }
    const d = await Vin.conteudo(req.user.company_id, docId);
    if (!d) return res.status(404).render('erro', { titulo: 'Documento não encontrado', mensagem: 'O documento não existe.' });
    res.setHeader('Content-Type', d.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(d.nome_arquivo)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(d.conteudo);
  } catch (e) { next(e); }
});

router.post('/time/vinicius/documento/:id/arquivar', async (req, res, next) => {
  try {
    const { rows: [dc] } = await db.query('SELECT cnpj_id FROM documentos_empresa WHERE id = $1 AND company_id = $2', [Number(req.params.id) || 0, req.user.company_id]);
    if (dc && (await UC.acesso(req.user, dc.cnpj_id)) !== 'editar') { flash(req, 'erro', 'Você não tem permissão para arquivar documentos deste CNPJ.'); return res.redirect('/time/vinicius/documentos'); }
    if (dc && await Vin.arquivar(req.user.company_id, Number(req.params.id) || 0)) flash(req, 'ok', 'Documento arquivado (continua guardado, só sai da lista).');
    res.redirect('/time/vinicius/documentos');
  } catch (e) { next(e); }
});

router.post('/time/vinicius/responsavel', async (req, res, next) => {
  try {
    const { agente } = await T.obter(req.user.company_id, 'vinicius');
    if (!ehAdmin(req) && !(agente.parceiro && agente.parceiro.id === req.user.id)) { flash(req, 'erro', 'Somente o administrador ou a pessoa parceira do Vinicius.'); return res.redirect('/time/vinicius/documentos#responsaveis'); }
    await Vin.definirResponsavel(req.user.company_id, req.body.tipo, req.body.user_id);
    flash(req, 'ok', 'Responsável atualizado.');
    res.redirect('/time/vinicius/documentos#responsaveis');
  } catch (e) {
    if (e.publico || /inválido/.test(e.message)) { flash(req, 'erro', e.message); return res.redirect('/time/vinicius/documentos#responsaveis'); }
    next(e);
  }
});

// Pedir agora os documentos que faltam num edital (qualquer usuário da empresa).
router.post('/time/vinicius/pedir/:lid', async (req, res, next) => {
  try {
    const ch = await Vin.checklistEdital(req.user.company_id, Number(req.params.lid) || 0);
    if (!ch || !ch.cnpj) { flash(req, 'erro', 'Vincule um CNPJ ao edital acompanhado antes de pedir os documentos.'); return res.redirect('/time/vinicius/documentos#editais'); }
    const itens = ch.itens.filter((i) => i.situacao !== 'ok').map((i) => ({ cnpjId: ch.cnpj.id, cnpj: ch.cnpj.cnpj, tipo: i.tipo, licitacaoId: ch.licitacao.id, edital: ch.licitacao.objeto, motivo: i.situacao }));
    const n = itens.length ? await Vin.pedir(req.user.company_id, itens, { user: req.user }) : 0;
    flash(req, n ? 'ok' : 'aviso', n ? `${n} documento(s) pedido(s) por e-mail.` : 'Nada a pedir: os documentos deste edital estão em dia.');
    res.redirect(`/time/vinicius/documentos#edital-${ch.licitacao.id}`);
  } catch (e) { next(e); }
});

// ---------- Agente Machado: revisões ----------
async function parceiroOuAdmin(req, codigo) {
  if (ehAdmin(req)) return true;
  const { agente } = await T.obter(req.user.company_id, codigo);
  return !!(agente && agente.parceiro && agente.parceiro.id === req.user.id);
}
const FILTROS_MAC = { aguardando: 'Aguardando aprovação', aprovado: 'Aprovadas', andamento: 'Revisando ou com erro' };

router.get('/time/machado/revisoes', async (req, res, next) => {
  try {
    const ci = req.user.company_id;
    const filtro = FILTROS_MAC[req.query.f] ? req.query.f : 'aguardando';
    const [{ agente }, lista, numeros] = await Promise.all([T.obter(ci, 'machado'), Mac.listar(ci, filtro), Mac.numeros(ci)]);
    const { rows: [and] } = await db.query("SELECT count(*)::int AS n FROM revisoes_machado WHERE company_id = $1 AND status IN ('gerando', 'erro')", [ci]);
    res.render('time-machado', { agente, lista: UC.semOcultos(lista, await UC.editaisOcultos(req.user)), filtro, FILTROS: FILTROS_MAC, contagem: { aguardando: numeros.aguardando, aprovado: numeros.aprovadas, andamento: and.n },
      pode: await parceiroOuAdmin(req, 'machado'), podeEditar: ehAdmin(req), iaLigada: Mac.configurado(), VEREDITOS: parecerIA.VEREDITOS });
  } catch (e) { next(e); }
});

router.get('/time/machado/revisao/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const rev = await Mac.obter(req.user.company_id, lid);
    const { rows: [l] } = await db.query('SELECT id, objeto, orgao_nome, numero, uf, data_encerramento, valor_estimado FROM licitacoes WHERE id = $1', [lid]);
    if (!rev || !l) return res.status(404).render('erro', { titulo: 'Revisão não encontrada', mensagem: 'O Agente Machado ainda não revisou este edital.' });
    const parecer = await parecerIA.obter(req.user.company_id, lid);
    res.render('time-machado-revisao', { l, rev, parecer, VEREDITOS: parecerIA.VEREDITOS, pode: await parceiroOuAdmin(req, 'machado') });
  } catch (e) { next(e); }
});

router.post('/time/machado/revisao/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    if (!(await parceiroOuAdmin(req, 'machado'))) { flash(req, 'erro', 'Somente a pessoa parceira do Machado ou o administrador.'); return res.redirect(`/time/machado/revisao/${lid}`); }
    const d = String(req.body.decisao || '');
    const r = d === 'refazer' ? await Mac.iniciar(req.user.company_id, lid) : await Mac.decidir(req.user.company_id, lid, d, req.body.nota, req.user);
    if (!r.ok) flash(req, 'erro', r.erro || 'Não foi possível.');
    else flash(req, 'ok', d === 'aprovado' ? 'Revisão aprovada.' : 'O Machado está refazendo a revisão. Fica pronta em 1 a 3 minutos; atualize a página.');
    res.redirect(`/time/machado/revisao/${lid}`);
  } catch (e) { next(e); }
});

// Pedir a revisão do Machado para um edital (a partir do parecer da Alana).
router.post('/time/machado/pedir/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const r = await Mac.iniciar(req.user.company_id, lid);
    flash(req, r.ok ? 'ok' : 'erro', r.ok ? 'O Machado começou a revisar. Fica pronto em 1 a 3 minutos.' : r.erro);
    res.redirect(r.ok ? `/time/machado/revisao/${lid}` : `/time/alana/parecer/${lid}`);
  } catch (e) { next(e); }
});

// ---------- Agente Precificador: planilha de preços e proposta comercial ----------
const FILTROS_PRE = { aguardando: 'Aguardando aprovação', aprovado: 'Aprovadas', andamento: 'Precificando ou com erro' };
router.get('/time/precificador/propostas', async (req, res, next) => {
  try {
    const ci = req.user.company_id;
    const filtro = FILTROS_PRE[req.query.f] ? req.query.f : 'aguardando';
    const [{ agente }, lista, n] = await Promise.all([T.obter(ci, 'precificador'), Pre.listar(ci, filtro), Pre.numeros(ci)]);
    const { rows: [and] } = await db.query("SELECT count(*)::int AS n FROM propostas_precificador WHERE company_id = $1 AND status IN ('gerando', 'erro')", [ci]);
    res.render('time-precificador', { agente, lista: UC.semOcultos(lista, await UC.editaisOcultos(req.user)), filtro, FILTROS: FILTROS_PRE, contagem: { aguardando: n.aguardando, aprovado: n.aprovadas, andamento: and.n }, iaLigada: Pre.configurado() });
  } catch (e) { next(e); }
});

router.get('/time/precificador/proposta/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const prop = await Pre.obter(req.user.company_id, lid);
    const { rows: [l] } = await db.query('SELECT id, objeto, orgao_nome, numero, data_encerramento, valor_estimado FROM licitacoes WHERE id = $1', [lid]);
    if (!prop || !l) return res.status(404).render('erro', { titulo: 'Proposta não encontrada', mensagem: 'O Precificador ainda não trabalhou neste edital.' });
    res.render('time-precificador-proposta', { l, prop, pode: await Pre.podeAprovar(req.user.company_id, lid, req.user) });
  } catch (e) { next(e); }
});

router.get('/time/precificador/proposta/:lid/word', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const prop = await Pre.obter(req.user.company_id, lid);
    const { rows: [l] } = await db.query('SELECT id, orgao_nome, numero FROM licitacoes WHERE id = $1', [lid]);
    if (!prop || prop.status !== 'pronto' || !l) return res.status(404).render('erro', { titulo: 'Proposta não encontrada', mensagem: 'A proposta ainda não está pronta.' });
    res.setHeader('Content-Type', 'application/msword; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="proposta-comercial-${lid}.doc"`);
    res.send(Pre.documentoWord(l, prop.conteudo));
  } catch (e) { next(e); }
});

router.post('/time/precificador/proposta/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const ci = req.user.company_id;
    if (!(await Pre.podeAprovar(ci, lid, req.user))) { flash(req, 'erro', 'Somente o Gestor do Bid deste edital (ou a pessoa parceira do Precificador) e o administrador.'); return res.redirect(`/time/precificador/proposta/${lid}`); }
    const d = String(req.body.decisao || '');
    let r;
    if (d === 'aplicar') r = await Pre.aplicar(ci, lid);
    else if (d === 'refazer') r = await Pre.iniciar(ci, lid);
    else r = await Pre.decidir(ci, lid, d, req.body.nota, req.user);
    if (!r.ok) flash(req, 'erro', r.erro || 'Não foi possível.');
    else if (d === 'aplicar') flash(req, 'ok', `Preços levados para a etapa Precificação: ${r.criados} item(ns) novo(s), ${r.atualizados} completado(s).`);
    else flash(req, 'ok', d === 'aprovado' ? 'Proposta aprovada.' : 'O Precificador está refazendo a proposta. Fica pronta em 1 a 3 minutos; atualize a página.');
    res.redirect(`/time/precificador/proposta/${lid}`);
  } catch (e) { next(e); }
});

router.post('/time/precificador/pedir/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const r = await Pre.iniciar(req.user.company_id, lid);
    flash(req, r.ok ? 'ok' : 'erro', r.ok ? 'O Precificador começou. Fica pronto em 1 a 3 minutos.' : r.erro);
    res.redirect(r.ok ? `/time/precificador/proposta/${lid}` : `/time/machado/revisao/${lid}`);
  } catch (e) { next(e); }
});

// ---------- Agente Gerente do Bid: painel com o próximo passo de cada edital ----------
router.get('/time/gerente/painel', async (req, res, next) => {
  try {
    const ci = req.user.company_id;
    const { rows: [meu] } = await db.query("SELECT count(*)::int AS n FROM favoritos WHERE company_id = $1 AND gerente_id = $2 AND status NOT IN ('ganhou', 'perdeu', 'descartada')", [ci, req.user.id]);
    const filtro = req.query.f === 'meus' || req.query.f === 'todos' ? req.query.f : (meu.n ? 'meus' : 'todos');
    const [{ agente }, lista] = await Promise.all([T.obter(ci, 'gerente'), Ger.painel(ci, { gerenteId: filtro === 'meus' ? req.user.id : null })]);
    res.render('time-gerente', { agente, lista: UC.semOcultos(lista, await UC.editaisOcultos(req.user)), filtro, meus: meu.n });
  } catch (e) { next(e); }
});

// ---------- Agente Jurídico: minutas de impugnação, defesa, contrarrazões e recurso ----------
const FILTROS_JUR = { aguardando: 'Aguardando aprovação', aprovado: 'Aprovadas', andamento: 'Preparando ou com erro' };
router.get('/time/juridico/minutas', async (req, res, next) => {
  try {
    const ci = req.user.company_id;
    const filtro = FILTROS_JUR[req.query.f] ? req.query.f : 'aguardando';
    const [{ agente }, lista, n, perdidos] = await Promise.all([T.obter(ci, 'juridico'), Jur.listar(ci, filtro), Jur.numeros(ci), Jur.perdidosSemRecurso(ci)]);
    const { rows: [and] } = await db.query("SELECT count(*)::int AS n FROM minutas_juridico WHERE company_id = $1 AND status IN ('gerando', 'erro')", [ci]);
    const ocultos = await UC.editaisOcultos(req.user);
    res.render('time-juridico', { agente, lista: UC.semOcultos(lista, ocultos), perdidos: UC.semOcultos(perdidos, ocultos, 'id'), filtro, FILTROS: FILTROS_JUR, TIPOS: Jur.TIPOS, contagem: { aguardando: n.aguardando, aprovado: n.aprovadas, andamento: and.n }, iaLigada: Jur.configurado() });
  } catch (e) { next(e); }
});

router.get('/time/juridico/nova/:lid', async (req, res, next) => {
  try {
    const lid = Number(req.params.lid) || 0;
    const ci = req.user.company_id;
    const { rows: [l] } = await db.query(
      `SELECT l.id, l.objeto, l.orgao_nome, l.numero, l.data_encerramento, f.status AS status_fav FROM licitacoes l
         LEFT JOIN favoritos f ON f.company_id = $1 AND f.licitacao_id = l.id WHERE l.id = $2`, [ci, lid]);
    if (!l) return res.status(404).render('erro', { titulo: 'Edital não encontrado', mensagem: 'Este edital não existe.' });
    const sugerido = Jur.ehTipo(req.query.tipo) ? req.query.tipo
      : l.status_fav === 'ganhou' ? 'contrarrazoes' : l.status_fav === 'perdeu' ? 'recurso'
        : l.data_encerramento && new Date(l.data_encerramento) > new Date() ? 'impugnacao' : 'defesa';
    res.render('time-juridico-nova', { l, TIPOS: Jur.TIPOS, sugerido, existentes: await Jur.doEdital(ci, lid), iaLigada: Jur.configurado(), MAX_DOC_MB });
  } catch (e) { next(e); }
});

router.post('/time/juridico/nova/:lid', (req, res, next) => {
  uploadDoc.single('arquivo')(req, res, async (err) => {
    const lid = Number(req.params.lid) || 0;
    if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${MAX_DOC_MB} MB.` : `Falha no envio: ${err.message}`); return res.redirect(`/time/juridico/nova/${lid}`); }
    try {
      const arquivo = req.file ? { nome: Buffer.from(req.file.originalname, 'latin1').toString('utf8'), buffer: req.file.buffer } : null;
      const r = await Jur.iniciar(req.user.company_id, lid, String(req.body.tipo || ''), { contexto: req.body.contexto, arquivo, user: req.user });
      if (!r.ok) { flash(req, 'erro', r.erro); return res.redirect(`/time/juridico/nova/${lid}`); }
      flash(req, 'ok', 'O Agente Jurídico começou. A minuta fica pronta em 2 a 4 minutos; atualize a página.');
      res.redirect(`/time/juridico/minuta/${r.id}`);
    } catch (e) { next(e); }
  });
});

router.get('/time/juridico/minuta/:id', async (req, res, next) => {
  try {
    const min = await Jur.obter(req.user.company_id, Number(req.params.id) || 0);
    if (!min) return res.status(404).render('erro', { titulo: 'Minuta não encontrada', mensagem: 'Esta minuta não existe.' });
    if (!(await liberado(req, res, min.licitacao_id))) return;
    const { rows: [l] } = await db.query('SELECT id, objeto, orgao_nome, numero, data_encerramento FROM licitacoes WHERE id = $1', [min.licitacao_id]);
    res.render('time-juridico-minuta', { l, min, TIPOS: Jur.TIPOS, pode: await Jur.podeAprovar(req.user.company_id, req.user) });
  } catch (e) { next(e); }
});

router.get('/time/juridico/minuta/:id/word', async (req, res, next) => {
  try {
    const min = await Jur.obter(req.user.company_id, Number(req.params.id) || 0);
    if (!min || min.status !== 'pronto') return res.status(404).render('erro', { titulo: 'Minuta não encontrada', mensagem: 'A minuta ainda não está pronta.' });
    if (!(await liberado(req, res, min.licitacao_id))) return;
    const { rows: [l] } = await db.query('SELECT orgao_nome, numero FROM licitacoes WHERE id = $1', [min.licitacao_id]);
    res.setHeader('Content-Type', 'application/msword; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${min.tipo}-${min.licitacao_id}.doc"`);
    res.send(Jur.documentoWord(l || {}, min.conteudo));
  } catch (e) { next(e); }
});

router.post('/time/juridico/minuta/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id) || 0;
    const ci = req.user.company_id;
    if (!(await Jur.podeAprovar(ci, req.user))) { flash(req, 'erro', 'Somente a pessoa parceira do Jurídico e o administrador.'); return res.redirect(`/time/juridico/minuta/${id}`); }
    const minAtual = await Jur.obter(ci, id);
    if (minAtual && !(await liberado(req, res, minAtual.licitacao_id))) return;
    const d = String(req.body.decisao || '');
    const r = await Jur.decidir(ci, id, d, req.body.nota, req.user);
    if (!r.ok) flash(req, 'erro', r.erro || 'Não foi possível.');
    else flash(req, 'ok', d === 'aprovado' ? 'Minuta aprovada. Revise os pontos a conferir antes de protocolar.' : 'O Jurídico está refazendo a minuta. Fica pronta em 2 a 4 minutos; atualize a página.');
    res.redirect(`/time/juridico/minuta/${id}`);
  } catch (e) { next(e); }
});

router.post('/time/:codigo/ajustes', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const mudou = await T.salvarConfig(req.user.company_id, req.params.codigo, req.body, req.user);
    flash(req, 'ok', mudou ? 'Ajustes salvos.' : 'Nada mudou.');
    res.redirect(`/time/${req.params.codigo}#ajustes`);
  } catch (e) { next(e); }
});

// ---------- Chat com cada agente (no cartão do /time) ----------
router.get('/time/:codigo/chat', agenteValido, async (req, res, next) => {
  try {
    const msgs = await Chat.historico(req.user.company_id, req.params.codigo, req.user.id);
    res.json({ ok: true, ligado: Chat.configurado(), mensagens: msgs.map((m) => ({ papel: m.papel, texto: m.texto })) });
  } catch (e) { next(e); }
});

router.post('/time/:codigo/chat', agenteValido, async (req, res) => {
  try {
    const resposta = await Chat.conversar(req.user.company_id, req.params.codigo, req.user, req.body.texto); // só com editais que o usuário pode ver
    res.json({ ok: true, resposta });
  } catch (e) {
    if (!e.publico) console.error('[chat agente]', e.message);
    res.status(e.publico ? 400 : 500).json({ ok: false, erro: e.publico ? e.message : 'Não consegui responder agora. Tente de novo em instantes.' });
  }
});

router.post('/time/:codigo/chat/limpar', agenteValido, async (req, res, next) => {
  try {
    await Chat.limpar(req.user.company_id, req.params.codigo, req.user.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.get('/time/:codigo', agenteValido, async (req, res, next) => {
  try {
    const { agente, usuarios } = await T.obter(req.user.company_id, req.params.codigo);
    const historico = await T.historico(req.user.company_id, req.params.codigo);
    res.render('time-agente', { agente, usuarios, historico, GATILHOS: T.GATILHOS, ACOES: T.ACOES, podeEditar: ehAdmin(req) });
  } catch (e) { next(e); }
});

router.get('/time/:codigo/avatar', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const { agente } = await T.obter(req.user.company_id, req.params.codigo);
    res.render('time-avatar', { agente, AVATARES: T.AVATARES });
  } catch (e) { next(e); }
});

router.post('/time/:codigo/avatar', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const mudou = await T.definirAvatar(req.user.company_id, req.params.codigo, req.body.avatar, req.user);
    if (mudou) flash(req, 'ok', 'Avatar trocado.');
    res.redirect(`/time#${req.params.codigo}`);
  } catch (e) { next(e); }
});

router.post('/time/:codigo/ativo', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const ativo = String(req.body.ativo) === '1';
    await T.definirAtivo(req.user.company_id, req.params.codigo, ativo, req.user);
    const ag = T.AGENTES.find((a) => a.codigo === req.params.codigo);
    flash(req, 'ok', `${ag.nome} ${ativo ? 'ativado' : 'pausado'}.`);
    res.redirect(voltar(req, '/time'));
  } catch (e) { next(e); }
});

router.post('/time/:codigo/parceiro', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const detalhe = await T.definirParceiro(req.user.company_id, req.params.codigo, req.body.parceiro, req.user);
    flash(req, 'ok', `Pessoa parceira: ${detalhe}.`);
  } catch (e) {
    if (!/Escolha uma pessoa/.test(e.message)) return next(e);
    flash(req, 'erro', e.message);
  }
  res.redirect(voltar(req, '/time'));
});

router.post('/time/:codigo', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const versao = await T.salvarJob(req.user.company_id, req.params.codigo, req.body, req.user);
    flash(req, 'ok', `Job description salvo (versão ${versao}).`);
    res.redirect(`/time/${req.params.codigo}`);
  } catch (e) { next(e); }
});

router.post('/time/:codigo/padrao', agenteValido, soAdmin, async (req, res, next) => {
  try {
    const versao = await T.voltarAoPadrao(req.user.company_id, req.params.codigo, req.user);
    flash(req, 'ok', `Job description voltou ao padrão (versão ${versao}).`);
    res.redirect(`/time/${req.params.codigo}`);
  } catch (e) { next(e); }
});

module.exports = router;
