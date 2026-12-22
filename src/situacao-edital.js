'use strict';
/**
 * Situação do edital na fonte: revogado, anulado, cancelado, suspenso ou republicado (pedido do Roberto, 2026-12-21).
 *
 * - A situação vem da fonte (PNCP: situacaoCompraNome). O PNCP só mandava a situação na primeira coleta: um edital
 *   revogado depois disso ficava "Divulgada no PNCP" para sempre. Agora a coleta do PNCP também lê as contratações
 *   ATUALIZADAS nos últimos dias (src/sources/pncp.js) e corrige a situação dos editais que já estão na base.
 * - Republicação: o órgão publica outro edital com o mesmo processo e o mesmo objeto (ex.: Fiotec, SAP, 21/12/2026:
 *   10147060 e 10147060-1). O PNCP não marca o primeiro como revogado; o LicitaOK marca (licitacoes.republicada_por).
 * - Revogado, anulado, cancelado e republicado saem de "Só propostas abertas" (não há mais disputa por eles).
 *   Acompanhados continuam no Acompanhamento, com o selo vermelho.
 */
const db = require('./db');

const SEM_DISPUTA_RE = /revogad|anulad|cancelad/i;
const SEM_DISPUTA_SQL_RE = 'revogad|anulad|cancelad';
const SUSPENSA_RE = /suspens/i;

/** Condição SQL: edital revogado, anulado, cancelado ou republicado. */
const semDisputaSql = (a = 'l') => `(coalesce(${a}.situacao, '') ~* '${SEM_DISPUTA_SQL_RE}' OR ${a}.republicada_por IS NOT NULL)`;

/** "Só propostas abertas": prazo não venceu e o edital não foi revogado, anulado, cancelado nem republicado. */
const abertaSql = (a = 'l') => `((${a}.data_encerramento IS NULL OR ${a}.data_encerramento >= now()) AND NOT ${semDisputaSql(a)})`;

/** Selo da situação para as listas: null quando a situação é a normal (divulgado, recebendo propostas...). */
function selo(l) {
  if (!l) return null;
  const s = String(l.situacao || '').trim();
  if (SEM_DISPUTA_RE.test(s)) return { txt: s.replace(/^./, (c) => c.toUpperCase()), cls: 'danger', titulo: 'Situação do edital na fonte' };
  if (l.republicada_por) return { txt: 'Republicado', cls: 'danger', titulo: 'O órgão publicou outro edital com o mesmo processo e objeto', id: l.republicada_por };
  if (SUSPENSA_RE.test(s)) return { txt: s.replace(/^./, (c) => c.toUpperCase()), cls: 'warn', titulo: 'Situação do edital na fonte' };
  return null;
}

// Republicação: mesmo órgão e mesmo objeto (início, sem caixa), e o mesmo processo (só os dígitos: "1075874-8" =
// "1075874.8") ou o mesmo número com outro sufixo ("10147060/2026" e "10147060-1/2026", "79/2026" e "79R/2026"; o
// edital que vem pela busca do PNCP não traz o processo). O mais novo substitui o mais antigo. Regras medidas na
// produção em 21/12/2026 (sem elas, 1.024 marcados, muitos errados; com elas, ~300):
//  - no máximo 3 editais no grupo: credenciamentos e inexigibilidades soltam dezenas de contratações por processo;
//  - sem Inexigibilidade (9) e Credenciamento (12), e objeto com 40+ letras ("material de consumo" se repete à toa);
//  - processo de verdade (4+ dígitos, não "0/2026"); número com o ano (79/2025 e 79/2026 são compras diferentes);
//  - os dois na mesma fonte: o mesmo edital no PNCP e na BBMNET não é republicação, é o mesmo edital.
const DIG = (c) => `regexp_replace(${c}, '\\D', '', 'g')`;
const OBJ = (c) => `lower(left(regexp_replace(${c}, '\\s+', ' ', 'g'), 150))`;
const PROC = (a) => `CASE WHEN length(${DIG(`${a}.processo`)}) >= 4 AND ${DIG(`${a}.processo`)} !~ '^0+(20[0-9]{2})?$' THEN ${DIG(`${a}.processo`)} END`;
// Número: o primeiro grupo de dígitos que não é um ano ("DL/2026.3056-FMS/2026" -> 3056), mais o ano depois da barra.
const NUM_RE = "(?:^|\\D)(?!(?:19|20)\\d{2}(?:\\D|$))(\\d+)";
const NUM = (a) => `CASE WHEN substring(${a}.numero from '${NUM_RE}') !~ '^0*$' AND substring(${a}.numero from '/((19|20)[0-9]{2})') IS NOT NULL
      THEN ltrim(substring(${a}.numero from '${NUM_RE}'), '0') || '/' || substring(${a}.numero from '/((19|20)[0-9]{2})') END`;

/**
 * Marca os editais republicados. Sem `tudo`, só olha os órgãos com edital gravado ou mudado nos últimos 2 dias (a
 * coleta chama a cada rodada); com `tudo`, a base inteira (primeira rodada do processo). Devolve quantos marcou.
 */
async function marcarRepublicados({ tudo = false, log = () => {} } = {}) {
  const recente = tudo ? '' : `AND l.orgao_cnpj IN (SELECT DISTINCT r.orgao_cnpj FROM licitacoes r WHERE r.updated_at >= now() - interval '2 days')`;
  const { rowCount } = await db.query(
    `WITH c AS (
       SELECT l.id, l.orgao_cnpj AS o, ${PROC('l')} AS p, ${NUM('l')} AS nb, ${OBJ('l.objeto')} AS ob, l.data_publicacao,
              l.fontes, l.situacao, l.oculta, l.republicada_por
         FROM licitacoes l
        WHERE l.objeto IS NOT NULL AND l.orgao_cnpj IS NOT NULL AND l.data_publicacao IS NOT NULL
          AND coalesce(l.modalidade_id, 0) NOT IN (9, 12) AND length(regexp_replace(l.objeto, '\\s+', ' ', 'g')) >= 40 ${recente}),
     gp AS (SELECT o, ob, p FROM c WHERE p IS NOT NULL GROUP BY 1, 2, 3 HAVING count(*) BETWEEN 2 AND 3),
     gn AS (SELECT o, ob, nb FROM c WHERE nb IS NOT NULL GROUP BY 1, 2, 3 HAVING count(*) BETWEEN 2 AND 3),
     par AS (
       SELECT v.id AS vid, n.id AS nid FROM gp JOIN c v ON (v.o, v.ob, v.p) = (gp.o, gp.ob, gp.p) JOIN c n ON (n.o, n.ob, n.p) = (gp.o, gp.ob, gp.p)
       UNION
       SELECT v.id, n.id FROM gn JOIN c v ON (v.o, v.ob, v.nb) = (gn.o, gn.ob, gn.nb) JOIN c n ON (n.o, n.ob, n.nb) = (gn.o, gn.ob, gn.nb)),
     x AS (
       SELECT DISTINCT ON (v.id) v.id, n.id AS novo
         FROM par JOIN c v ON v.id = par.vid JOIN c n ON n.id = par.nid
        WHERE n.id <> v.id AND v.data_publicacao < n.data_publicacao AND v.fontes && n.fontes AND NOT n.oculta
          AND NOT coalesce(n.situacao, '') ~* '${SEM_DISPUTA_SQL_RE}' AND v.republicada_por IS NULL
        ORDER BY v.id, n.data_publicacao DESC)
     UPDATE licitacoes l SET republicada_por = x.novo FROM x WHERE l.id = x.id`);
  if (rowCount) log(`[situacao] ${rowCount} edital(is) marcado(s) como republicado(s)`);
  return rowCount;
}

// ------------------------------------------------------------------------------------------------
// Conferência dos editais que importam: os acompanhados (fora "Descartada") e os com nota 3+ de algum CNPJ, ainda
// abertos, vindos do PNCP. Cada um é lido de novo na API de consulta (um por vez, devagar: o PNCP devolve 429 se
// apertar), no máximo a cada CONFERIR_HORAS. Cobre o que a leitura das atualizadas não pega (ex.: revogado antes do
// LicitaOK ler as atualizadas, ou numa hora em que o PNCP estava fora).
const CONFERIR_HORAS = 6;
const CONFERIR_MAX = 40;
const CONFERIR_PAUSA_MS = 1500;

async function conferirRelevantes({ log = () => {}, getJson = require('./sources/http').getJson, pausa = CONFERIR_PAUSA_MS } = {}) {
  const { rows } = await db.query(
    `SELECT l.id, l.link, l.situacao FROM licitacoes l
      WHERE 'pncp' = ANY(l.fontes) AND l.link ~ 'pncp\\.gov\\.br/app/editais/[0-9]+/[0-9]+/[0-9]+'
        AND ${abertaSql('l')}
        AND (l.situacao_conferida_em IS NULL OR l.situacao_conferida_em < now() - interval '${CONFERIR_HORAS} hours')
        AND (EXISTS (SELECT 1 FROM favoritos f WHERE f.licitacao_id = l.id AND f.status <> 'descartada')
          OR EXISTS (SELECT 1 FROM aderencias a WHERE a.licitacao_id = l.id AND a.nota >= 3))
      ORDER BY l.situacao_conferida_em NULLS FIRST, l.id LIMIT ${CONFERIR_MAX}`);
  let mudou = 0;
  for (const [i, l] of rows.entries()) {
    const [, cnpj, ano, seq] = l.link.match(/editais\/(\d+)\/(\d+)\/(\d+)/);
    let d;
    try {
      if (i && pausa) await new Promise((r) => setTimeout(r, pausa));
      d = await getJson(`https://pncp.gov.br/api/consulta/v1/orgaos/${cnpj}/compras/${ano}/${seq}`, { timeoutMs: 30_000, retries: 0 });
    } catch (e) {
      log(`[situacao] conferir edital ${l.id}: ${e.message}`);
      if (/429|limite/i.test(e.message)) break; // PNCP pediu calma: o resto fica para a próxima rodada
      continue;
    }
    const nova = d && d.situacaoCompraNome;
    await db.query(
      `UPDATE licitacoes SET situacao_conferida_em = now(), dispensa_eletronica = NULL, situacao = coalesce($2, situacao),
              data_encerramento = coalesce($3::timestamptz, data_encerramento), data_abertura = coalesce($4::timestamptz, data_abertura)
        WHERE id = $1`,
      [l.id, nova || null, (d && d.dataEncerramentoProposta) || null, (d && d.dataAberturaProposta) || null]);
    if (nova && nova !== l.situacao) { mudou++; log(`[situacao] edital ${l.id}: ${l.situacao || '—'} → ${nova}`); }
  }
  return { conferidos: rows.length, mudou };
}

module.exports = { SEM_DISPUTA_RE, semDisputaSql, abertaSql, selo, marcarRepublicados, conferirRelevantes };
