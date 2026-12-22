'use strict';
// Tabela de modalidades do PNCP (Lei 14.133/2021).
const MODALIDADES = {
  1: 'Leilão - Eletrônico',
  2: 'Diálogo Competitivo',
  3: 'Concurso',
  4: 'Concorrência - Eletrônica',
  5: 'Concorrência - Presencial',
  6: 'Pregão - Eletrônico',
  7: 'Pregão - Presencial',
  8: 'Dispensa de Licitação',
  9: 'Inexigibilidade',
  10: 'Manifestação de Interesse',
  11: 'Pré-qualificação',
  12: 'Credenciamento',
  13: 'Leilão - Presencial',
};
const UFS = ['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'];

// Código do PNCP a partir do nome da modalidade ("Dispensa", "Pregão - Eletrônico", "PREGAO ELETRONICO"...).
// Só nomes conhecidos; qualquer outro devolve null.
const chave = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]+/g, '');
const POR_NOME = new Map(Object.entries(MODALIDADES).map(([id, nome]) => [chave(nome), Number(id)]));
for (const [nome, id] of [['Dispensa', 8], ['Dispensa Eletrônica', 8], ['Inexigibilidade de Licitação', 9],
  ['Pregão Eletrônico', 6], ['Pregão Presencial', 7], ['Concorrência Eletrônica', 4], ['Concorrência Presencial', 5],
  ['Leilão Eletrônico', 1], ['Leilão Presencial', 13]]) POR_NOME.set(chave(nome), id);
function modalidadePorNome(nome) {
  return POR_NOME.get(chave(nome)) || null;
}

/**
 * Dispensa Eletrônica (Roberto, dez/2026): no PNCP ela é só "Dispensa" (código 8), mas o licitante quer separar a
 * dispensa disputada numa plataforma eletrônica (a Fiotec, pela BLL Compras) da contratação direta sem disputa.
 * Não existe código no PNCP para ela, então o LicitaOK usa o código próprio '8E' no perfil e nos filtros. As duas
 * opções não se sobrepõem: '8' = Dispensa sem sinal de disputa eletrônica, '8E' = Dispensa Eletrônica.
 * É eletrônica a dispensa que tem um destes sinais: modo de disputa "Dispensa com disputa", nome com "eletrônica",
 * instrumento "Aviso de Contratação Direta" (código 2 do PNCP, o da dispensa com disputa), prazo de propostas
 * ou plataforma privada de disputa (BLL, BNC, Licitanet...: nelas a dispensa sempre é disputada).
 * Compras.gov.br sozinho não basta: ele também publica as contratações diretas sem disputa.
 */
const DISPENSA_ELETRONICA = '8E';
const ROTULO_DISPENSA_ELETRONICA = 'Dispensa Eletrônica';
const PLATAFORMAS_DISPUTA = ['BLL Compras', 'BNC', 'Licitanet', 'Licitar Digital', 'Portal de Compras Públicas', 'BBMNET',
  'Licitações-e (Banco do Brasil)', 'ComprasBR', 'Portal de Compras da Cemig'];
const LINK_DISPUTA = 'bllcompras|bll\\.org|bnccompras|bnc\\.org|licitanet|licitardigital|portaldecompraspublicas|bbmnet|licitacoes-e|comprasbr|licitamaisbrasil|ammlicita';
const LINK_DISPUTA_RE = new RegExp(LINK_DISPUTA, 'i');

// Modalidades do perfil e dos filtros: as do PNCP mais a Dispensa Eletrônica (logo depois da Dispensa).
const MODALIDADES_FILTRO = { ...MODALIDADES, [DISPENSA_ELETRONICA]: ROTULO_DISPENSA_ELETRONICA };
const LISTA_FILTRO = Object.entries(MODALIDADES)
  .flatMap(([k, v]) => (k === '8' ? [[k, v], [DISPENSA_ELETRONICA, ROTULO_DISPENSA_ELETRONICA]] : [[k, v]]));

/** Linha do banco (ou objeto da coleta) é Dispensa Eletrônica? Mesma regra de dispensaEletronicaSql. */
function ehDispensaEletronica(l) {
  if (!l || Number(l.modalidade_id) !== 8) return false;
  const raw = l.raw && typeof l.raw === 'object' ? l.raw : {};
  const link = l.link_origem || raw.linkSistemaOrigem || '';
  return /disputa/i.test(l.modo_disputa || '') || /eletr/i.test(l.modalidade || '')
    || String(raw.tipoInstrumentoConvocatorioCodigo ?? '') === '2' || !!l.data_encerramento
    || PLATAFORMAS_DISPUTA.includes(l.plataforma) || LINK_DISPUTA_RE.test(link);
}
/** Nome da modalidade para mostrar na tela ("Dispensa Eletrônica" no lugar de "Dispensa"). */
function rotuloModalidade(l) {
  if (!l) return null;
  return ehDispensaEletronica(l) ? ROTULO_DISPENSA_ELETRONICA : l.modalidade || null;
}

const q = (s) => `'${s.replace(/'/g, "''")}'`;
/** Condição SQL: a licitação (alias) é Dispensa Eletrônica. Sempre true/false (nunca null). Usa o valor já guardado. */
function dispensaEletronicaSql(a = 'l') {
  return `(${a}.modalidade_id IS NOT NULL AND ${a}.modalidade_id = 8 AND coalesce(${a}.dispensa_eletronica, ${regraDispensaEletronicaSql(a)}))`;
}
/** A regra calculada na hora (lê o raw, que é caro em lista grande; ver src/dispensa-eletronica.js). */
function regraDispensaEletronicaSql(a = 'l') {
  return `coalesce(${a}.modalidade_id = 8 AND (coalesce(${a}.modo_disputa, '') ~* 'disputa' OR coalesce(${a}.modalidade, '') ~* 'eletr'
    OR coalesce(${a}.raw->>'tipoInstrumentoConvocatorioCodigo', '') = '2' OR ${a}.data_encerramento IS NOT NULL
    OR coalesce(${a}.plataforma, '') IN (${PLATAFORMAS_DISPUTA.map(q).join(', ')})
    OR coalesce(nullif(${a}.link_origem, ''), ${a}.raw->>'linkSistemaOrigem', '') ~* ${q(LINK_DISPUTA)}), false)`;
}
/** Código da modalidade no perfil/filtros (texto): '8E' para a Dispensa Eletrônica, senão o código do PNCP. */
function codigoModalidadeSql(a = 'l') {
  return `(CASE WHEN ${dispensaEletronicaSql(a)} THEN '${DISPENSA_ELETRONICA}' ELSE ${a}.modalidade_id::text END)`;
}
/** Nome da modalidade para as telas. */
function rotuloModalidadeSql(a = 'l') {
  return `(CASE WHEN ${dispensaEletronicaSql(a)} THEN ${q(ROTULO_DISPENSA_ELETRONICA)} ELSE ${a}.modalidade END)`;
}

module.exports = {
  MODALIDADES, UFS, modalidadePorNome, DISPENSA_ELETRONICA, MODALIDADES_FILTRO, LISTA_FILTRO,
  ehDispensaEletronica, rotuloModalidade, dispensaEletronicaSql, regraDispensaEletronicaSql, codigoModalidadeSql, rotuloModalidadeSql,
};
