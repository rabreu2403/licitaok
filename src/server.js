'use strict';
const path = require('path');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const config = require('./config');
const db = require('./db');
const { startScheduler } = require('./sync');
const { loadUser, csrf, flashLocals, emParalelo } = require('./middleware');
const fmt = require('./format');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1); // Replit fica atrás de proxy HTTPS

// Medição do desempenho do servidor (atraso, memória, conexões, páginas lentas): GET /diag/processo.
const desempenho = require('./desempenho');
desempenho.iniciar();
app.use(desempenho.medir);
app.use(require('compression')()); // HTML, CSS e JS vão comprimidos
app.use(helmet({ contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': null } } }));
// Enquanto o banco é migrado ao iniciar, o servidor já responde (o healthcheck do Replit pede "/" e derruba
// o app se não houver resposta em alguns minutos). Nesse intervalo só aparece a tela "atualizando".
let pronto = false;
app.use((req, res, next) => {
  if (pronto) return next();
  res.set('Retry-After', '30');
  res.status(req.path === '/' || req.path === '/saude' ? 200 : 503).type('html').send(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta http-equiv="refresh" content="20"><title>LicitaOK</title>'
    + '<body style="font-family:Georgia,serif;background:#f6f1e7;color:#1f3d2b;text-align:center;padding:15vh 16px">'
    + '<h1>LicitaOK está atualizando</h1><p>Volte em um minuto. Esta página recarrega sozinha.</p></body>');
});
// API de diagnóstico somente leitura (token próprio, sem sessão/cookies). Desligada sem o secret DIAG_API_TOKEN.
const diag = require('./diag');
app.get('/saude', (req, res) => res.json({ ok: true })); // antes da sessão: não consulta o banco
app.use(diag.router);
// P2: a tabela de preços pode ter ~2.000 itens (importados do PNCP), 8 campos cada. O padrão do Express
// (parameterLimit 1000) recusa o POST acima de ~125 itens. Só essa rota recebe o limite ampliado; o restante
// segue modesto, para não aumentar a superfície de abuso.
const corpoPadrao = express.urlencoded({ extended: true, limit: '200kb' });
const corpoPrecos = express.urlencoded({ extended: true, parameterLimit: 50000, limit: '8mb' });
app.use((req, res, next) => (req.path.endsWith('/itens/salvar') ? corpoPrecos : corpoPadrao)(req, res, next));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'favicon.ico'), { maxAge: '7d' }));
app.get('/apple-touch-icon.png', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'apple-touch-icon.png'), { maxAge: '7d' }));
// Versão dos arquivos estáticos (muda a cada atualização): evita o navegador usar o CSS antigo do cache.
const PUBLICO = path.join(__dirname, '..', 'public');
const VERSAO_ESTATICOS = require('crypto').createHash('md5')
  .update(require('fs').readdirSync(PUBLICO).sort().map((f) => require('fs').readFileSync(path.join(PUBLICO, f), 'latin1')).join('|'))
  .digest('hex').slice(0, 10);
// Endereço com a versão atual (?v=...) muda quando o arquivo muda: o navegador pode guardar por um ano.
app.use('/static', express.static(PUBLICO, { maxAge: '1h',
  setHeaders: (res) => { if (res.req.query.v === VERSAO_ESTATICOS) res.set('Cache-Control', 'public, max-age=31536000, immutable'); } }));
const marca = require('./marca');
app.use(marca.router); // logo do tema claro/escuro (Plataforma > Aparência)
app.post('/entrar/apple/retorno', require('./routes/social').ponteApple); // antes da sessão e do CSRF: ver o comentário lá
app.use(session({
  store: new PgSession({ pool: db.pool, tableName: 'session' }),
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  name: 'licitaok.sid',
  cookie: { httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: 1000 * 60 * 60 * 24 * 7 },
}));
const licitante = require('./licitante');
const LICITANTE = { CLASSIFICACOES: licitante.CLASSIFICACOES, ESFERAS: licitante.ESFERAS, ADMINISTRACOES: licitante.ADMINISTRACOES, rotulo: licitante.rotulo, MODALIDADES: require('./sources/modalidades').MODALIDADES_FILTRO, LISTA_MODALIDADES: require('./sources/modalidades').LISTA_FILTRO };
app.use((req, res, next) => { Object.assign(res.locals, fmt, { seloSituacao: require('./situacao-edital').selo, versaoEstaticos: VERSAO_ESTATICOS, allowSignup: config.allowSignup, LICITANTE, loginSocial: require('./login-social').ativos() }); next(); });
app.use(csrf);
app.use(flashLocals);
app.use(loadUser);
const ajuda = require('./routes/ajuda');
const assistenteRotas = require('./routes/assistente');
const licitacoesRotas = require('./routes/licitacoes');
app.use(emParalelo(marca.locais, ajuda.contadores, assistenteRotas.contador, licitacoesRotas.contador,
  require('./inpi').contador, require('./saude-fontes').contador, require('./vitais').contador));
app.use((req, res, next) => { // layout escolhido pela pessoa (Minha conta > Layout do app); depois de saber se ela é do suporte
  if (req.user) res.locals.layoutApp = require('./layout').paraTela(req.user, res.locals.ehSuporte);
  next();
});

app.use(require('./routes/auth'));
app.use(require('./routes/social').router);
app.use(require('./routes/senha'));
app.use(licitacoesRotas);
app.use(require('./routes/empresa'));
app.use(require('./routes/plataforma'));
app.use(require('./routes/processo'));
app.use(require('./routes/planos'));
app.use(require('./routes/publico'));
app.use(ajuda.router);
app.use(assistenteRotas.router);
app.use(require('./routes/documentos'));
app.use(require('./routes/sala')); // antes de /time/:codigo
app.use(require('./routes/time'));

app.use((req, res) => res.status(404).render('erro', { titulo: 'Página não encontrada', mensagem: 'O endereço acessado não existe.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const codigo = require('crypto').randomBytes(3).toString('hex');
  console.error(`[erro ${codigo}] ${req.method} ${req.originalUrl}`, err);
  // Para o administrador da plataforma, mostra o detalhe técnico (ajuda a diagnosticar sem abrir o console).
  const detalhe = req.user && req.user.is_platform_admin ? String(err && (err.stack || err.message) || err).split('\n').slice(0, 6).join('\n') : null;
  if (res.headersSent) return next(err);
  // O erro pode ter vindo antes dos middlewares que preparam a tela (ex.: a sessão no banco não respondeu com o
  // servidor sobrecarregado). Sem isto a própria tela de erro quebrava e o navegador mostrava só "Internal Server Error".
  const L = res.locals;
  for (const [k, v] of Object.entries(fmt)) if (L[k] === undefined) L[k] = v;
  if (L.versaoEstaticos === undefined) L.versaoEstaticos = VERSAO_ESTATICOS;
  if (L.allowSignup === undefined) L.allowSignup = config.allowSignup;
  if (L.LICITANTE === undefined) L.LICITANTE = LICITANTE;
  if (L.user === undefined) L.user = req.user || null;
  if (L.path === undefined) L.path = req.path;
  if (L.urlAtual === undefined) L.urlAtual = req.originalUrl;
  if (!Array.isArray(L.flash)) L.flash = [];
  if (L.csrf === undefined) L.csrf = '';
  res.status(500).render('erro', { titulo: 'Erro inesperado', mensagem: `Algo deu errado. Tente novamente em instantes. (código ${codigo})`, detalhe, codigo, paginaErro: req.originalUrl }, (e2, html) => {
    if (!e2) return res.send(html);
    console.error(`[erro ${codigo}] a tela de erro também falhou:`, e2.message);
    res.status(500).type('html').send(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<meta http-equiv="refresh" content="15"><title>LicitaOK</title>'
      + '<body style="font-family:Georgia,serif;background:#f6f1e7;color:#1f3d2b;text-align:center;padding:15vh 16px">'
      + `<h1>O servidor está ocupado</h1><p>Esta página recarrega sozinha em alguns segundos. (código ${codigo})</p></body>`);
  });
});

(async () => {
  // Saída pelo Brasil para sites que recusam acesso de fora (secrets WIREGUARD_BR_CONF ou PROXY_BR_URL); sobe em segundo plano.
  require('./sources/proxy-br').iniciar();
  await new Promise((ok) => app.listen(config.port, '0.0.0.0', ok));
  console.log(`[início] porta ${config.port} aberta; migrando o banco…`);
  await db.migrate();
  console.log('[início] tabelas em dia; migrações de dados…');
  await require('./migracoes').rodar();
  if (config.semSessionSecret) console.warn('[aviso] SESSION_SECRET não está definido nos Secrets do Replit: a cada reinício todas as pessoas precisam entrar de novo. Defina um texto longo e aleatório.');
  pronto = true;
  if (diag.situacao().ativa) diag.prepararPapel(); // papel só de leitura da API de diagnóstico (não trava a subida)
  console.log(`LicitaOK rodando na porta ${config.port}`);
  require('./componentes').iniciar(); // monitor de desempenho por componente (Plataforma > Desempenho)
  require('./vitais').iniciar(); // latência, memória, CPU, erros e alertas
  startScheduler();
  require('./whatsapp-web').iniciarSeHouverSessao();
  require('./notificacoes').iniciarLembretes();
  require('./assistente/revisao').iniciar();
  require('./inpi').iniciar();
  require('./base-dados').agendar();
  require('./mapeamento-ia').iniciar();
  require('./revisao-acesso-ia').iniciar(); // revisão do modelo de acesso das fontes pela IA (4 falhas seguidas)
  require('./sondagem').iniciar(); // sondagem leve das fontes a cada 5 min (separada da coleta)
  require('./comunicados').iniciar(); // comunicados oficiais do PNCP e do Portal de Compras
  require('./agente-vinicius').iniciar(); // Time de Licitação: Agente Vinicius (documentos vencendo e faltantes)
  require('./certidoes').iniciar(); // pede por e-mail a renovação das certidões sem emissão automática
  require('./agente-gerente').iniciar(); // Time de Licitação: Agente Gerente do Bid (resumo diário ao Gestor do Bid)
  require('./agente-alana').iniciar(); // Time de Licitação: Agente Alana analisa os editais filtrados no Perfil
  require('./agente-precificador').iniciarAgenda(); // Time de Licitação: Agente Precificador monta preço e proposta
  require('./agente-machado').iniciarAgenda(); // Time de Licitação: Agente Machado revisa os pareceres aprovados
  if (!require('./assistente').configurado()) console.warn('[aviso] Assistente de IA desligado: defina ANTHROPIC_API_KEY nos Secrets do Replit.');
})().catch((e) => { console.error('Falha ao iniciar:', e); process.exit(1); });

module.exports = app;
