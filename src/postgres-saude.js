'use strict';
/**
 * Saúde do Postgres (Plataforma > Desempenho), pelas estatísticas que o próprio banco mantém. Uma leitura leve por
 * minuto: conexões, consultas esperando trava, consulta mais demorada e, pela diferença desde a leitura anterior,
 * transações, uso do cache, deadlocks e arquivos temporários. Grava em desempenho_postgres (35 dias).
 *
 * Não usa a extensão pg_stat_statements: o tempo de cada consulta já é medido no app (src/componentes.js).
 */
const db = { query: (...a) => require('./db').query(...a) };

const LIMITES = { conexoes_pct: 80, consulta_s: 600, cache_pct: 90 };
let anterior = null;
let janela = []; // últimos minutos, para os alertas

const LER_SQL = `
  SELECT d.xact_commit::float8 AS commits, d.xact_rollback::float8 AS desfeitas, d.blks_hit::float8 AS cache, d.blks_read::float8 AS disco,
         d.deadlocks::float8 AS deadlocks, d.temp_bytes::float8 AS temp, a.*,
         current_setting('max_connections')::int AS maximo
    FROM pg_stat_database d, LATERAL (
      SELECT count(*)::int AS conexoes, count(*) FILTER (WHERE state = 'active')::int AS ativas,
             count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS esperando,
             coalesce(max(extract(epoch FROM now() - query_start)) FILTER (WHERE state = 'active' AND pid <> pg_backend_pid()
               AND application_name <> 'pg_dump'), 0)::float8 AS mais_longa_s
        FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend') a
   WHERE d.datname = current_database()`;

/** Diferença entre duas leituras. Contador menor que antes = banco reiniciado: não há como comparar. */
function diferenca(antes, agora) {
  const out = {};
  for (const c of ['commits', 'desfeitas', 'cache', 'disco', 'deadlocks', 'temp']) {
    if (!antes || agora[c] < antes[c]) return null;
    out[c] = agora[c] - antes[c];
  }
  return out;
}

function avaliar(lista) {
  const out = [];
  const tres = lista.slice(-3);
  if (tres.length < 3) return out;
  const u = tres[2];
  if (tres.every((x) => x.conexoes >= (x.maximo * LIMITES.conexoes_pct) / 100)) out.push({ tipo: 'pg_conexoes', nivel: 'critico', detalhe: `${u.conexoes} de ${u.maximo} conexões do Postgres em uso.` });
  if (tres.every((x) => x.esperando > 0)) out.push({ tipo: 'pg_travas', nivel: 'atencao', detalhe: `${u.esperando} consulta(s) esperando outra liberar a mesma linha ou tabela há 3 minutos.` });
  if (u.mais_longa_s >= LIMITES.consulta_s) out.push({ tipo: 'pg_consulta', nivel: 'atencao', detalhe: `Uma consulta está rodando há ${Math.round(u.mais_longa_s / 60)} minutos.` });
  if (u.dif && u.dif.deadlocks > 0) out.push({ tipo: 'pg_deadlock', nivel: 'atencao', detalhe: `${u.dif.deadlocks} deadlock(s) no último minuto: o Postgres cancelou uma das transações.` });
  return out;
}

/** Lê, grava e devolve as condições de alerta. Chamado a cada minuto por src/vitais.js. */
async function amostrar() {
  const { rows: [l] } = await db.query(LER_SQL);
  if (!l) return [];
  const dif = diferenca(anterior, l);
  anterior = l;
  janela.push({ ...l, dif });
  janela = janela.slice(-3);
  const d = dif || {};
  await db.query(
    `INSERT INTO desempenho_postgres (conexoes, maximo, ativas, esperando, mais_longa_s, transacoes, desfeitas, blocos_cache, blocos_disco, deadlocks, temp_bytes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [l.conexoes, l.maximo, l.ativas, l.esperando, l.mais_longa_s, dif ? d.commits + d.desfeitas : null, d.desfeitas, d.cache, d.disco, d.deadlocks, d.temp]);
  return avaliar(janela);
}

const SOMAS = `count(*)::int AS minutos, max(conexoes)::int AS conexoes, max(maximo)::int AS maximo, max(ativas)::int AS ativas, max(esperando)::int AS esperando,
  max(mais_longa_s)::float8 AS mais_longa_s, sum(transacoes)::float8 AS transacoes, sum(desfeitas)::float8 AS desfeitas,
  CASE WHEN sum(blocos_cache + blocos_disco) > 0 THEN 100.0 * sum(blocos_cache) / sum(blocos_cache + blocos_disco) END::float8 AS cache_pct,
  sum(deadlocks)::int AS deadlocks, sum(temp_bytes)::float8 AS temp_bytes`;

async function resumo(p) {
  const [{ rows: [total] }, { rows: serie }, { rows: tabelas }] = await Promise.all([
    db.query(`SELECT ${SOMAS} FROM desempenho_postgres WHERE em > now() - $1::interval`, [p.intervalo]),
    db.query(`SELECT (floor(extract(epoch FROM em) / $2::int) * $2::int)::bigint AS passo, ${SOMAS} FROM desempenho_postgres WHERE em > now() - $1::interval GROUP BY 1`, [p.intervalo, p.passo]),
    db.query(`SELECT relname AS tabela, pg_total_relation_size(relid)::float8 AS bytes, n_live_tup::float8 AS linhas, n_dead_tup::float8 AS mortas,
                     seq_scan::float8 AS inteiras, coalesce(seq_tup_read / nullif(seq_scan, 0), 0)::float8 AS lidas_por_vez, coalesce(idx_scan, 0)::float8 AS por_indice,
                     greatest(last_autovacuum, last_vacuum) AS limpeza
                FROM pg_stat_user_tables WHERE schemaname = 'public' ORDER BY seq_tup_read DESC NULLS LAST LIMIT 15`),
  ]);
  return {
    total, serie: new Map(serie.map((s) => [Number(s.passo), s])), limites: LIMITES,
    tabelas: tabelas.map((t) => ({ ...t, notas: notas(t) })),
  };
}

/** O que chama atenção numa tabela (contadores desde a última vez que o banco zerou as estatísticas). */
function notas(t) {
  const out = [];
  if (t.lidas_por_vez >= 10_000 && t.inteiras >= 100) out.push('lida inteira com frequência');
  if (t.mortas >= 1000 && t.mortas > t.linhas * 0.2) out.push('muitas linhas mortas');
  return out;
}

module.exports = { amostrar, avaliar, diferenca, notas, resumo, LIMITES };
