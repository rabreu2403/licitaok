'use strict';
/**
 * Monitor de desempenho por componente (Plataforma > Desempenho e GET /diag/componentes).
 *
 * Cada parte do app registra quanto tempo levou e se falhou: as telas de cada menu, o servidor, o banco, a leitura
 * de PDF, as etapas depois da coleta, a IA e os envios (e-mail/WhatsApp). Coleta das fontes e sites externos já
 * tinham registro próprio (sync_runs e fonte_sondagens): aqui só são lidos.
 *
 * Como é barato: as medidas são somadas na memória e gravadas uma vez por minuto na tabela desempenho_componentes,
 * uma linha por componente + item + quarto de hora. Os tempos ficam em faixas (FAIXAS), o que permite calcular
 * "95% das vezes em até X" sem guardar cada medida. O processo da coleta (src/coletor.js) grava do mesmo jeito.
 *
 * Privacidade: só nomes de rota (/licitacoes/:id), de tabela e de atividade; nunca endereços reais, parâmetros,
 * textos de consulta ou dados de usuário.
 */
const fs = require('fs');
const path = require('path');

const MIN = 60_000;
const DIAS_GUARDADOS = 35;
// Limite superior (ms) de cada faixa; a última (sem limite) usa o máximo observado.
const FAIXAS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 180_000, 600_000, 1_800_000];
const COLS_FAIXA = Array.from({ length: FAIXAS.length + 1 }, (_, i) => `f${i}`);

// limites = [atenção, crítico] em ms, comparados com o tempo que cobre 95% das vezes.
const TELA = [1500, 4000];
const COMPONENTES = {
  tela_licitacoes: { grupo: 'telas', nome: 'Licitações', limites: TELA },
  tela_edital: { grupo: 'telas', nome: 'Página do edital', limites: TELA },
  tela_acompanhamento: { grupo: 'telas', nome: 'Acompanhamento', limites: TELA },
  tela_perfil: { grupo: 'telas', nome: 'Perfil', limites: TELA },
  tela_time: { grupo: 'telas', nome: 'Time de Licitação', limites: TELA },
  tela_plataforma: { grupo: 'telas', nome: 'Plataforma', limites: TELA },
  tela_outras: { grupo: 'telas', nome: 'Conta, usuários, ajuda e acesso', limites: TELA },
  navegador: { grupo: 'navegador', nome: 'Carregamento das telas', limites: [3000, 8000], sobre: 'Do clique até a tela completa, no aparelho de quem usa (inclui a internet da pessoa).' },
  navegador_travas: { grupo: 'navegador', nome: 'Travadas por JavaScript', limites: [300, 1000], sobre: 'Maior tempo em que um script segurou a tela, em cada visita (Chrome e Edge).' },
  navegador_erros: { grupo: 'navegador', nome: 'Erros de JavaScript', limites: [1, 1], contagem: true, externo: true, sobre: 'Arquivo e linha dos erros de script no aparelho de quem usa.' },
  servidor: { grupo: 'motor', nome: 'Servidor', limites: [500, 2000], sobre: 'Maior tempo, em cada minuto, em que o servidor ficou ocupado sem atender ninguém.', uso: 'minutos medidos' },
  banco: { grupo: 'motor', nome: 'Banco de dados', limites: [250, 1500], sobre: 'Consultas feitas pelo site e pelas tarefas de fundo.' },
  banco_coleta: { grupo: 'motor', nome: 'Banco de dados (coleta)', limites: [500, 3000], sobre: 'Consultas feitas pelo processo que coleta as fontes.' },
  pdf: { grupo: 'motor', nome: 'Leitura de PDF dos diários', limites: [180_000, 600_000], sobre: 'Tempo para ler cada PDF, sem contar a espera na fila.' },
  coleta: { grupo: 'coleta', nome: 'Coleta das fontes', limites: [30 * MIN, 60 * MIN], sobre: 'Duração de cada coleta, por fonte.' },
  sites: { grupo: 'coleta', nome: 'Sites das fontes', limites: [10_000, 25_000], externo: true, sobre: 'Resposta dos sites do governo na sondagem automática. Não depende do LicitaOK.' },
  pos_coleta: { grupo: 'coleta', nome: 'Notas e alertas após a coleta', limites: [10 * MIN, 40 * MIN], sobre: 'Cada etapa que roda depois da coleta.' },
  ia: { grupo: 'servicos', nome: 'Inteligência artificial', limites: [120_000, 300_000], externo: true, sobre: 'Resposta da IA em cada atividade.' },
  email: { grupo: 'servicos', nome: 'E-mail', limites: [5000, 12_000], externo: true },
  whatsapp: { grupo: 'servicos', nome: 'WhatsApp', limites: [5000, 20_000], externo: true },
};
const GRUPOS = [
  { id: 'telas', nome: 'Telas do aplicativo', sobre: 'Tempo que o servidor leva para montar cada tela ou concluir cada ação.' },
  { id: 'navegador', nome: 'JavaScript no navegador' },
  { id: 'motor', nome: 'Servidor e banco de dados' },
  { id: 'coleta', nome: 'Coleta de licitações' },
  { id: 'servicos', nome: 'IA e envios' },
];
const PERIODOS = {
  '1h': { nome: 'Última hora', intervalo: '1 hour', passo: 900, rotulo: '15 min' },
  '24h': { nome: '24 horas', intervalo: '24 hours', passo: 3600, rotulo: 'hora' },
  '7d': { nome: '7 dias', intervalo: '7 days', passo: 6 * 3600, rotulo: '6 horas' },
  '30d': { nome: '30 dias', intervalo: '30 days', passo: 24 * 3600, rotulo: 'dia' },
};
const NOMES_IA = {
  assistente: 'Assistente do Perfil', parecer: 'Parecer do edital (Alana)', precificador: 'Precificador', machado: 'Machado',
  juridico: 'Jurídico', apelido: 'Apelido do edital', siglas: 'Siglas dos órgãos', marcacao: 'Sugestões do "Não tem relevância"',
  sala_time: 'Sala do Time', catalogo: 'Catálogo Inteligente', catalogo_documento: 'Catálogo: leitura de documento',
  catalogo_revisao: 'Catálogo: revisão', mapeamento: 'Mapeamento de plataformas', revisao_acesso: 'Revisão de acesso das fontes',
  vetores: 'Filtro por significado (Voyage)',
};

// ---------------------------------------------------------------------------------- registro em memória
let ligado = false;
let sufixoBanco = '';
let acumulado = new Map(); // "slot|componente|item" -> medida
const SLOT = 15 * MIN;

function faixaDe(ms) {
  let i = 0;
  while (i < FAIXAS.length && ms > FAIXAS[i]) i++;
  return i;
}

function somar(mapa, chave, base, o) {
  let r = mapa.get(chave);
  if (!r) mapa.set(chave, r = { ...base, n: 0, erros: 0, soma_ms: 0, max_ms: 0, faixas: new Array(FAIXAS.length + 1).fill(0) });
  r.n += o.n; r.erros += o.erros; r.soma_ms += o.soma_ms;
  if (o.max_ms > r.max_ms) r.max_ms = o.max_ms;
  o.faixas.forEach((v, i) => { r.faixas[i] += v; });
  return r;
}

/** Registra uma medida. Nunca lança; sem iniciar() (scripts, testes) não faz nada. */
function registrar(componente, item, ms, erro = false) {
  if (!ligado || !(ms >= 0)) return;
  const slot = Math.floor(Date.now() / SLOT) * SLOT;
  const nome = String(item || '').slice(0, 120);
  const chave = `${slot}|${componente}|${nome}`;
  let r = acumulado.get(chave);
  if (!r) acumulado.set(chave, r = { slot, componente, item: nome, n: 0, erros: 0, soma_ms: 0, max_ms: 0, faixas: new Array(FAIXAS.length + 1).fill(0) });
  r.n++;
  if (erro) r.erros++;
  r.soma_ms += ms;
  if (ms > r.max_ms) r.max_ms = ms;
  r.faixas[faixaDe(ms)]++;
}

/** Roda fn() e registra o tempo; o resultado (ou o erro) segue igual. */
async function medir(componente, item, fn) {
  const t0 = performance.now();
  try {
    const r = await fn();
    registrar(componente, item, performance.now() - t0);
    return r;
  } catch (e) {
    registrar(componente, item, performance.now() - t0, true);
    throw e;
  }
}

// ---------------------------------------------------------------------------------- telas
function telaDe(rota) {
  if (/^\/licitacoes\/:|^\/processos|^\/edital\//.test(rota)) return 'tela_edital';
  if (/^\/(licitacoes|filtros|a-verificar)/.test(rota)) return 'tela_licitacoes';
  if (/^\/favoritos/.test(rota)) return 'tela_acompanhamento';
  if (/^\/empresa\/(perfil|catalogo|cnpjs|assistente)/.test(rota)) return 'tela_perfil';
  if (/^\/time/.test(rota)) return 'tela_time';
  if (/^\/plataforma/.test(rota)) return 'tela_plataforma';
  return 'tela_outras';
}

/** Chamada no fim de cada requisição (src/desempenho.js). Só rotas do app: ignora /diag, arquivos e endereços inexistentes. */
function registrarRequisicao(req, res, ms) {
  const erro = res.statusCode >= 500;
  const rota = req.route && typeof req.route.path === 'string' ? `${req.baseUrl || ''}${req.route.path}`.replace(/\([^)]*\)/g, '') : null;
  if (!rota) { if (erro) registrar('tela_outras', '(falhou antes de abrir a tela)', ms, true); return; }
  if (/^\/(diag|desempenho|saude|marca|favicon|apple-touch)/.test(rota)) return;
  registrar(telaDe(rota), `${req.method === 'GET' ? 'Abrir' : 'Ação'} ${rota}`, ms, erro);
}

/** Medidas enviadas por public/medir-navegador.js. Vêm de fora: só números razoáveis e nomes que o app conhece. */
function registrarNavegador({ tela, carga, trava, erros } = {}) {
  const nome = COMPONENTES[telaDe(String(tela || '').replace(/\/\d+(?=\/|$)/g, '/:id'))].nome;
  const valido = (v) => /^\d{1,6}$/.test(String(v)) && Number(v) <= 600_000;
  if (valido(carga) && Number(carga) > 0) registrar('navegador', nome, Number(carga));
  if (valido(trava)) registrar('navegador_travas', nome, Number(trava));
  for (const e of String(erros || '').split(',').slice(0, 5)) {
    const m = /^([\w-][\w.-]*\.js):(\d{1,5})$/.exec(e);
    if (m && fs.existsSync(path.join(__dirname, '..', 'public', m[1]))) registrar('navegador_erros', `${m[1]}, linha ${m[2]}`, 0, true);
  }
}

// ---------------------------------------------------------------------------------- banco
let tabelas = null;
function tabelasConhecidas() {
  if (!tabelas) {
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    tabelas = new Set([...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+"?(\w+)/gi)].map((m) => m[1].toLowerCase()));
  }
  return tabelas;
}
const VERBOS = { select: 'Ler', with: 'Ler', insert: 'Gravar', update: 'Alterar', delete: 'Apagar' };
const cacheNomes = new Map();
/** "SELECT ... FROM licitacoes ..." -> "Ler licitacoes". Null = não medir (BEGIN, COMMIT, travas, o próprio monitor). */
function nomeConsulta(sql) {
  if (typeof sql !== 'string') return null;
  if (cacheNomes.has(sql)) return cacheNomes.get(sql);
  const texto = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  const verbo = VERBOS[(/^\w+/.exec(texto) || [''])[0].toLowerCase()];
  let nome = null;
  if (verbo) {
    const tabela = [...texto.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:ONLY\s+)?"?(\w+)"?/gi)].map((m) => m[1].toLowerCase()).find((t) => tabelasConhecidas().has(t));
    nome = tabela === 'desempenho_componentes' ? null : `${verbo} ${tabela || '(outras)'}`;
  }
  if (cacheNomes.size >= 2000) cacheNomes.clear();
  cacheNomes.set(sql, nome);
  return nome;
}

/** Mede toda consulta de uma conexão do pool (db.query, transações e sessão passam por aqui). */
function medirConexao(client) {
  const original = client.query;
  client.query = function query(...args) {
    if (!ligado) return original.apply(this, args);
    const c = args[0];
    const nome = nomeConsulta(typeof c === 'string' ? c : c && c.text);
    if (!nome) return original.apply(this, args);
    const t0 = performance.now();
    const fim = (erro) => registrar(`banco${sufixoBanco}`, nome, performance.now() - t0, erro);
    const ultimo = args[args.length - 1];
    if (typeof ultimo === 'function') {
      args[args.length - 1] = function retorno(e, r) { fim(!!e); return ultimo.call(this, e, r); };
      return original.apply(this, args);
    }
    const r = original.apply(this, args);
    if (r && typeof r.then === 'function') r.then(() => fim(false), () => fim(true));
    return r;
  };
}

// ---------------------------------------------------------------------------------- gravação
const COLS = ['em', 'componente', 'item', 'n', 'erros', 'soma_ms', 'max_ms', ...COLS_FAIXA];
const SOMADAS = ['n', 'erros', 'soma_ms', ...COLS_FAIXA];
const GRAVAR_SQL = `INSERT INTO desempenho_componentes AS d (${COLS.join(', ')})
  SELECT to_timestamp(x.em), x.componente, x.item, x.n, x.erros, x.soma_ms, x.max_ms, ${COLS_FAIXA.map((c) => `x.${c}`).join(', ')}
    FROM jsonb_to_recordset($1::jsonb) AS x(em double precision, componente text, item text, n integer, erros integer,
         soma_ms double precision, max_ms double precision, ${COLS_FAIXA.map((c) => `${c} integer`).join(', ')})
   ORDER BY 1, 2, 3
  ON CONFLICT (em, componente, item) DO UPDATE SET max_ms = greatest(d.max_ms, EXCLUDED.max_ms),
    ${SOMADAS.map((c) => `${c} = d.${c} + EXCLUDED.${c}`).join(', ')}`;

let gravando = null;
async function gravarAgora() {
  if (!acumulado.size) return;
  const lote = acumulado;
  acumulado = new Map();
  const linhas = [...lote.values()].map(({ slot, faixas, ...r }) => ({ ...r, em: slot / 1000, ...Object.fromEntries(faixas.map((v, i) => [COLS_FAIXA[i], v])) }));
  try {
    await require('./db').query(GRAVAR_SQL, [JSON.stringify(linhas)]);
  } catch (e) {
    // Banco fora ou lento: devolve as medidas para a próxima tentativa (é justamente quando elas mais importam).
    if (acumulado.size < 5000) for (const [k, r] of lote) somar(acumulado, k, { slot: r.slot, componente: r.componente, item: r.item }, r);
    console.error('[componentes] não gravou as medidas:', e.message);
  }
}
function gravar() {
  if (!gravando) gravando = gravarAgora().finally(() => { gravando = null; });
  return gravando;
}

async function limparAntigas() {
  await require('./db').query(`DELETE FROM desempenho_componentes WHERE em < now() - interval '${DIAS_GUARDADOS} days'`);
}

/** Liga o monitor neste processo. coleta = true no processo separado da coleta (src/coletor.js). */
function iniciar({ coleta = false } = {}) {
  if (ligado) return;
  ligado = true;
  sufixoBanco = coleta ? '_coleta' : '';
  setInterval(gravar, MIN).unref();
  if (coleta) return;
  const limpar = () => limparAntigas().catch((e) => console.error('[componentes] limpeza:', e.message));
  setTimeout(limpar, 10 * MIN).unref();
  setInterval(limpar, 24 * 60 * MIN).unref();
}

// ---------------------------------------------------------------------------------- leitura
/** Tempo (ms) que cobre a fração q das medidas, estimado dentro da faixa; nunca acima do máximo observado. */
function percentil(r, q = 0.95) {
  const total = r.faixas.reduce((s, v) => s + v, 0);
  if (!total) return null;
  const alvo = total * q;
  let soma = 0;
  for (let i = 0; i < r.faixas.length; i++) {
    if (!r.faixas[i] || soma + r.faixas[i] < alvo) { soma += r.faixas[i]; continue; }
    const de = i ? FAIXAS[i - 1] : 0;
    const ate = Math.min(i < FAIXAS.length ? FAIXAS[i] : r.max_ms, r.max_ms);
    return Math.max(0, Math.min(r.max_ms, de + (ate - de) * ((alvo - soma) / r.faixas[i])));
  }
  return r.max_ms;
}

/** ok | atencao | critico | poucos (menos de 3 medidas) | sem_dados */
function avaliar(def, m) {
  if (!m || !m.n) return 'sem_dados';
  const pctErros = m.erros / m.n;
  let nivel = 0;
  if (m.p95 > def.limites[1]) nivel = 2; else if (m.p95 > def.limites[0]) nivel = 1;
  if (m.erros >= 3) nivel = Math.max(nivel, pctErros >= 0.2 ? 2 : pctErros >= 0.05 ? 1 : 0);
  if (nivel && m.n < 3) return 'poucos';
  if (nivel === 2 && def.externo) nivel = 1; // serviço de terceiros: avisa, mas não é falha do app
  return ['ok', 'atencao', 'critico'][nivel];
}

const num = (v) => (v == null ? null : Number(v));
const resumir = (r) => ({ n: r.n, erros: r.erros, media: r.n ? r.soma_ms / r.n : null, p95: percentil(r), max: r.max_ms });
const daConsulta = (r) => ({ n: num(r.n), erros: num(r.erros), media: num(r.media), p95: num(r.p95), max: num(r.max) });

/** Coleta e sondagens já têm tabela própria: mesma leitura (total, por item e por passo do gráfico) direto no banco. */
async function lerTabela(origem, p) {
  const { rows } = await require('./db').query(
    `WITH m AS (${origem})
     SELECT grouping(item) AS g_item, grouping(passo) AS g_passo, item, passo, count(*) AS n, count(*) FILTER (WHERE erro) AS erros,
            avg(ms) AS media, percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95, max(ms) AS max
       FROM m GROUP BY GROUPING SETS ((), (item), (passo))`, [p.intervalo, p.passo]);
  const total = rows.find((r) => r.g_item === 1 && r.g_passo === 1);
  return {
    total: daConsulta(total),
    itens: rows.filter((r) => r.g_item === 0).map((r) => ({ item: r.item, ...daConsulta(r) })),
    serie: new Map(rows.filter((r) => r.g_item === 1 && r.g_passo === 0).map((r) => [Number(r.passo), daConsulta(r)])),
  };
}
const passoSql = (col) => `(floor(extract(epoch FROM ${col}) / $2::int) * $2::int)::bigint`;
const ORIGENS = {
  coleta: `SELECT coalesce(f.nome, s.fonte) AS item, ${passoSql('s.started_at')} AS passo, s.status = 'erro' AS erro,
                  extract(epoch FROM s.finished_at - s.started_at)::float8 * 1000 AS ms
             FROM sync_runs s LEFT JOIN fontes f ON f.slug = s.fonte
            WHERE s.started_at > now() - $1::interval AND s.finished_at IS NOT NULL AND s.status IN ('ok', 'erro')`,
  sites: `SELECT coalesce(f.nome, s.fonte) || CASE WHEN s.componente = 'site' THEN '' ELSE ' (' || s.componente || ')' END AS item,
                 ${passoSql('s.em')} AS passo, s.status IN ('fora', 'erro') AS erro, coalesce(s.ms, 0)::float8 AS ms
            FROM fonte_sondagens s LEFT JOIN fontes f ON f.slug = s.fonte WHERE s.em > now() - $1::interval`,
};

function nomeItem(componente, item) {
  if (componente !== 'ia') return item;
  if (item.startsWith('chat_')) return `Chat com agente: ${item.slice(5)}`;
  return NOMES_IA[item] || item;
}

/** Tudo o que a tela mostra, no período pedido (1h, 24h, 7d ou 30d). */
async function painel(periodo = '24h') {
  const chave = Object.hasOwn(PERIODOS, periodo) ? periodo : '24h';
  const p = PERIODOS[chave];
  await gravar();
  const db = require('./db');
  const [{ rows }, coleta, sites, { rows: [{ desde }] }, vitais, postgres] = await Promise.all([
    db.query(`SELECT componente, item, ${passoSql('em')} AS passo, sum(n) AS n, sum(erros) AS erros, sum(soma_ms) AS soma_ms, max(max_ms) AS max_ms,
                     ${COLS_FAIXA.map((c) => `sum(${c}) AS ${c}`).join(', ')}
                FROM desempenho_componentes WHERE em > now() - $1::interval GROUP BY 1, 2, 3`, [p.intervalo, p.passo]),
    lerTabela(ORIGENS.coleta, p),
    lerTabela(ORIGENS.sites, p),
    db.query('SELECT min(em) AS desde FROM desempenho_componentes'),
    require('./vitais').resumo(p),
    require('./postgres-saude').resumo(p),
  ]);
  const totais = new Map();
  const itens = new Map();
  const series = new Map();
  for (const l of rows) {
    const o = { n: num(l.n), erros: num(l.erros), soma_ms: num(l.soma_ms), max_ms: num(l.max_ms), faixas: COLS_FAIXA.map((c) => num(l[c])) };
    somar(totais, l.componente, {}, o);
    somar(itens, `${l.componente}|${l.item}`, { componente: l.componente, item: l.item }, o);
    somar(series, `${l.componente}|${l.passo}`, {}, o);
  }
  const agora = Math.floor(Date.now() / 1000 / p.passo) * p.passo;
  const qtd = Math.ceil({ '1h': 3600, '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400 }[chave] / p.passo) + 1;
  const passos = Array.from({ length: qtd }, (_, i) => agora - (qtd - 1 - i) * p.passo);
  const proprios = { coleta, sites };

  const componentes = Object.entries(COMPONENTES).map(([id, def]) => {
    const t = proprios[id];
    const total = t ? t.total : totais.has(id) ? resumir(totais.get(id)) : null;
    const lista = t ? t.itens : [...itens.values()].filter((r) => r.componente === id).map((r) => ({ item: r.item, ...resumir(r) }));
    const serie = passos.map((s) => {
      const m = t ? t.serie.get(s) : series.has(`${id}|${s}`) ? resumir(series.get(`${id}|${s}`)) : null;
      return { em: new Date(s * 1000), n: m ? m.n : 0, p95: m ? m.p95 : null };
    });
    return {
      id, ...def, ...(total || { n: 0, erros: 0, media: null, p95: null, max: null }), situacao: avaliar(def, total), serie,
      itens: lista.map((i) => ({ ...i, nome: nomeItem(id, i.item), situacao: avaliar(def, i) })).sort((a, b) => b.p95 - a.p95),
    };
  });
  // Latência geral (todas as telas) e as séries de memória, CPU, event loop e erros nos mesmos passos do gráfico.
  const telas = new Map();
  for (const l of rows) {
    if (!l.componente.startsWith('tela_')) continue;
    const o = { n: num(l.n), erros: num(l.erros), soma_ms: num(l.soma_ms), max_ms: num(l.max_ms), faixas: COLS_FAIXA.map((c) => num(l[c])) };
    somar(telas, 'total', {}, o);
    somar(telas, num(l.passo), {}, o);
  }
  const porPasso = new Map(vitais.site.map((v) => [Number(v.passo), v]));
  vitais.latencia = telas.has('total') ? resumir(telas.get('total')) : null;
  vitais.serie = passos.map((s) => ({ em: new Date(s * 1000), latencia: telas.has(s) ? percentil(telas.get(s)) : null, ...(porPasso.get(s) || {}) }));
  postgres.serie = passos.map((s) => ({ em: new Date(s * 1000), ...(postgres.serie.get(s) || {}) }));
  const peso = { critico: 0, atencao: 1 };
  return {
    periodo: chave, periodos: PERIODOS, desde, vitais, postgres,
    grupos: GRUPOS.map((g) => ({ ...g, componentes: componentes.filter((c) => c.grupo === g.id) })),
    atencao: componentes.filter((c) => c.situacao in peso).sort((a, b) => peso[a.situacao] - peso[b.situacao]),
  };
}

/** 840 -> "840 ms"; 2300 -> "2,3 s"; 200000 -> "3 min 20 s" */
function tempo(ms) {
  if (ms == null) return '—';
  if (ms < 1) return '< 1 ms';
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`;
  const s = Math.round(ms / 1000);
  const [h, m, r] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  if (h) return `${h} h${m ? ` ${m} min` : ''}`;
  return `${m} min${r ? ` ${r} s` : ''}`;
}

module.exports = { iniciar, registrar, registrarNavegador, medir, registrarRequisicao, medirConexao, nomeConsulta, gravar, limparAntigas, painel, percentil, avaliar, tempo, FAIXAS, COMPONENTES };
