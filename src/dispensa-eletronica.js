'use strict';
/**
 * Guarda em licitacoes.dispensa_eletronica se a Dispensa (modalidade 8) é a eletrônica.
 *
 * Por quê (dez/2026): a regra olha o raw (JSON guardado à parte pelo Postgres). Na lista com todos os editais abertos
 * isso abria ~56 mil raws por consulta: 1 s, contra 0,27 s sem eles.
 *
 * Vazio = ainda não calculado: as consultas aplicam a regra na hora (dispensaEletronicaSql, src/sources/modalidades.js),
 * então o resultado é sempre o mesmo. Quem muda um campo que entra na regra (modalidade, modo_disputa, plataforma, link_origem,
 * data_encerramento, raw) deixa a coluna vazia, e preencher() roda depois de cada coleta. Se a regra mudar, uma
 * migração deve esvaziar a coluna.
 */
const db = require('./db');
const { regraDispensaEletronicaSql } = require('./sources/modalidades');

const LOTE = 1000;
let rodando = null;

async function executar(log) {
  let total = 0;
  for (;;) {
    const { rowCount } = await db.query(
      `UPDATE licitacoes l SET dispensa_eletronica = ${regraDispensaEletronicaSql('l')}
        WHERE l.id IN (SELECT id FROM licitacoes WHERE modalidade_id = 8 AND dispensa_eletronica IS NULL ORDER BY id LIMIT ${LOTE})`);
    total += rowCount;
    if (rowCount < LOTE) break;
    await new Promise((r) => setTimeout(r, 200)); // na primeira vez são ~43 mil: deixa espaço para o site
  }
  if (total) log(`[dispensas] ${total} dispensa(s) classificada(s)`);
  return total;
}

function preencher({ log = console.log } = {}) {
  rodando = rodando || executar(log).finally(() => { rodando = null; });
  return rodando;
}

module.exports = { preencher };
