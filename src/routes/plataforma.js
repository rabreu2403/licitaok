'use strict';
// Administração da PLATAFORMA (fontes de dados, sincronização, empresas cadastradas).
const express = require('express');
const db = require('../db');
const config = require('../config');
const { runSync } = require('../sync');
const { CONECTORES, TIPOS } = require('../sources');
const { requireLogin, requirePlatformAdmin, flash } = require('../middleware');

const router = express.Router();
router.use('/plataforma', requireLogin, requirePlatformAdmin);

// Medidas do navegador de qualquer usuário logado (public/medir-navegador.js), para Plataforma > Desempenho.
router.post('/desempenho/navegador', (req, res) => {
  if (req.user) require('../componentes').registrarNavegador(req.body);
  res.status(204).end();
});

const slugify = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

const EXEMPLOS = {
  plataforma: '{\n  "dominios": ["exemplo.com.br"]\n}',
  dou: '{\n  "secao": "do3",\n  "termos": ["aviso de licitação", "pregão eletrônico"]\n}',
  doe: '{\n  "uf": "SP"\n}',
  web: '{\n  "url": "https://www.exemplo.sp.gov.br/licitacoes/rss",\n  "uf": "SP",\n  "orgao": "Diário Oficial do Estado",\n  "palavras": ["licitação", "pregão", "edital"]\n}',
  api: '{\n  "url": "https://exemplo.com/api/processos?inicio={data_inicio}&fim={data_fim}&pagina={pagina}",\n  "itens": "dados",\n  "campos": { "id": "id", "objeto": "objeto", "orgao_nome": "orgao.nome", "uf": "uf", "data_publicacao": "dataPublicacao" },\n  "link": "https://exemplo.com/processo/{id}"\n}',
  caixa: '{\n  "dias": 45\n}',
  licitar: '{\n  "api": "https://api-manager-compras.cemig.com.br",\n  "site": "https://app2-compras.cemig.com.br",\n  "arquivos": "https://arquivos-compras.cemig.com.br",\n  "plataforma": "cemig",\n  "uf": "MG"\n}',
  pncp: '{}',
  comprasgov: '{}',
};

function lerFonte(body) {
  const tipo = TIPOS[body.tipo] ? body.tipo : null;
  let cfg;
  try { cfg = JSON.parse(String(body.config || '{}') || '{}'); } catch { return { erro: 'Configuração não é um JSON válido.' }; }
  if (typeof cfg !== 'object' || Array.isArray(cfg) || cfg === null) return { erro: 'Configuração deve ser um objeto JSON.' };
  const nome = String(body.nome || '').trim();
  if (!nome || !tipo) return { erro: 'Informe nome e tipo.' };
  if (tipo === 'web' && !/^https?:\/\//.test(cfg.url || '')) return { erro: 'Para o tipo "web", informe "url" (http/https) na configuração.' };
  if (tipo === 'doe' && !require('../sources/doe').ESTADOS[String(cfg.diario || cfg.uf || '').toUpperCase()]) return { erro: `Para o tipo "doe", informe "uf" (diário do estado) ou "diario" na configuração. Disponíveis: ${Object.keys(require('../sources/doe').ESTADOS).join(', ')}.` };
  if (tipo === 'api') { const e = require('../sources/api').validar(cfg); if (e) return { erro: `Para o tipo "api": ${e}.` }; }
  if (tipo === 'plataforma' && !(Array.isArray(cfg.dominios) && cfg.dominios.length)) return { erro: 'Para o tipo "plataforma", informe "dominios" na configuração.' };
  return { nome, tipo, cfg, site: String(body.site || '').trim() || null };
}

router.get('/plataforma/fontes', async (req, res, next) => {
  try {
    // Total por fonte: duas contagens agrupadas (uma leitura de cada tabela), em vez de uma leitura da tabela
    // licitacoes inteira para cada fonte (eram ~14 leituras, ~0,8 s por abertura da página em dez/2026).
    const { rows: fontes } = await db.query(`
      WITH tot_lic AS (SELECT s.slug, count(*)::int AS n FROM licitacoes l, unnest(l.fontes) AS s(slug) WHERE NOT l.oculta GROUP BY 1),
           tot_av AS (SELECT fonte AS slug, count(*)::int AS n FROM avisos_diario GROUP BY 1)
      SELECT f.*, coalesce(CASE WHEN f.tipo IN ('dou', 'doe') THEN ta.n ELSE tl.n END, 0) AS total,
             r.status AS ult_status, r.finished_at AS ult_fim, r.recebidos AS ult_recebidos, r.novos AS ult_novos, r.mensagem AS ult_msg, r.caminho AS ult_caminho
        FROM fontes f
        LEFT JOIN tot_lic tl ON tl.slug = f.slug
        LEFT JOIN tot_av ta ON ta.slug = f.slug
        LEFT JOIN LATERAL (SELECT * FROM sync_runs s WHERE s.fonte = f.slug ORDER BY s.id DESC LIMIT 1) r ON true
       ORDER BY f.id`);
    const problemas = await require('../saude-fontes').problemas({ fresco: true });
    const porSlug = Object.fromEntries(problemas.map((p) => [p.slug, p]));
    // Avisos dos Diários Oficiais cujo edital nenhuma fonte mapeada trouxe: indicam plataformas a cadastrar.
    const naoLocalizados = await require('../diarios').naoLocalizados();
    const duplicatas = (await require('../diarios').duplicatas()).length;
    // O resultado do "Testar" aparece uma vez só: sai da sessão antes de responder (depois de render a sessão já foi gravada).
    const previa = req.session.previa || null;
    delete req.session.previa;
    // Resultado da remoção de duplicatas: aparece enquanto roda e uma única vez depois de concluída.
    const d = require('../diarios');
    const remocao = { ...d.remocao };
    if (!remocao.rodando && remocao.fim) { if (d.remocao.visto) remocao.inicio = null; d.remocao.visto = true; }
    // Sincronização em andamento: os avisos acima ainda são da coleta anterior de cada fonte.
    const { rows: [rodando] } = await db.query(
      "SELECT min(started_at) AS desde, array_agg(DISTINCT fonte) AS fontes FROM sync_runs WHERE status = 'running'");
    const nome = (slug) => (fontes.find((f) => f.slug === slug) || {}).nome || slug;
    const sincronizando = rodando && rodando.desde ? { desde: rodando.desde, fonte: rodando.fontes.map(nome).join(', ') } : null;
    // Pedidos de mapeamento via IA das plataformas "não mapeadas".
    const mapeamento = require('../mapeamento-ia');
    const mapeamentos = await mapeamento.porPlataforma();
    const iaLigada = mapeamento.configurado();
    // Revisões do modelo de acesso pela IA (depois de 4 falhas seguidas ou pelo botão "Revisar acesso com IA").
    const revisoesIa = await require('../revisao-acesso-ia').porFonte().catch(() => ({}));
    // Sondagem a cada 5 min (tempo de resposta e faixa de 24 h) e comunicados oficiais do PNCP e do Portal de Compras.
    const sondagem = require('../sondagem');
    const comunicados = require('../comunicados');
    const sondagens = await sondagem.resumo().catch(() => ({}));
    const oficiais = await comunicados.recentes().catch(() => []);
    // "Não trazer Dispensa e Inexigibilidade": ao ligar, a tela pergunta se exclui os que já estão na base.
    const DI = require('../dispensa-inexig');
    const dispensa = { ligada: await DI.ligada(), estado: { ...DI.estado }, perguntar: null };
    if (dispensa.ligada && req.query.dispensa === 'perguntar' && !DI.estado.rodando) dispensa.perguntar = await DI.contar();
    res.render('fontes', {
      dispensa,
      fontes, TIPOS, EXEMPLOS, editar: null, previa, problemas, porSlug, naoLocalizados, duplicatas, remocao, sincronizando, mapeamentos, iaLigada, revisoesIa,
      semAcento: require('../sources/text').sem,
      sondagens, sondagemSituacao: sondagem.situacao(), oficiais, oficiaisEstado: comunicados.estado, ORGAOS: comunicados.ORGAOS,
      saidaBr: require('../sources/proxy-br').situacao(),
    });
  } catch (e) { next(e); }
});

router.post('/plataforma/fontes/dispensa-inexig', async (req, res, next) => {
  try {
    const DI = require('../dispensa-inexig');
    const antes = await DI.ligada();
    const ligar = req.body.ligada === 'on' || req.body.ligada === '1';
    await DI.salvar(ligar, req.user && req.user.id);
    if (ligar && !antes) return res.redirect('/plataforma/fontes?dispensa=perguntar#dispensa');
    flash(req, 'ok', ligar ? 'A coleta não traz Dispensa e Inexigibilidade.' : 'A coleta volta a trazer Dispensa e Inexigibilidade.');
    res.redirect('/plataforma/fontes#dispensa');
  } catch (e) { next(e); }
});

router.post('/plataforma/fontes/dispensa-inexig/excluir', async (req, res, next) => {
  try {
    const DI = require('../dispensa-inexig');
    if (!(await DI.ligada())) flash(req, 'aviso', 'Ligue a opção antes de excluir.');
    else if (DI.iniciar()) flash(req, 'ok', 'Exclusão iniciada (backup do banco primeiro). Recarregue a página para acompanhar.');
    else flash(req, 'aviso', 'A exclusão já está em andamento.');
    res.redirect('/plataforma/fontes#dispensa');
  } catch (e) { next(e); }
});

router.get('/plataforma/fontes/:id', async (req, res, next) => {
  try {
    const { rows: [f] } = await db.query('SELECT * FROM fontes WHERE id=$1', [Number(req.params.id)]);
    if (!f) return res.redirect('/plataforma/fontes');
    res.render('fonte-editar', { f, TIPOS, EXEMPLOS, saidaBr: require('../sources/proxy-br').situacao() });
  } catch (e) { next(e); }
});

router.post('/plataforma/fontes', async (req, res, next) => {
  try {
    const r = lerFonte(req.body);
    if (r.erro) { flash(req, 'erro', r.erro); return res.redirect('/plataforma/fontes'); }
    const slug = slugify(req.body.slug || r.nome);
    await db.query('INSERT INTO fontes (slug, nome, tipo, config, site) VALUES ($1, $2, $3, $4, $5)', [slug, r.nome, r.tipo, r.cfg, r.site]);
    flash(req, 'ok', `Fonte "${r.nome}" cadastrada. Use "Testar" para ver uma prévia antes da próxima sincronização.`);
    res.redirect('/plataforma/fontes');
  } catch (e) {
    if (e.code === '23505') { flash(req, 'erro', 'Já existe uma fonte com esse identificador.'); return res.redirect('/plataforma/fontes'); }
    next(e);
  }
});

router.post('/plataforma/fontes/:id', async (req, res, next) => {
  try {
    const r = lerFonte(req.body);
    if (r.erro) { flash(req, 'erro', r.erro); return res.redirect(`/plataforma/fontes/${Number(req.params.id)}`); }
    // Caixa "Acessar sempre pelo Brasil": vale sobre o que estiver no JSON.
    if (req.body.proxy_br_form) { if (req.body.proxy_br) r.cfg.proxy_br = true; else delete r.cfg.proxy_br; }
    await db.query('UPDATE fontes SET nome=$2, tipo=$3, config=$4, site=$5 WHERE id=$1', [Number(req.params.id), r.nome, r.tipo, r.cfg, r.site]);
    flash(req, 'ok', 'Fonte atualizada.');
    res.redirect('/plataforma/fontes');
  } catch (e) { next(e); }
});

// Testa a saída pelo Brasil: mostra o IP e o país por onde o robô sai quando usa a VPN/proxy.
router.post('/plataforma/saida-br/testar', async (req, res, next) => {
  try {
    const t = await require('../sources/proxy-br').testar();
    flash(req, t.ok ? 'ok' : 'erro', t.ok ? `Saída pelo Brasil funcionando: IP ${t.ip}${t.cidade ? ` (${t.cidade})` : ''}${t.org ? `, ${t.org}` : ''}.` : `Saída pelo Brasil com problema: ${t.erro}`);
    res.redirect('/plataforma/fontes');
  } catch (e) { next(e); }
});

router.post('/plataforma/fontes/:id/ativo', async (req, res, next) => {
  try {
    await db.query('UPDATE fontes SET ativo = NOT ativo WHERE id=$1', [Number(req.params.id)]);
    res.redirect('/plataforma/fontes');
  } catch (e) { next(e); }
});

router.post('/plataforma/fontes/:id/excluir', async (req, res, next) => {
  try {
    await db.query('DELETE FROM fontes WHERE id=$1', [Number(req.params.id)]);
    flash(req, 'ok', 'Fonte excluída (as licitações já coletadas continuam na base).');
    res.redirect('/plataforma/fontes');
  } catch (e) { next(e); }
});

// Pede à IA o mapeamento de uma plataforma "não mapeada" (roda em segundo plano; o andamento aparece na tabela).
router.post('/plataforma/mapeamento', async (req, res, next) => {
  try {
    const r = await require('../mapeamento-ia').solicitar(req.body.plataforma, req.user.id);
    if (!r.ok) flash(req, 'erro', r.erro);
    else flash(req, 'ok', r.jaEmAndamento ? 'O mapeamento dessa plataforma já está em andamento.'
      : `Mapeamento de "${String(req.body.plataforma).slice(0, 80)}" solicitado. A IA vai procurar a melhor forma de coletar; o andamento aparece na tabela "Editais dos Diários Oficiais fora das fontes mapeadas".`);
    res.redirect('/plataforma/fontes#mapeamento');
  } catch (e) { next(e); }
});

// Andamento da remoção em JSON (a tela consulta a cada 1 segundo enquanto roda). Não marca o resultado como visto.
// Pede à IA a revisão do modelo de acesso de uma fonte (a mesma que roda sozinha depois de 4 falhas seguidas).
router.post('/plataforma/fontes/:id/revisar-ia', async (req, res, next) => {
  try {
    const r = await require('../revisao-acesso-ia').solicitar(Number(req.params.id), req.user.id);
    if (!r.ok) flash(req, 'erro', r.erro);
    else flash(req, 'ok', r.jaEmAndamento ? 'A revisão do Modelo de Acesso desta fonte já está em andamento.'
      : 'Revisão do Modelo de Acesso pedida à IA. Ela roda em segundo plano; recarregue a página para acompanhar.');
    res.redirect('/plataforma/fontes');
  } catch (e) { next(e); }
});

// Andamento dos mapeamentos via IA (a tela consulta a cada 1,5 s enquanto houver plataforma sendo mapeada).
router.get('/plataforma/mapeamento.json', async (req, res, next) => {
  try {
    const todos = await require('../mapeamento-ia').porPlataforma();
    const fmt = require('../format');
    const r = {};
    for (const [k, m] of Object.entries(todos)) {
      const ult = (m.passos || []).slice(-1)[0];
      const desde = m.status === 'solicitado' ? m.solicitado_em : m.iniciado_em;
      r[k] = { status: m.status, passos: (m.passos || []).length,
        texto: (desde ? `desde ${fmt.dataHora(desde)}` : '') + (ult ? ` · ${fmt.resumo(ult.texto, 90)}` : '') };
    }
    res.set('Cache-Control', 'no-store');
    res.json(r);
  } catch (e) { next(e); }
});

router.get('/plataforma/diarios/remocao.json', (req, res) => {
  const r = require('../diarios').remocao;
  res.set('Cache-Control', 'no-store');
  res.json({ rodando: r.rodando, total: r.total, feitas: r.feitas, removidas: r.removidas, mantidas: r.mantidas, erro: r.erro });
});

// Apaga as licitações antigas que vieram só de Diário Oficial e já têm o edital da fonte original
// (o que estava ligado a elas passa para a licitação da fonte). Backup do banco antes.
router.post('/plataforma/diarios/remover-duplicatas', (req, res) => {
  const iniciou = require('../diarios').iniciarRemocao({ log: console.log });
  flash(req, 'ok', iniciou ? 'Remoção das duplicatas iniciada (backup do banco primeiro). O andamento aparece abaixo e se atualiza sozinho.'
    : 'A remoção das duplicatas já está em andamento.');
  res.redirect('/plataforma/fontes');
});

// Testa a fonte sem gravar: mostra os primeiros itens que o conector retornaria.
// Sonda todas as fontes e relê os comunicados oficiais agora (sem esperar os 5 min / 3 h).
router.post('/plataforma/fontes/sondar', async (req, res, next) => {
  try {
    await require('../sondagem').rodada();
    await require('../comunicados').atualizar({ log: console.log });
    require('../saude-fontes').limpar();
    flash(req, 'ok', 'Sondagem feita e comunicados oficiais relidos.');
    res.redirect('/plataforma/fontes#sondagem');
  } catch (e) { next(e); }
});

router.post('/plataforma/fontes/:id/testar', async (req, res, next) => {
  try {
    const { rows: [f] } = await db.query('SELECT * FROM fontes WHERE id=$1', [Number(req.params.id)]);
    if (!f) return res.redirect('/plataforma/fontes');
    const conector = CONECTORES[f.tipo];
    if (!conector) {
      flash(req, 'aviso', 'Fontes do tipo "plataforma" não coletam sozinhas: elas marcam registros do PNCP/Compras.gov.br na sincronização.');
      return res.redirect('/plataforma/fontes');
    }
    const logs = [];
    const itens = [];
    try {
      await require('../sources/http').comFonte(f, async () => {
        const it = conector.fetchAll({ fonte: f, daysBack: 1, maxPages: 1, testar: true, log: (m) => logs.push(m) });
        for await (const lote of it) { itens.push(...lote); if (itens.length >= 5) break; }
      });
    } catch (e) { logs.push(`ERRO: ${e.message}`); }
    req.session.previa = { fonte: f.nome, logs: logs.slice(0, 20), itens: itens.slice(0, 5).map((i) => ({ objeto: (i.objeto || '').slice(0, 300), orgao: i.orgao_nome, uf: i.uf, link: i.link })) };
    res.redirect('/plataforma/fontes#teste');
  } catch (e) { next(e); }
});

// ---------- Desempenho: monitor por componente (src/componentes.js) ----------
router.get('/plataforma/desempenho', async (req, res, next) => {
  try {
    const componentes = require('../componentes');
    res.render('desempenho', { r: await componentes.painel(String(req.query.periodo || '24h')), agora: require('../desempenho').situacao(), tempo: componentes.tempo });
  } catch (e) { next(e); }
});

router.post('/plataforma/desempenho', async (req, res, next) => {
  try {
    const ligar = req.body.alerta_email === 'on';
    await require('../vitais').salvarConfig(ligar, req.user.id);
    flash(req, 'ok', ligar ? 'Os alertas de desempenho também vão por e-mail aos administradores da plataforma.' : 'Os alertas de desempenho aparecem só no app.');
    res.redirect('/plataforma/desempenho#alertas');
  } catch (e) { next(e); }
});

// ---------- Base de Dados: espaço usado x limite, contagens e limpeza opcional (src/base-dados.js) ----------
router.get('/plataforma/base-dados', async (req, res, next) => {
  try {
    res.render('base-dados', { r: await require('../base-dados').resumo() });
  } catch (e) { next(e); }
});

router.post('/plataforma/base-dados', async (req, res, next) => {
  try {
    const base = require('../base-dados');
    await base.salvarConfig(base.lerFormulario(req.body), req.user && req.user.id);
    flash(req, 'ok', 'Opções da base de dados salvas.');
    res.redirect('/plataforma/base-dados');
  } catch (e) { next(e); }
});

router.post('/plataforma/base-dados/limpar', async (req, res, next) => {
  try {
    const base = require('../base-dados');
    const cfg = await base.lerConfig();
    if (!cfg.excluir_editais && !cfg.excluir_avisos && !cfg.excluir_avisos_casados) {
      flash(req, 'aviso', 'Nenhuma exclusão está ligada: ligue ao menos uma opção e salve antes de limpar.');
    } else if (base.iniciar({ motivo: 'manual' })) {
      flash(req, 'ok', 'Limpeza iniciada (backup do banco primeiro). Recarregue a página para acompanhar.');
    } else flash(req, 'aviso', 'Já existe uma limpeza em andamento.');
    res.redirect('/plataforma/base-dados');
  } catch (e) { next(e); }
});

// ---------- Sincronização ----------
let rodando = false;
// API de diagnóstico somente leitura: situação e registro das consultas feitas com o token.
router.get('/plataforma/api-diagnostico', async (req, res, next) => {
  try {
    const { rows } = await db.query('SELECT * FROM diag_consultas ORDER BY id DESC LIMIT 200');
    res.render('api-diagnostico', { consultas: rows, situacao: require('../diag').situacao() });
  } catch (e) { next(e); }
});

router.get('/plataforma/sincronizacao', async (req, res, next) => {
  try {
    const { rows } = await db.query('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 50');
    const { rows: [tot] } = await db.query('SELECT count(*)::int AS n FROM licitacoes');
    res.render('sincronizacao', { runs: rows, total: tot.n, rodando, config: config.sync });
  } catch (e) { next(e); }
});

router.post('/plataforma/sincronizacao', (req, res) => {
  if (!rodando) {
    rodando = true;
    const fontes = req.body.fonte ? [String(req.body.fonte)] : undefined;
    runSync({ sources: fontes }).catch((e) => console.error('[sync]', e)).finally(() => { rodando = false; });
    flash(req, 'ok', 'Sincronização iniciada em segundo plano. Atualize a página para acompanhar.');
  } else flash(req, 'aviso', 'Já existe uma sincronização em andamento.');
  res.redirect('/plataforma/sincronizacao');
});

// ---------- Catálogo CATMAT/CATSER ----------
let importando = false;
router.get('/plataforma/catalogo', async (req, res, next) => {
  try {
    const { rows } = await db.query("SELECT tipo, count(*)::int AS n FROM catalogo GROUP BY tipo");
    const cont = Object.fromEntries(rows.map((r) => [r.tipo, r.n]));
    res.render('catalogo', { cont, importando });
  } catch (e) { next(e); }
});
router.post('/plataforma/catalogo', (req, res) => {
  if (!importando) {
    importando = true;
    require('../catalogo').importar().catch((e) => console.error('[catalogo]', e)).finally(() => { importando = false; });
    flash(req, 'ok', 'Importação do catálogo iniciada em segundo plano (pode levar alguns minutos).');
  }
  res.redirect('/plataforma/catalogo');
});

// ---------- WhatsApp (número conectado por QR code) ----------
router.get('/plataforma/whatsapp', (req, res) => {
  const wweb = require('../whatsapp-web');
  if (!wweb.instalado()) Object.assign(wweb.estado, { status: 'nao_instalado' });
  else if (wweb.estado.status === 'nao_instalado') Object.assign(wweb.estado, { status: 'desconectado' });
  res.render('whatsapp', { st: wweb.estado, provedor: require('../whatsapp').provedor(), envFixo: process.env.WHATSAPP_PROVIDER || null });
});
router.post('/plataforma/whatsapp/conectar', async (req, res) => {
  try { await require('../whatsapp-web').conectar(); } catch (e) { flash(req, 'erro', `Falha ao iniciar: ${e.message}`); }
  res.redirect('/plataforma/whatsapp');
});
router.post('/plataforma/whatsapp/desconectar', async (req, res) => {
  await require('../whatsapp-web').desconectar();
  flash(req, 'ok', 'WhatsApp desconectado e sessão apagada.');
  res.redirect('/plataforma/whatsapp');
});
router.post('/plataforma/whatsapp/teste', async (req, res) => {
  const w = require('../whatsapp');
  const tel = w.normalizarTelefone(req.body.telefone);
  if (!tel) { flash(req, 'erro', 'Número inválido.'); return res.redirect('/plataforma/whatsapp'); }
  try {
    await w.enviar(tel, { texto: '✅ LicitaOK: mensagem de teste. Os alertas de oportunidades chegarão por aqui.', params: ['5/5', 'teste', 'Mensagem de teste', '-', require('../alertas').appUrl()] });
    flash(req, 'ok', `Mensagem de teste enviada para +${tel} (provedor: ${w.provedor()}).`);
  } catch (e) { flash(req, 'erro', `Falha no envio: ${e.message}`); }
  res.redirect('/plataforma/whatsapp');
});

// ---------- Órgãos licitantes (perfil do licitante) ----------
router.get('/plataforma/orgaos', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const sem = req.query.sem === '1';
    const v = [];
    const w = [];
    if (q) { v.push(`%${q}%`, q.replace(/\D/g, '') || '-'); w.push(`(o.nome ILIKE $1 OR o.sigla ILIKE $1 OR o.cnpj = $2)`); }
    if (sem) w.push('o.classificacao IS NULL');
    const { rows } = await db.query(
      `SELECT o.*, (SELECT count(*)::int FROM licitacoes l WHERE l.orgao_cnpj = o.cnpj) AS licitacoes
         FROM orgaos o ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY licitacoes DESC, o.nome LIMIT 200`, v);
    const { rows: [tot] } = await db.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE fonte = 'receita')::int AS receita,
              count(*) FILTER (WHERE fonte = 'manual')::int AS manual, count(*) FILTER (WHERE classificacao IS NULL)::int AS sem
         FROM orgaos`);
    const SI = require('../siglas-ia');
    res.render('orgaos', { orgaos: rows, q, sem, tot, siglas: { ...(await SI.pendentes()), ia: SI.configurado(), rodando: SI.emAndamento() } });
  } catch (e) { next(e); }
});

router.post('/plataforma/orgaos/:cnpj', async (req, res, next) => {
  try {
    const lic = require('../licitante');
    const val = (x, lista) => (lista.includes(x) ? x : null);
    const { rows: [o] } = await db.query('SELECT nome FROM orgaos WHERE cnpj = $1', [req.params.cnpj]);
    if (!o) return res.redirect('/plataforma/orgaos');
    await lic.salvar(req.params.cnpj, o.nome, {
      classificacao: val(req.body.classificacao, lic.CLASSIFICACOES), esfera: val(req.body.esfera, lic.ESFERAS),
      administracao: val(req.body.administracao, lic.ADMINISTRACOES), fonte: 'manual',
    });
    require('../aderencia').pontuar({}).catch((e) => console.error('[aderencia]', e.message));
    flash(req, 'ok', `Classificação de ${o.nome} salva.`);
    res.redirect(`/plataforma/orgaos?q=${encodeURIComponent(String(req.body.q || ''))}`);
  } catch (e) { next(e); }
});

// Sigla do órgão (como ele é conhecido no mercado): usada na sugestão do apelido do edital acompanhado.
router.post('/plataforma/orgaos/:cnpj/sigla', async (req, res, next) => {
  try {
    const sigla = String(req.body.sigla || '').replace(/\s+/g, ' ').trim().slice(0, 20) || null;
    const { rows: [o] } = await db.query(
      "UPDATE orgaos SET sigla = $2, sigla_fonte = CASE WHEN $2::text IS NULL THEN NULL ELSE 'manual' END, atualizado_em = now() WHERE cnpj = $1 RETURNING nome",
      [req.params.cnpj, sigla]);
    if (o) flash(req, 'ok', sigla ? `Sigla de ${o.nome}: ${sigla}.` : `Sigla de ${o.nome} apagada.`);
    res.redirect(`/plataforma/orgaos?q=${encodeURIComponent(String(req.body.q || ''))}${req.body.sem === '1' ? '&sem=1' : ''}#o-${encodeURIComponent(req.params.cnpj)}`);
  } catch (e) { next(e); }
});

// Busca com a IA a sigla de todos os órgãos ainda sem sigla (em segundo plano).
router.post('/plataforma/orgaos-siglas-ia', async (req, res, next) => {
  try {
    const SI = require('../siglas-ia');
    if (!SI.configurado()) flash(req, 'erro', 'A IA está desligada (falta ANTHROPIC_API_KEY nos Secrets). Sem ela valem a lista de siglas e a sigla escrita no nome do órgão; dá para preencher à mão aqui.');
    else if (SI.preencherTodos()) flash(req, 'ok', 'Buscando com a IA a sigla dos órgãos sem sigla, em lotes de 50. Leva alguns minutos; atualize a página para acompanhar.');
    else flash(req, 'aviso', 'A busca de siglas já está rodando.');
    res.redirect('/plataforma/orgaos');
  } catch (e) { next(e); }
});

router.post('/plataforma/orgaos-classificar', async (req, res, next) => {
  try {
    const lic = require('../licitante');
    const aderencia = require('../aderencia');
    // Pelo nome agora (rápido); a consulta à Receita continua em segundo plano.
    const r = await lic.enriquecer({ limite: 0 });
    lic.enriquecer({ limite: 40, log: console.log }).then(() => aderencia.pontuar({})).catch((e) => console.error('[licitante]', e.message));
    flash(req, 'ok', `${r.novos} órgão(s) novo(s) classificado(s) pelo nome. A consulta da natureza jurídica na Receita continua em segundo plano.`);
    res.redirect('/plataforma/orgaos');
  } catch (e) { next(e); }
});

// ---------- Empresas ----------
router.get('/plataforma/empresas', async (req, res, next) => {
  try {
    const { rows } = await db.query(`
      SELECT c.id, c.name, c.created_at,
             (SELECT count(*)::int FROM users u WHERE u.company_id = c.id) AS usuarios,
             (SELECT u.email FROM users u WHERE u.company_id = c.id AND u.role = 'admin') AS admin_email,
             (SELECT count(*)::int FROM empresa_cnpjs e WHERE e.company_id = c.id) AS cnpjs,
             c.plano,
             (SELECT coalesce(sum(h.horas), 0)::float FROM horas_suporte h WHERE h.company_id = c.id) AS saldo_horas
        FROM companies c ORDER BY c.created_at DESC`);
    const { PLANOS } = require('../planos');
    res.render('empresas', { empresas: rows, PLANOS });
  } catch (e) { next(e); }
});

// Plano da empresa (por enquanto só o administrador da plataforma muda; ainda não há cobrança).
router.post('/plataforma/empresas/:id/plano', async (req, res, next) => {
  try {
    const { PLANOS } = require('../planos');
    const p = PLANOS.find((x) => x.id === req.body.plano);
    if (!p) { flash(req, 'erro', 'Plano inválido.'); return res.redirect('/plataforma/empresas'); }
    await db.query('UPDATE companies SET plano = $2, plano_desde = now() WHERE id = $1 AND plano IS DISTINCT FROM $2', [req.params.id, p.id]);
    flash(req, 'ok', `Plano alterado para ${p.nome}.`);
    res.redirect('/plataforma/empresas');
  } catch (e) { next(e); }
});

// Horas de suporte: lança um crédito (pacote comprado) ou um consumo (videochamada realizada).
router.post('/plataforma/empresas/:id/horas', async (req, res, next) => {
  try {
    const horas = Number(String(req.body.horas || '').replace(',', '.'));
    const tipo = req.body.tipo === 'consumo' ? 'consumo' : 'credito';
    const descricao = String(req.body.descricao || '').trim().slice(0, 300) || (tipo === 'consumo' ? 'Videochamada de suporte' : 'Pacote de horas');
    if (!(horas > 0) || horas > 1000 || Math.round(horas * 4) !== horas * 4) {
      flash(req, 'erro', 'Informe as horas em múltiplos de 15 minutos (ex.: 1 ou 1,5).');
      return res.redirect('/plataforma/empresas');
    }
    const { rows: [s] } = await db.query('SELECT coalesce(sum(horas), 0)::float AS saldo FROM horas_suporte WHERE company_id = $1', [req.params.id]);
    if (tipo === 'consumo' && horas > s.saldo) {
      flash(req, 'erro', `Saldo insuficiente: a empresa tem ${String(s.saldo).replace('.', ',')} h.`);
      return res.redirect('/plataforma/empresas');
    }
    await db.query('INSERT INTO horas_suporte (company_id, horas, descricao, created_by) VALUES ($1, $2, $3, $4)',
      [req.params.id, tipo === 'consumo' ? -horas : horas, descricao, req.user.id]);
    flash(req, 'ok', tipo === 'consumo' ? `${String(horas).replace('.', ',')} h descontadas do saldo.` : `${String(horas).replace('.', ',')} h creditadas.`);
    res.redirect('/plataforma/empresas');
  } catch (e) { next(e); }
});

// ---- Marca no INPI: acompanha os pedidos de registro pela RPI semanal ----
const inpi = require('../inpi');

router.get('/plataforma/inpi', async (req, res, next) => {
  try {
    const { rows: processos } = await db.query(`
      SELECT p.*, p.depositado_em::text AS deposito, (SELECT count(*)::int FROM inpi_movimentos m WHERE m.processo = p.numero AND m.ciente_em IS NULL) AS pendentes
        FROM inpi_processos p ORDER BY p.classe, p.numero`);
    const { rows: movimentos } = await db.query(`
      SELECT m.*, m.data_rpi::text AS data_txt, u.name AS ciente_nome FROM inpi_movimentos m LEFT JOIN users u ON u.id = m.ciente_por
       ORDER BY (m.ciente_em IS NULL) DESC, m.rpi DESC, m.id DESC LIMIT 200`);
    const { rows: rpis } = await db.query('SELECT *, data_rpi::text AS data_txt FROM inpi_rpi_lidas ORDER BY numero DESC LIMIT 8');
    const { rows: documentos } = await db.query(`
      SELECT d.id, d.processo, d.nome, d.descricao, d.tipo, d.tamanho, d.criado_em, u.name AS enviado_nome
        FROM inpi_documentos d LEFT JOIN users u ON u.id = d.enviado_por ORDER BY d.processo NULLS LAST, d.id`);
    res.render('inpi', { processos, movimentos, rpis, documentos, dia: (t) => (t ? t.split('-').reverse().join('/') : '—'), estado: inpi.estado(), orientacao: inpi.orientacao, BASE: inpi.BASE });
  } catch (e) { next(e); }
});

router.post('/plataforma/inpi/verificar', (req, res) => {
  inpi.verificar().catch((e) => console.error('[inpi]', e));
  flash(req, 'ok', 'Verificação iniciada. Cada RPI tem alguns MB; atualize a página em um minuto.');
  res.redirect('/plataforma/inpi');
});

router.post('/plataforma/inpi/ciente/:id', async (req, res, next) => {
  try {
    await db.query('UPDATE inpi_movimentos SET ciente_em = now(), ciente_por = $2 WHERE id = $1 AND ciente_em IS NULL', [Number(req.params.id), req.user.id]);
    res.redirect('/plataforma/inpi');
  } catch (e) { next(e); }
});

router.post('/plataforma/inpi/ciente-todos', async (req, res, next) => {
  try {
    const r = await db.query('UPDATE inpi_movimentos SET ciente_em = now(), ciente_por = $1 WHERE ciente_em IS NULL', [req.user.id]);
    flash(req, 'ok', `${r.rowCount} movimentação(ões) marcada(s) como ciente.`);
    res.redirect('/plataforma/inpi');
  } catch (e) { next(e); }
});

router.post('/plataforma/inpi/processos', async (req, res, next) => {
  try {
    const numero = String(req.body.numero || '').replace(/\D/g, '');
    if (!/^\d{9}$/.test(numero)) { flash(req, 'erro', 'O número do processo no INPI tem 9 dígitos.'); return res.redirect('/plataforma/inpi'); }
    const r = await db.query(`INSERT INTO inpi_processos (numero, marca, classe, depositado_em, rpi_inicial)
                              VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [numero, String(req.body.marca || '').trim().slice(0, 120), String(req.body.classe || '').replace(/\D/g, '').slice(0, 2),
        req.body.depositado_em || null, inpi.rpiEstimada(req.body.depositado_em ? new Date(req.body.depositado_em).getTime() : Date.now())]);
    flash(req, r.rowCount ? 'ok' : 'erro', r.rowCount ? `Processo ${numero} incluído no monitor.` : 'Esse processo já é monitorado.');
    if (r.rowCount) inpi.verificar().catch(() => {});
    res.redirect('/plataforma/inpi');
  } catch (e) { next(e); }
});

// Documentos do registro (PDF ou imagem, até 15 MB), visíveis só para o administrador da plataforma.
const multerInpi = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 6 } });
const DOC_TIPOS = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];

router.post('/plataforma/inpi/documentos', (req, res, next) => multerInpi.array('arquivos', 6)(req, res, (err) => {
  if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? 'Cada arquivo pode ter até 15 MB.' : 'Envie no máximo 6 arquivos por vez.'); return res.redirect('/plataforma/inpi'); }
  next();
}), async (req, res, next) => {
  try {
    const arquivos = (req.files || []).filter((f) => DOC_TIPOS.includes(f.mimetype));
    if (!arquivos.length) { flash(req, 'erro', 'Escolha arquivos PDF ou imagem.'); return res.redirect('/plataforma/inpi'); }
    const processo = /^\d{9}$/.test(req.body.processo || '') ? req.body.processo : null;
    for (const f of arquivos) {
      const nome = Buffer.from(f.originalname, 'latin1').toString('utf8').replace(/[\r\n"\\/]/g, '_').slice(0, 200);
      await db.query('INSERT INTO inpi_documentos (processo, nome, descricao, tipo, tamanho, conteudo, enviado_por) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [processo, nome, String(req.body.descricao || '').trim().slice(0, 300) || null, f.mimetype, f.size, f.buffer, req.user.id]);
    }
    flash(req, 'ok', `${arquivos.length} documento(s) anexado(s).`);
    res.redirect('/plataforma/inpi');
  } catch (e) { next(e); }
});

router.get('/plataforma/inpi/documentos/:id', async (req, res, next) => {
  try {
    const { rows: [d] } = await db.query('SELECT nome, tipo, conteudo FROM inpi_documentos WHERE id = $1', [Number(req.params.id)]);
    if (!d) return res.redirect('/plataforma/inpi');
    res.set('Content-Type', d.tipo || 'application/octet-stream');
    res.set('Content-Disposition', `${req.query.baixar ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(d.nome)}`);
    res.set('Cache-Control', 'private, no-store');
    res.send(d.conteudo);
  } catch (e) { next(e); }
});

router.post('/plataforma/inpi/documentos/:id/remover', async (req, res, next) => {
  try {
    await db.query('DELETE FROM inpi_documentos WHERE id = $1', [Number(req.params.id)]);
    flash(req, 'ok', 'Documento removido.');
    res.redirect('/plataforma/inpi');
  } catch (e) { next(e); }
});

// Aparência: logo do tema claro e do tema escuro (src/marca.js). Um só logo vale para os dois temas.
const marca = require('../marca');
const multerLogo = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: marca.MAX_KB * 1024, files: 1 } });

router.get('/plataforma/aparencia', async (req, res, next) => {
  try {
    const { rows: [cfg] } = await db.query(`SELECT m.atualizado_em, u.name AS por FROM marca_config m LEFT JOIN users u ON u.id = m.atualizado_por WHERE m.id = 1`);
    res.render('aparencia', { titulo: 'Aparência', logos: await marca.situacao(), cfg: cfg || {} });
  } catch (e) { next(e); }
});

router.post('/plataforma/aparencia/:tema(claro|escuro)', (req, res, next) => multerLogo.single('logo')(req, res, (err) => {
  if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `O logo pode ter até ${marca.MAX_KB} kB.` : 'Envie um arquivo por vez.'); return res.redirect('/plataforma/aparencia'); }
  next();
}), async (req, res, next) => {
  try {
    const tema = req.params.tema;
    if (req.body.remover) {
      await marca.gravar(tema, null, req.user.id);
      flash(req, 'ok', `Logo do tema ${tema} removido.`);
      return res.redirect('/plataforma/aparencia');
    }
    const f = req.file;
    if (!f || !marca.TIPOS[f.mimetype]) { flash(req, 'erro', 'Escolha uma imagem PNG, JPG, WebP ou SVG.'); return res.redirect('/plataforma/aparencia'); }
    await marca.gravar(tema, f, req.user.id);
    flash(req, 'ok', `Logo do tema ${tema} atualizado.`);
    res.redirect('/plataforma/aparencia');
  } catch (e) { next(e); }
});

module.exports = router;
