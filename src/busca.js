'use strict';
// Monta a consulta de licitações a partir dos filtros da tela (também usada pelos filtros salvos).
const { MODALIDADES_FILTRO, UFS, codigoModalidadeSql } = require('./sources/modalidades');

const CAMPOS = ['compat', 'aderencia_min', 'q', 'uf', 'modalidade', 'fonte', 'esfera', 'classificacao', 'administracao', 'valor_min', 'valor_max', 'abertas', 'publicado_desde', 'ordem'];

const MULTIPLOS = ['uf', 'modalidade', 'fonte', 'esfera', 'classificacao', 'administracao'];

function limparParams(input) {
  const p = {};
  for (const k of CAMPOS) {
    const v = input[k];
    if (v === undefined || v === null || v === '') continue;
    p[k] = Array.isArray(v) ? v.filter(Boolean).map(String) : String(v).trim();
  }
  // Filtros de lista aceitam várias opções (buscas salvas antigas, com um valor só, viram lista).
  for (const k of MULTIPLOS) {
    if (p[k] === undefined) continue;
    if (!Array.isArray(p[k])) p[k] = [p[k]];
    p[k] = [...new Set(p[k].map((v) => String(v).trim()).filter(Boolean))].slice(0, 50);
  }
  if (p.uf) p.uf = p.uf.map((u) => u.toUpperCase()).filter((u) => UFS.includes(u));
  if (p.modalidade) p.modalidade = p.modalidade.map((m) => m.toUpperCase()).filter((m) => MODALIDADES_FILTRO[m]);
  for (const k of MULTIPLOS) if (p[k] && !p[k].length) delete p[k];
  return p;
}

const moeda = (s) => {
  const n = Number(String(s).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

// Palavras do nome do órgão, sem acento nem pontuação. Igual ao índice licitacoes_orgao_palavras_idx (schema.sql):
// se mudar aqui, mude lá.
const ORGAO_PALAVRAS_SQL = `to_tsvector('simple', regexp_replace(translate(lower(coalesce(b.orgao_nome, '')), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'), '[^a-z0-9]+', ' ', 'g'))`;

function montarWhere(p, values = [], { semOculta = false } = {}) {
  // Licitações que vieram só de Diário Oficial (antes da regra dos avisos) ficam fora das listas.
  // `semOculta`: quem chama aplica essa regra por conta própria (ex.: a busca, que libera os acompanhados).
  const w = semOculta ? [] : ['NOT l.oculta'];
  const add = (v) => { values.push(v); return `$${values.length}`; };
  if (p.q) {
    const a = add(p.q);
    // Palavra inteira, sem acento, com plural/gênero (todas as palavras): "SAP" acha "Sistema SAP." mas não "SAPATO".
    const { prefixQuery, tokens } = require('./aderencia');
    const { sem } = require('./sources/text');
    const pq = prefixQuery(tokens(p.q), '&');
    // Cada jeito de achar vira uma consulta com o próprio índice, somadas com UNION. Num OR só, o nome do órgão (sem
    // índice) fazia o Postgres ler a tabela inteira: 0,8 a 5,8 s por busca (dez/2026).
    const de = 'SELECT b.id FROM licitacoes b WHERE';
    const ramos = [`${de} b.busca @@ websearch_to_tsquery('portuguese', ${a})`, `${de} b.numero_controle_pncp = ${a}`];
    if (pq) ramos.push(`${de} b.busca_simples @@ to_tsquery('simple', ${add(pq)})`);
    // Nome do órgão: a expressão digitada como palavra(s) inteira(s).
    const frase = sem(p.q).replace(/[^a-z0-9]+/g, ' ').trim();
    if (frase) ramos.push(`${de} ${ORGAO_PALAVRAS_SQL} @@ phraseto_tsquery('simple', ${add(frase)})`);
    w.push(`l.id IN (${ramos.join(' UNION ')})`);
  }
  if (p.uf) w.push(`l.uf = ANY(${add(p.uf)}::text[])`);
  if (p.modalidade) w.push(`${codigoModalidadeSql('l')} = ANY(${add(p.modalidade)}::text[])`); // '8E' = Dispensa Eletrônica
  if (p.fonte) w.push(`l.fontes && ${add(p.fonte)}::text[]`);
  const org = (campo) => `(SELECT o.${campo} FROM orgaos o WHERE o.cnpj = l.orgao_cnpj)`;
  if (p.esfera) w.push(`coalesce(${org('esfera')}, l.esfera) = ANY(${add(p.esfera)}::text[])`);
  if (p.classificacao) w.push(`${org('classificacao')} = ANY(${add(p.classificacao)}::text[])`);
  if (p.administracao) w.push(`${org('administracao')} = ANY(${add(p.administracao)}::text[])`);
  if (p.valor_min && moeda(p.valor_min) !== null) w.push(`l.valor_estimado >= ${add(moeda(p.valor_min))}`);
  if (p.valor_max && moeda(p.valor_max) !== null) w.push(`l.valor_estimado <= ${add(moeda(p.valor_max))}`);
  // Revogado, anulado, cancelado ou republicado também sai (src/situacao-edital.js).
  if (p.abertas) w.push(require('./situacao-edital').abertaSql('l'));
  if (p.publicado_desde && /^\d{4}-\d{2}-\d{2}$/.test(p.publicado_desde)) w.push(`l.data_publicacao >= ${add(p.publicado_desde)}::date`);
  return { where: w.length ? `WHERE ${w.join(' AND ')}` : '', values };
}

const ORDENS = {
  aderencia: 'especial DESC NULLS LAST, nota DESC NULLS LAST, l.data_encerramento ASC NULLS LAST, l.id DESC',
  recentes: 'l.data_publicacao DESC NULLS LAST, l.id DESC',
  encerramento: 'l.data_encerramento ASC NULLS LAST, l.id DESC',
  valor: 'l.valor_estimado DESC NULLS LAST, l.id DESC',
};

// Editais acompanhados (com processo aberto, exceto descartados) vêm sempre primeiro;
// dentro de cada grupo vale a ordenação escolhida.
const ACOMPANHADO_SQL = "(f.licitacao_id IS NOT NULL AND f.status <> 'descartada')";
// Edital que já passou pelo Acompanhamento (inclusive descartado, ganho ou perdido) não volta para "A avaliar":
// a empresa já decidiu sobre ele. Ele continua no Acompanhamento, na aba dos encerrados.
const JA_DECIDIDO_SQL = '(f.licitacao_id IS NOT NULL)';
function ordemComAcompanhados(ordem) {
  return `acompanhado DESC, ${ORDENS[ordem] || ORDENS.recentes}`;
}

// Converte params em querystring (para paginação e links de filtros salvos).
function toQuery(p, extra = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...p, ...extra })) {
    if (Array.isArray(v)) v.forEach((x) => qs.append(k, x));
    else if (v !== undefined && v !== null && v !== '') qs.append(k, v);
  }
  return qs.toString();
}

// Modalidades marcadas no perfil do licitante (companies.licitante_modalidades): editais de outras modalidades
// ficam fora dos "compatíveis", do "A verificar" e dos alertas. Perfil sem modalidade marcada = todas;
// edital sem modalidade identificada continua aparecendo. Dispensa Eletrônica tem o código próprio '8E' (src/sources/modalidades.js). `companyParam` é o placeholder do id da empresa (ex.: '$1').
// As modalidades da empresa vêm de uma subconsulta sem ligação com a linha (o Postgres a calcula uma vez só).
// Antes era um NOT EXISTS por edital: na lista padrão rodava 78 mil vezes (~0,6 s por tela, medido em 20/12/2026).
function modalidadesDoPerfilSql(companyParam, alias = 'l') {
  const mods = `(SELECT cm.licitante_modalidades FROM companies cm WHERE cm.id = ${companyParam})::text[]`;
  return `(${alias}.modalidade_id IS NULL OR coalesce(cardinality(${mods}), 0) = 0
    OR ${codigoModalidadeSql(alias)} = ANY(${mods}))`;
}

module.exports = { MULTIPLOS, modalidadesDoPerfilSql, limparParams, montarWhere, ORDENS, ACOMPANHADO_SQL, JA_DECIDIDO_SQL, ordemComAcompanhados, toQuery };
