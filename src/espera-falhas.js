'use strict';
/**
 * Diário Oficial que falha sempre é tentado menos vezes.
 *
 * Por quê (24/12/2026): seis diários (CE, BA, PB, Fortaleza, Teresina e João Pessoa) falhavam em todas as coletas, de
 * hora em hora. O da Bahia segurava uma das 3 vagas de coleta por 4 a 9 minutos a cada rodada, só esperando o site.
 *
 * Regra, pelo número de falhas seguidas (coletas interrompidas não contam):
 *   até 3: toda rodada | 4 a 7: a cada 3 h | 8 a 11: a cada 6 h | 12 ou mais: a cada 12 h
 * Uma coleta que dá certo zera a conta. Como cada coleta cobre os últimos dias (SYNC_DAYS_BACK, 3 por padrão), o diário
 * que volta a funcionar não perde edição. Vale só para diários (tipo 'doe'): as fontes de editais seguem de hora em hora.
 */
const db = { query: (...a) => require('./db').query(...a) };

const HORA = 3600 * 1000;
const DEGRAUS = [[12, 12], [8, 6], [4, 3]]; // [a partir de N falhas, horas de espera]

/** Coletas seguidas com erro, da mais nova para a mais antiga (ignora as interrompidas e as em andamento). */
function falhasSeguidas(runs) {
  let n = 0;
  for (const r of runs || []) {
    if (r.status === 'erro') n++;
    else if (r.status === 'ok') break;
  }
  return n;
}

function horasDeEspera(fonte, falhas) {
  if (!fonte || fonte.tipo !== 'doe') return 0;
  const d = DEGRAUS.find(([min]) => falhas >= min);
  return d ? d[1] : 0;
}

/** Quando a fonte pode ser tentada de novo, ou null se já pode. `runs`: da mais nova para a mais antiga. */
function proximaTentativa(fonte, runs, agora = Date.now()) {
  const espera = horasDeEspera(fonte, falhasSeguidas(runs));
  if (!espera) return null;
  const ultima = runs.find((r) => r.status === 'erro');
  // Folga de 10 min: a rodada das 12:00 não deixa para as 13:00 quem falhou às 09:03.
  const em = new Date(ultima.started_at).getTime() + espera * HORA - 10 * 60000;
  return em > agora ? new Date(em) : null;
}

/**
 * Fontes a pular nesta rodada: Map(slug -> quando tentar). `desde`: início do processo; quem ainda não foi tentado depois
 * dele não espera, porque uma versão nova do app pode ter corrigido o problema.
 */
async function emEspera(fontes, { desde = null, agora = Date.now() } = {}) {
  const slugs = fontes.filter((f) => f.tipo === 'doe').map((f) => f.slug);
  const out = new Map();
  if (!slugs.length) return out;
  const { rows } = await db.query(
    `SELECT s.fonte, r.status, r.started_at FROM unnest($1::text[]) AS s(fonte)
      CROSS JOIN LATERAL (SELECT id, status, started_at FROM sync_runs WHERE fonte = s.fonte ORDER BY id DESC LIMIT 15) r
      ORDER BY s.fonte, r.id DESC`, [slugs]);
  for (const f of fontes) {
    const runs = rows.filter((r) => r.fonte === f.slug);
    const ultima = runs.find((r) => r.status === 'erro');
    if (!ultima || (desde && new Date(ultima.started_at) < desde)) continue;
    const em = proximaTentativa(f, runs, agora);
    if (em) out.set(f.slug, em);
  }
  return out;
}

module.exports = { falhasSeguidas, horasDeEspera, proximaTentativa, emEspera };
