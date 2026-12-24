'use strict';
const { Client } = require('pg');
const db = require('./db');
const config = require('./config');
const { CONECTORES } = require('./sources');
const aderencia = require('./aderencia');
const alertas = require('./alertas');
const plataformas = require('./plataformas');
const saude = require('./saude-fontes');
const diarios = require('./diarios');

const COLS = [
  'numero_controle_pncp', 'numero', 'processo', 'objeto', 'informacao_complementar', 'modalidade_id', 'modalidade',
  'modo_disputa', 'situacao', 'srp', 'orgao_cnpj', 'orgao_nome', 'esfera', 'unidade_nome', 'uf', 'municipio',
  'codigo_ibge', 'valor_estimado', 'data_publicacao', 'data_abertura', 'data_encerramento', 'link', 'link_origem', 'plataforma', 'raw',
  'numeros_ano', // derivado do número (diarios.numerosAno), para casar avisos de diário pelo índice
];

// O raw que vem da busca do portal do PNCP (caminho alternativo, src/sources/pncp.js) é somado ao que a API de
// consulta já gravou, para não perder campos que só ela traz (processo, amparo legal...).
const RAW_SET = `raw = CASE WHEN EXCLUDED.raw ? '_origem' AND jsonb_typeof(licitacoes.raw) = 'object'
                    THEN licitacoes.raw || EXCLUDED.raw ELSE COALESCE(EXCLUDED.raw, licitacoes.raw) END`;

// Só regrava o edital quando algo mudou. Antes, toda coleta regravava todos os editais recebidos (PNCP, Compras.gov,
// DOU... ~9 mil por hora em dez/2026): o banco recalculava os índices de busca de cada um e a aderência recalculava
// as notas de todos (o updated_at mudava). Edital igual ao gravado: nada acontece e o RETURNING não devolve linha.
const UPSERT_SQL = `
  INSERT INTO licitacoes (chave, fontes, ${COLS.join(', ')})
  VALUES ($1, $2::text[], ${COLS.map((_, i) => `$${i + 3}`).join(', ')})
  ON CONFLICT (chave) DO UPDATE SET
    fontes = ARRAY(SELECT DISTINCT unnest(licitacoes.fontes || EXCLUDED.fontes)),
    ${COLS.map((c) => (c === 'raw' ? RAW_SET : `${c} = COALESCE(EXCLUDED.${c}, licitacoes.${c})`)).join(',\n    ')},
    dispensa_eletronica = NULL, -- recalculada depois da coleta (src/dispensa-eletronica.js)
    updated_at = now()
  WHERE NOT (EXCLUDED.fontes <@ licitacoes.fontes)
     OR ${COLS.map((c) => (c === 'raw' ? `(${RAW_SET.replace(/^raw = /, '')}) IS DISTINCT FROM licitacoes.raw` : `COALESCE(EXCLUDED.${c}, licitacoes.${c}) IS DISTINCT FROM licitacoes.${c}`)).join('\n     OR ')}
  RETURNING (xmax = 0) AS inserted`;

// Edital que a fonte só mandou porque foi atualizado (so_atualizar, ex.: PNCP /contratacoes/atualizacao): corrige a
// situação (revogado, anulado, suspenso...) e as datas do edital que já está na base; não cria edital novo.
const ATUALIZAR_SQL = `
  UPDATE licitacoes SET situacao = coalesce($2, situacao), data_abertura = coalesce($3, data_abertura),
         data_encerramento = coalesce($4, data_encerramento),
         raw = CASE WHEN jsonb_typeof(raw) = 'object' AND jsonb_typeof($5::jsonb) = 'object' THEN raw || $5::jsonb ELSE coalesce($5::jsonb, raw) END,
         dispensa_eletronica = NULL, updated_at = now()
   WHERE chave = $1 AND (situacao IS DISTINCT FROM coalesce($2, situacao)
      OR data_abertura IS DISTINCT FROM coalesce($3, data_abertura) OR data_encerramento IS DISTINCT FROM coalesce($4, data_encerramento))`;

// Regras do tipo 'plataforma': marca registros cujo link de origem pertence ao domínio da plataforma.
function plataformaTagger(fontes) {
  const regras = fontes
    .filter((f) => f.tipo === 'plataforma' && f.ativo)
    .map((f) => ({ slug: f.slug, dominios: ((f.config && f.config.dominios) || []).map((d) => String(d).toLowerCase()) }));
  return (item) => {
    const url = String(item.link_origem || '').toLowerCase();
    let host = '';
    try { host = new URL(url).hostname; } catch { host = url; }
    for (const r of regras) {
      if (r.dominios.some((d) => host === d || host.endsWith(`.${d}`) || url.includes(d))) item.fontes.push(r.slug);
    }
    return item;
  };
}

async function upsertBatch(items) {
  let novos = 0;
  await db.tx(async (client) => {
    for (const it of items) {
      if (!it || !it.chave) continue;
      if (it.so_atualizar) {
        await client.query(ATUALIZAR_SQL, [it.chave, it.situacao ?? null, it.data_abertura ?? null, it.data_encerramento ?? null, JSON.stringify(it.raw ?? null)]);
        continue;
      }
      if (!it.plataforma) it.plataforma = plataformas.detectar(it);
      it.numeros_ano = diarios.numerosAno(it.numero);
      const vals = COLS.map((c) => (c === 'raw' ? JSON.stringify(it.raw ?? null) : it[c] ?? null));
      const fontes = it.fontes && it.fontes.length ? it.fontes : [it.fonte || 'desconhecida'];
      const { rows } = await client.query(UPSERT_SQL, [it.chave, fontes, ...vals]);
      if (rows[0] && rows[0].inserted) novos++;
    }
  });
  return novos;
}

const LOCK_ID = 774411; // advisory lock por fonte (LOCK_ID, fonte.id): a mesma fonte nunca roda duas vezes ao mesmo tempo
const CONCORRENCIA = 3; // fontes coletadas ao mesmo tempo, somando todas as sincronizações em andamento no processo

// Vagas de coleta compartilhadas: uma sincronização nova (de hora em hora, ou o botão "Sincronizar") que começa
// enquanto a anterior ainda coleta o PNCP não soma mais 3 coletas às que já estão rodando; espera vaga.
let vagas = CONCORRENCIA;
const esperando = [];
function pegarVaga() {
  if (vagas > 0) { vagas--; return Promise.resolve(); }
  return new Promise((r) => esperando.push(r));
}
function devolverVaga() {
  const proximo = esperando.shift();
  if (proximo) proximo(); else vagas++;
}
const ESGOTOU = Symbol('esgotou');

/**
 * Coleta uma fonte. Cada fonte tem a própria trava e o próprio limite de tempo: uma fonte lenta (ex.: PNCP,
 * que em dez/2026 levava horas) não segura as outras, e as próximas sincronizações coletam as demais fontes
 * enquanto ela continua. Devolve null se a fonte já está sendo coletada.
 */
async function coletarFonte(fonte, opcoes) {
  // Os cabeçalhos próprios da fonte (config.cabecalhos) valem para todos os pedidos do adaptador.
  const r = await require('./sources/http').comFonte(fonte, () => coletar(fonte, opcoes));
  // 4 falhas seguidas: a IA revisa o modelo de acesso da fonte (uma vez por série de falhas; src/revisao-acesso-ia.js).
  if (r) require('./revisao-acesso-ia').aposColeta(fonte).catch((e) => console.warn('[revisao-acesso-ia]', e.message));
  return r;
}

async function coletar(fonte, { tag, log }) {
  const conector = CONECTORES[fonte.tipo];
  // A trava fica numa conexão própria, fora do pool do site: a coleta do PNCP pode levar horas, e antes ela
  // segurava uma das 10 conexões que as páginas usam (com 2 sincronizações sobrepostas, até 6 ficavam presas).
  const trava = new Client(db.conexao);
  trava.on('error', () => {}); // queda da conexão da trava não derruba o app (a trava some junto com a conexão)
  await trava.connect();
  let travou = false;
  try {
    ({ rows: [{ ok: travou }] } = await trava.query('SELECT pg_try_advisory_lock($1, $2) AS ok', [LOCK_ID, fonte.id]));
    if (!travou) { log(`[sync] ${fonte.nome}: coleta anterior ainda em andamento; pulando.`); return null; }
    // Com a trava na mão, um "running" desta fonte é sobra de um servidor reiniciado.
    await db.query("UPDATE sync_runs SET status='interrompida', finished_at=now() WHERE fonte=$1 AND status='running'", [fonte.slug]);
    const { rows: [run] } = await db.query('INSERT INTO sync_runs (fonte) VALUES ($1) RETURNING id', [fonte.slug]);
    let recebidos = 0;
    let novos = 0;
    const info = {}; // o conector pode contar o caminho usado (ex.: PNCP pela API de consulta ou pela busca do portal)
    // Guarda as falhas parciais que o conector registra no log (ex.: um arquivo do dia que não baixou),
    // para a tela Fontes e o aviso de fonte com problema (src/saude-fontes.js).
    const falhas = [];
    const logFonte = (m) => { if (saude.FALHA_LOG.test(String(m))) falhas.push(String(m).trim()); log(m); };
    const prazoMin = config.sync.prazoFonteMinutos;
    const fim = Date.now() + prazoMin * 60000;
    log(`[sync] ${fonte.nome}: iniciando`);
    // Plataforma > Fontes: "Não trazer Dispensa e Inexigibilidade" (src/dispensa-inexig.js).
    const DI = require('./dispensa-inexig');
    const semDispensa = await DI.ligada().catch(() => false);
    let it = null;
    try {
      it = conector.fetchAll({ fonte, daysBack: config.sync.daysBack, maxPages: config.sync.maxPages, log: logFonte, info })[Symbol.asyncIterator]();
      for (;;) {
        let timer;
        const limite = new Promise((r) => { timer = setTimeout(() => r(ESGOTOU), Math.max(0, fim - Date.now())); });
        const passo = await Promise.race([it.next(), limite]).finally(() => clearTimeout(timer));
        if (passo === ESGOTOU) {
          it.return().catch(() => {}); // abandona a coleta (o que já chegou fica gravado)
          throw new Error(`tempo limite de ${prazoMin} min esgotado (${recebidos} recebidos foram gravados)`);
        }
        if (passo.done) break;
        const itens = passo.value.map((x) => tag({ ...x, fontes: [fonte.slug] }));
        recebidos += itens.length;
        // Diário Oficial: o aviso não vira licitação própria (duplicaria o edital da fonte original, que tem os
        // documentos); fica em avisos_diario para localizar o edital e apontar plataformas não mapeadas.
        novos += diarios.ehDiario(fonte) ? await diarios.guardar(itens, fonte.slug)
          : await upsertBatch(semDispensa ? itens.filter((x) => !DI.ehDispensaInexig(x)) : itens);
        await db.query('UPDATE sync_runs SET recebidos=$2, novos=$3, caminho=$4 WHERE id=$1', [run.id, recebidos, novos, info.caminho || null]);
      }
      recebidos += info.repetidos || 0; // avisos de edições de diário já lidas (src/sources/edicoes-lidas.js)
      await db.query("UPDATE sync_runs SET status='ok', finished_at=now(), recebidos=$2, novos=$3, mensagem=$4, caminho=$5 WHERE id=$1",
        [run.id, recebidos, novos, falhas.length ? falhas.slice(0, 5).join(' | ').slice(0, 1000) : null, info.caminho || null]);
      log(`[sync] ${fonte.nome}: ${recebidos} recebidos, ${novos} novos`);
    } catch (e) {
      await db.query("UPDATE sync_runs SET status='erro', finished_at=now(), recebidos=$2, novos=$3, mensagem=$4, caminho=$5 WHERE id=$1",
        [run.id, recebidos, novos, String(e.message || e).slice(0, 1000), info.caminho || null]);
      log(`[sync] ${fonte.nome}: ERRO ${e.message}`);
    }
    saude.limpar();
    return { recebidos, novos };
  } finally {
    if (travou) await trava.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_ID, fonte.id]).catch(() => {});
    await trava.end().catch(() => {});
  }
}

// Depois da coleta: liga os avisos dos diários, calcula a aderência dos editais novos e envia os alertas.
// Uma por vez; se pedirem de novo enquanto roda, roda mais uma vez no fim.
let posRodando = null;
let republicadosAte = null; // início da última marcação de republicados que deu certo (nulo = ainda não olhou a base inteira)
let posDeNovo = false;
async function posProcessar(log) {
  if (posRodando) { posDeNovo = true; return posRodando; }
  const fimTarefa = require('./desempenho').tarefa('pós-coleta (diários, aderência, alertas)');
  const { medir } = require('./componentes');
  const etapa = (nome, fn) => medir('pos_coleta', nome, fn);
  posRodando = (async () => {
    const resumo = {};
    do {
      posDeNovo = false;
      await etapa('Classificar dispensas eletrônicas', () => require('./dispensa-eletronica').preencher({ log })).catch((e) => log(`[dispensas] ${e.message}`));
      resumo.diarios = await etapa('Ligar avisos dos diários aos editais', () => diarios.casarPendentes({ log })).catch((e) => { log(`[diarios] ${e.message}`); return null; });
      // Edital republicado (mesmo órgão, processo e objeto): a base inteira na primeira rodada do processo, depois só o que mudou.
      const inicioRepublicados = new Date();
      resumo.republicados = await etapa('Marcar editais republicados', () => require('./situacao-edital').marcarRepublicados({ tudo: !republicadosAte, desde: republicadosAte, log }))
        .then((n) => { republicadosAte = inicioRepublicados; return n; }).catch((e) => { log(`[situacao] ${e.message}`); return null; });
      try {
        resumo.licitantes = await etapa('Classificar órgãos', () => require('./licitante').enriquecer({ log })).catch((e) => { log(`[licitante] ${e.message}`); return null; });
        // Sigla de órgãos novos ou ainda sem sigla, pela IA (até 200 por coleta; sem a chave da IA não faz nada).
        resumo.siglas = await etapa('Siglas dos órgãos', () => require('./siglas-ia').preencher({ log })).catch((e) => { log(`[siglas] ${e.message}`); return null; });
        resumo.aderencias = await etapa('Calcular as notas', () => aderencia.pontuar({ log }));
        resumo.alertas = await etapa('Enviar alertas', () => alertas.enviarAlertas({ log }));
        // Filtro por significado (src/semantica.js): vetores dos editais novos e editais parecidos com os acompanhados.
        resumo.semantica = await etapa('Filtro por significado', () => require('./semantica').rodar({ log })).catch((e) => { log(`[semantica] ${e.message}`); return null; });
        // Situação (revogado, anulado...) dos acompanhados e dos com nota 3+, conferida no PNCP (src/situacao-edital.js).
        resumo.situacao = await etapa('Conferir situação no PNCP', () => require('./situacao-edital').conferirRelevantes({ log })).catch((e) => { log(`[situacao] ${e.message}`); return null; });
      } catch (e) {
        log(`[sync] aderência/alertas falhou: ${e.message}`);
      }
    } while (posDeNovo);
    return resumo;
  })();
  try { return await posRodando; } finally { posRodando = null; fimTarefa(); }
}

// ------------------------------------------------------------------------------------------------
// Coleta num processo separado (src/coletor.js). Ligada na produção; COLETA_SEPARADA=0 desliga, =1 liga em
// qualquer ambiente. Se o processo da coleta cair, as coletas em andamento dão erro e o próximo pedido abre outro.
// ------------------------------------------------------------------------------------------------
const coletaSeparada = () => (process.env.COLETA_SEPARADA ? process.env.COLETA_SEPARADA === '1' : config.isProd);
let coletor = null;
const pedidos = new Map(); // id -> { resolve, reject, log }
let proximoId = 1;

function abrirColetor() {
  if (coletor) return coletor;
  const { fork } = require('child_process');
  const filho = fork(require('path').join(__dirname, 'coletor.js'), [], { stdio: 'inherit', env: process.env });
  filho.on('message', (m) => {
    const p = m && pedidos.get(m.id);
    if (!p) return;
    if ('log' in m) return p.log(m.log);
    pedidos.delete(m.id);
    if ('erro' in m) p.reject(new Error(m.erro)); else p.resolve(m.resultado);
  });
  const fim = (motivo) => {
    if (coletor !== filho) return;
    coletor = null;
    for (const [id, p] of pedidos) { pedidos.delete(id); p.reject(new Error(`processo da coleta parou (${motivo})`)); }
  };
  filho.on('exit', (code, sinal) => fim(sinal || `código ${code}`));
  filho.on('error', (e) => fim(e.message));
  coletor = filho;
  console.log(`[sync] processo da coleta aberto (pid ${filho.pid})`);
  return filho;
}

function coletarNoColetor(fonte, { log }) {
  return new Promise((resolve, reject) => {
    const id = proximoId++;
    pedidos.set(id, { resolve, reject, log });
    try { abrirColetor().send({ id, fonteId: fonte.id }); } catch (e) { pedidos.delete(id); reject(e); }
  });
}

/** Fecha o processo da coleta (testes; o próprio processo também fecha quando o site para). */
function fecharColetor() { if (coletor) { coletor.disconnect(); coletor = null; } }

const INICIO = new Date(); // quando este processo subiu

// agendada: rodada automática (de hora em hora). Só ela pula os diários que vêm falhando sempre (src/espera-falhas.js);
// o botão "Sincronizar", "Testar" e a revisão da IA tentam na hora.
async function runSync({ sources, agendada = false, log = console.log, semPos = false } = {}) {
  // Fila pela fonte que está há mais tempo sem coletar (nunca coletada primeiro). Antes era pela ordem de cadastro:
  // as fontes do fim (Cemig, Caixa, Licitar Digital) só rodavam ~50 min depois do início, e a cada reinício do app
  // (deploy) a fila recomeçava e elas ficavam horas sem coletar (04/12/2026).
  const { rows: todas } = await db.query(
    `SELECT f.* FROM fontes f
       LEFT JOIN LATERAL (SELECT max(s.started_at) AS ult FROM sync_runs s WHERE s.fonte = f.slug) u ON true
      ORDER BY u.ult NULLS FIRST, f.id`);
  const tag = plataformaTagger(todas);
  const filtro = sources && sources.length ? sources : config.sync.sources;
  let alvo = todas.filter((f) => f.ativo && CONECTORES[f.tipo] && (!filtro.length || filtro.includes(f.slug) || filtro.includes('todas')));
  if (agendada) {
    const pausadas = await require('./espera-falhas').emEspera(alvo, { desde: INICIO }).catch((e) => { log(`[sync] espera das fontes com falha: ${e.message}`); return new Map(); });
    for (const f of alvo) if (pausadas.has(f.slug)) log(`[sync] ${f.nome}: falhou nas últimas coletas; próxima tentativa depois de ${pausadas.get(f.slug).toISOString()}`);
    alvo = alvo.filter((f) => !pausadas.has(f.slug));
  }

  const resumo = {};
  const fila = [...alvo];
  const trabalhador = async () => {
    for (let f = fila.shift(); f; f = fila.shift()) {
      await pegarVaga();
      const fim = require('./desempenho').tarefa(`coleta ${f.slug}`);
      const coletar = coletaSeparada() ? coletarNoColetor(f, { log }) : coletarFonte(f, { tag, log });
      const r = await coletar.catch((e) => { log(`[sync] ${f.nome}: ERRO ${e.message}`); return null; })
        .finally(() => { fim(); devolverVaga(); });
      resumo[f.slug] = r || { pulada: true };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCORRENCIA, fila.length) }, trabalhador));
  // B2: quando a coleta é só para o aviso de fonte sumir (semPos), não rodar a pós-coleta aqui. Ela inclui o
  // envio de alertas por WhatsApp, e este runSync pode estar no processo coletor (sem WhatsApp conectado), onde
  // os alertas seriam perdidos. A pós-coleta normal roda no processo do site na próxima sincronização.
  if (semPos) { /* pós-coleta fica para a sincronização normal do site */ }
  else if (Object.values(resumo).some((r) => !r.pulada)) Object.assign(resumo, await posProcessar(log));
  else resumo.skipped = true;
  return resumo;
}

// Ao subir: coletas "running" que ninguém está fazendo (servidor reiniciado no meio) viram "interrompida".
async function limparOrfas() {
  const { rows } = await db.query("SELECT DISTINCT f.id, f.slug FROM fontes f JOIN sync_runs s ON s.fonte = f.slug AND s.status = 'running'");
  const c = await db.pool.connect();
  try {
    for (const f of rows) {
      const { rows: [{ ok }] } = await c.query('SELECT pg_try_advisory_lock($1, $2) AS ok', [LOCK_ID, f.id]);
      if (!ok) continue; // outro processo está coletando de verdade
      await c.query("UPDATE sync_runs SET status='interrompida', finished_at=now() WHERE fonte=$1 AND status='running'", [f.slug]);
      await c.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_ID, f.id]);
    }
  } finally { c.release(); }
}

function startScheduler() {
  limparOrfas().catch((e) => console.error('[sync] limpar coletas interrompidas:', e.message));
  // Notas: se a regra ou o perfil mudou (deploy novo), refaz já, sem esperar a primeira rodada de coleta.
  setTimeout(() => aderencia.aoIniciar().catch((e) => console.error('[aderencia] ao iniciar:', e.message)), 5_000);
  setTimeout(() => require('./dispensa-eletronica').preencher().catch((e) => console.error('[dispensas]', e.message)), 60_000);
  const min = config.sync.intervalMinutes;
  if (!min || min <= 0) return;
  const tick = () => runSync({ agendada: true }).catch((e) => console.error('[sync] falha:', e));
  setTimeout(tick, 15_000); // primeira execução logo após subir
  setInterval(tick, min * 60_000);
  console.log(`[sync] sincronização automática a cada ${min} min`);
}

module.exports = { fecharColetor, coletarFonte, limparOrfas, runSync, upsertBatch, startScheduler, plataformaTagger };
