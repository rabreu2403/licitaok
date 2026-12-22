'use strict';
/**
 * Edições de diário já lidas (tabela diario_edicoes), para não ler o mesmo PDF de novo a cada coleta.
 *
 * Por quê (dez/2026): a coleta roda de hora em hora e cobre 3 dias, então cada edição era baixada e lida umas 70
 * vezes. O diário de AL levava 15 minutos por coleta para achar as mesmas matérias.
 *
 *  - Lida há pouco (HORAS_HOJE para a edição do dia, HORAS_ANTIGA para as outras): nem baixa.
 *  - Depois disso baixa e compara a impressão digital (SHA-256) do arquivo: igual, não lê de novo.
 *  - Só conta como lida depois que os avisos dela foram gravados; falha no meio faz ler tudo outra vez.
 *  - Mudou o jeito de separar os avisos? Aumente VERSAO_LEITURA e as edições da janela são lidas de novo.
 *  - Os avisos de uma edição pulada continuam contando como recebidos (info.repetidos), para o aviso de "fonte sem
 *    licitações" (src/saude-fontes.js) seguir com a mesma conta.
 */
const crypto = require('crypto');
const db = { query: (...a) => require('../db').query(...a) };

const VERSAO_LEITURA = 1;
const HORAS_HOJE = 3;
const HORAS_ANTIGA = 12;
const DIAS_GUARDADOS = 30;

const digital = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Memória das edições de uma fonte numa coleta. info: o objeto da coleta (sync.js), que soma os repetidos. */
function criar(fonte, info = {}) {
  const palavras = ((fonte.config && fonte.config.palavras) || []).join('|');
  const chaveDe = (dia, ed) => crypto.createHash('sha256').update([VERSAO_LEITURA, dia, ed.url || '', ed.rotulo || '', palavras].join('\n')).digest('hex');
  const somar = (r) => { info.repetidos = (info.repetidos || 0) + r.avisos; return true; };
  const vistas = new Map();
  return {
    aceitos: 0, // avisos de licitação do último lote (quem preenche é doe.js)
    /** Lida há pouco: não precisa baixar. */
    async recente(dia, ed, hoje) {
      const { rows: [r] } = await db.query(
        'SELECT digital, avisos, conferida_em > now() - make_interval(hours => $3) AS recente FROM diario_edicoes WHERE fonte = $1 AND chave = $2',
        [fonte.slug, chaveDe(dia, ed), dia === hoje ? HORAS_HOJE : HORAS_ANTIGA]);
      vistas.set(ed, r || null);
      return !!(r && r.recente) && somar(r);
    },
    /** Baixada de novo: é o mesmo arquivo? */
    async igual(dia, ed, buf) {
      const r = vistas.get(ed);
      if (!r || r.digital !== digital(buf)) return false;
      await db.query('UPDATE diario_edicoes SET conferida_em = now() WHERE fonte = $1 AND chave = $2', [fonte.slug, chaveDe(dia, ed)]);
      return somar(r);
    },
    async registrar(dia, ed, impressao, avisos) {
      await db.query(
        `INSERT INTO diario_edicoes (fonte, chave, dia, digital, avisos) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (fonte, chave) DO UPDATE SET digital = EXCLUDED.digital, avisos = EXCLUDED.avisos, lida_em = now(), conferida_em = now()`,
        [fonte.slug, chaveDe(dia, ed), dia, impressao, avisos]);
    },
  };
}

const limpar = () => db.query(`DELETE FROM diario_edicoes WHERE conferida_em < now() - interval '${DIAS_GUARDADOS} days'`);

module.exports = { criar, digital, limpar, HORAS_HOJE, HORAS_ANTIGA };
