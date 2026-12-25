'use strict';
// Menu Documentos: certidões (vencimento e pedido de renovação) e atestados de clientes, por CNPJ.
const express = require('express');
const multer = require('multer');
const Cert = require('../certidoes');
const At = require('../atestados');
const Leitura = require('../atestado-leitura');
const UC = require('../usuarioCnpjs');
const { requireLogin, requireCompanyAdmin, flash } = require('../middleware');

const router = express.Router();
const MAX_MB = 20;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 } });
const CERT = '/documentos/certidoes';
const ATEST = '/documentos/atestados';
const SEM_PERMISSAO = 'Você não tem permissão para alterar documentos deste CNPJ. Peça ao administrador (Usuários).';

router.use('/documentos', requireLogin);

// CNPJs que o usuário vê, com a marca de edição (o administrador vê e edita todos).
async function cnpjsDo(user) {
  const todos = await UC.daEmpresa(user.company_id, user.id);
  return UC.ehAdmin(user) ? todos.map((c) => ({ ...c, pode_editar: true })) : todos.filter((c) => c.habilitado);
}
const visiveis = (lista, cnpjs) => {
  const por = new Map(cnpjs.map((c) => [Number(c.id), c]));
  return lista.filter((d) => por.has(d.cnpj_id)).map((d) => ({ ...d, podeEditar: por.get(d.cnpj_id).pode_editar }));
};

// Envio com arquivo opcional. Só quem edita algum CNPJ chega a mandar o arquivo; o CNPJ escolhido é conferido na rota.
const comArquivo = (volta) => async (req, res, next) => {
  try {
    if (!(await cnpjsDo(req.user)).some((c) => c.pode_editar)) { flash(req, 'erro', SEM_PERMISSAO); return res.redirect(volta); }
  } catch (e) { return next(e); }
  upload.single('arquivo')(req, res, (err) => {
    if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${MAX_MB} MB.` : `Falha no envio: ${err.message}`); return res.redirect(volta); }
    req.arquivo = req.file ? { nome: Buffer.from(req.file.originalname, 'latin1').toString('utf8'), mime: req.file.mimetype, buffer: req.file.buffer } : null;
    next();
  });
};

// Executa a alteração; erro com mensagem para o usuário volta como aviso na tela.
const acao = (volta, fn) => async (req, res, next) => {
  try {
    const msg = await fn(req);
    if (msg) flash(req, 'ok', msg);
    res.redirect(volta);
  } catch (e) {
    if (!e.publico) return next(e);
    flash(req, 'erro', typeof e.publico === 'string' ? e.publico : e.message);
    res.redirect(volta);
  }
};
const erro = (msg) => Object.assign(new Error(msg), { publico: true });
async function exigirEdicao(req, cnpjId) {
  if ((await UC.acesso(req.user, Number(cnpjId) || -1)) !== 'editar') throw erro(SEM_PERMISSAO);
}
async function carregar(req, M, nome) {
  const d = await M.obter(req.user.company_id, req.params.id);
  if (!d) throw erro(`${nome} não encontrado(a).`);
  await exigirEdicao(req, d.cnpj_id);
  return d;
}

router.get('/documentos', (req, res) => res.redirect(CERT));

// ---------- Certidões ----------
router.get(CERT, async (req, res, next) => {
  try {
    const [cnpjs, lista, conf] = await Promise.all([cnpjsDo(req.user), Cert.listar(req.user.company_id), Cert.config(req.user.company_id)]);
    res.render('documentos-certidoes', { cnpjs, lista: visiveis(lista, cnpjs), conf, TIPOS: Cert.TIPOS, REPETIR: Cert.REPETIR_DIAS, MAX_DIAS: Cert.MAX_DIAS_ANTES,
      quando: Cert.quando, MAX_MB, admin: UC.ehAdmin(req.user), formatarCnpj: require('../perfil').formatarCnpj });
  } catch (e) { next(e); }
});

const dadosCert = (req) => ({ cnpjId: req.body.cnpj_id, tipo: req.body.tipo, nome: req.body.nome, descricao: req.body.descricao,
  validade: req.body.validade, automatica: req.body.automatica === 's', arquivo: req.arquivo });

router.post(CERT, comArquivo(CERT), acao(CERT, async (req) => {
  await exigirEdicao(req, req.body.cnpj_id);
  await Cert.criar(req.user.company_id, dadosCert(req), req.user);
  return 'Certidão cadastrada.';
}));
router.post(`${CERT}/configuracao`, requireCompanyAdmin, acao(CERT, async (req) => {
  await Cert.salvarConfig(req.user.company_id, req.body);
  return 'Configuração salva.';
}));
router.post(`${CERT}/:id/editar`, acao(CERT, async (req) => {
  const d = await carregar(req, Cert, 'Certidão');
  await Cert.editar(req.user.company_id, d.id, dadosCert(req));
  return 'Certidão atualizada.';
}));
router.post(`${CERT}/:id/renovar`, comArquivo(CERT), acao(CERT, async (req) => {
  const d = await carregar(req, Cert, 'Certidão');
  await Cert.renovar(req.user.company_id, d.id, { validade: req.body.validade, arquivo: req.arquivo }, req.user);
  return 'Versão nova cadastrada. A anterior ficou arquivada.';
}));
router.post(`${CERT}/:id/arquivar`, acao(CERT, async (req) => {
  const d = await carregar(req, Cert, 'Certidão');
  await require('../agente-vinicius').arquivar(req.user.company_id, d.id);
  return 'Certidão arquivada (continua guardada, só sai da lista).';
}));
router.post(`${CERT}/:id/pedir`, acao(CERT, async (req) => {
  const d = await carregar(req, Cert, 'Certidão');
  const r = await Cert.pedirRenovacao(req.user.company_id, { id: d.id, user: req.user });
  if (r.motivo === 'sem_responsavel') throw erro('Informe antes o nome e o e-mail da pessoa responsável, em "Quem emite as certidões".');
  if (!r.pedidos) throw erro(r.status === 'nao_configurado' ? 'O envio de e-mail não está configurado no servidor.' : 'O e-mail não pôde ser enviado agora. Tente de novo em instantes.');
  return `Renovação pedida a ${r.para.nome} (${r.para.email}).`;
}));

// ---------- Atestados ----------
router.get(ATEST, async (req, res, next) => {
  try {
    const cnpjs = await cnpjsDo(req.user);
    const lista = visiveis(await At.listar(req.user.company_id), cnpjs);
    res.render('documentos-atestados', { cnpjs, lista, MAX_MB, ia: Leitura.configurado(), formatarCnpj: require('../perfil').formatarCnpj });
  } catch (e) { next(e); }
});

const dadosAt = (req) => ({ cnpjId: req.body.cnpj_id, cliente: req.body.cliente, objeto: req.body.objeto, emitido_em: req.body.emitido_em, termos: req.body.termos, arquivo: req.arquivo });

router.post(ATEST, comArquivo(ATEST), acao(ATEST, async (req) => {
  await exigirEdicao(req, req.body.cnpj_id);
  await At.criar(req.user, dadosAt(req));
  if (req.arquivo && Leitura.configurado() && /pdf/i.test(`${req.arquivo.mime} ${req.arquivo.nome}`)) return 'Atestado cadastrado. A IA está lendo o PDF: preenche o que ficou em branco e sugere itens para o Catálogo Inteligente (cerca de 1 minuto).';
  return 'Atestado cadastrado. As notas dos editais deste CNPJ estão sendo recalculadas.';
}));
router.post(`${ATEST}/:id/editar`, comArquivo(ATEST), acao(ATEST, async (req) => {
  const d = await carregar(req, At, 'Atestado');
  await At.editar(req.user, d.id, dadosAt(req));
  return 'Atestado atualizado. As notas dos editais deste CNPJ estão sendo recalculadas.';
}));
// Ler (de novo) com a IA: usado nesta tela e no Catálogo Inteligente, para onde volta quando `de` = catalogo.
router.post(`${ATEST}/:id/ler`, (req, res, next) => acao(req.body.de === 'catalogo' ? '/empresa/catalogo' : ATEST, async () => {
  const d = await carregar(req, At, 'Atestado');
  if (!Leitura.configurado()) throw erro('A IA não está configurada (falta a chave ANTHROPIC_API_KEY nos Secrets do Replit).');
  if (!(await Leitura.iniciar(d.id))) throw erro(d.lendo ? 'Este atestado já está sendo lido.' : 'Para a IA ler, o atestado precisa ter o arquivo em PDF.');
  return 'A IA está lendo o atestado (cerca de 1 minuto).';
})(req, res, next));
router.post(`${ATEST}/:id/arquivar`, acao(ATEST, async (req) => {
  const d = await carregar(req, At, 'Atestado');
  await At.arquivar(req.user, d.id);
  return 'Atestado arquivado: deixa de contar nas notas (o arquivo continua guardado).';
}));

module.exports = router;
