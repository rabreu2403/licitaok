'use strict';
/**
 * Perfil do licitante (o órgão que publica o edital):
 *   Classificação jurídica · Esfera · Administração (Direta / Indireta / Não integra)
 *
 * Ex.: Embrapa = Empresa Pública · Federal · Indireta
 *      Petrobras = Sociedade de Economia Mista · Federal · Indireta
 *      TRT = Órgão Público · Federal · Direta
 *      SESI/SENAI = Serviço Social Autônomo (Sistema S) · Paraestatal · Não integra (Terceiro Setor)
 *
 * A classificação vem da natureza jurídica do CNPJ do órgão na Receita Federal (BrasilAPI / Minha
 * Receita). Enquanto a consulta não acontece (ou se falhar), uma regra pelo nome dá uma classificação
 * provisória. O administrador da plataforma pode corrigir manualmente.
 */
const db = require('./db');
const { sem } = require('./sources/text');

const CLASSIFICACOES = [
  'Órgão Público', 'Autarquia', 'Fundação Pública', 'Empresa Pública', 'Sociedade de Economia Mista',
  'Consórcio Público', 'Fundo Público', 'Serviço Social Autônomo (Sistema S)', 'Organização Social / OSCIP', 'Outra',
];
const ESFERAS = ['Federal', 'Estadual', 'Distrital', 'Municipal', 'Paraestatal'];
const ADMINISTRACOES = ['Direta', 'Indireta', 'Não integra (Terceiro Setor)'];

const DIRETA = 'Direta';
const INDIRETA = 'Indireta';
const TERCEIRO = 'Não integra (Terceiro Setor)';
const SISTEMA_S = 'Serviço Social Autônomo (Sistema S)';

// Pela descrição da natureza jurídica (Receita / IBGE CONCLA).
function porNatureza(descricao, codigo) {
  const d = sem(descricao || '').toLowerCase();
  const c = String(codigo || '').replace(/\D/g, '');
  let classificacao = null;
  let administracao = null;
  if (/servico social autonomo/.test(d)) { classificacao = SISTEMA_S; administracao = TERCEIRO; }
  else if (/organizacao social|oscip|interesse publico/.test(d)) { classificacao = 'Organização Social / OSCIP'; administracao = TERCEIRO; }
  else if (/empresa publica/.test(d)) { classificacao = 'Empresa Pública'; administracao = INDIRETA; }
  else if (/economia mista/.test(d)) { classificacao = 'Sociedade de Economia Mista'; administracao = INDIRETA; }
  else if (/autarquia/.test(d)) { classificacao = 'Autarquia'; administracao = INDIRETA; }
  else if (/fundacao publica/.test(d)) { classificacao = 'Fundação Pública'; administracao = INDIRETA; }
  else if (/consorcio publico|associacao publica/.test(d)) { classificacao = 'Consórcio Público'; administracao = INDIRETA; }
  else if (/fundo publico/.test(d)) { classificacao = 'Fundo Público'; administracao = /indireta/.test(d) ? INDIRETA : DIRETA; }
  else if (/orgao publico|^estado ou distrito|^municipio$|^uniao$/.test(d)) { classificacao = 'Órgão Público'; administracao = DIRETA; }
  else if (c.startsWith('1')) { classificacao = 'Órgão Público'; administracao = DIRETA; }
  else if (d) { classificacao = 'Outra'; administracao = c.startsWith('3') ? TERCEIRO : null; }

  let esfera = null;
  if (classificacao === SISTEMA_S) esfera = 'Paraestatal';
  else if (/federal|uniao/.test(d)) esfera = 'Federal';
  else if (/distrito federal/.test(d) && !/estadual/.test(d)) esfera = 'Distrital';
  else if (/estadual|estado/.test(d)) esfera = 'Estadual';
  else if (/municipal|municipio/.test(d)) esfera = 'Municipal';
  return { classificacao, esfera, administracao };
}

// Regra provisória pelo nome do órgão (antes da consulta à Receita).
const REGRAS_NOME = [
  [/\b(SESI|SENAI|SESC|SENAC|SEBRAE|SENAR|SEST|SENAT|SESCOOP)\b|SERVICO SOCIAL D[AOE]|SERVICO NACIONAL DE APRENDIZAGEM|SERVICO BRASILEIRO DE APOIO/, SISTEMA_S, TERCEIRO],
  [/PETROBRAS|PETROLEO BRASILEIRO|BANCO DO BRASIL|ELETROBRAS|SABESP|COPASA|CEMIG|COPEL|SANEPAR|BANRISUL|BANCO DO NORDESTE|BANCO DA AMAZONIA/, 'Sociedade de Economia Mista', INDIRETA],
  [/EMBRAPA|BNDES|BANCO NACIONAL DE DESENVOLVIMENTO|CAIXA ECONOMICA|CORREIOS|SERPRO|DATAPREV|EBSERH|CONAB|INFRAERO|CASA DA MOEDA|EMPRESA BRASILEIRA DE|EMPRESA (MUNICIPAL|ESTADUAL|PUBLICA)/, 'Empresa Pública', INDIRETA],
  [/UNIVERSIDADE (FEDERAL|ESTADUAL)|INSTITUTO FEDERAL|INSTITUTO NACIONAL|AGENCIA NACIONAL|AGENCIA REGULADORA|CONSELHO (REGIONAL|FEDERAL)|\bDNIT\b|\bINSS\b|\bIBAMA\b|\bICMBIO\b|AUTARQUIA|SERVICO AUTONOMO|\bSAAE\b|\bDETRAN\b|INSTITUTO DE PREVIDENCIA/, 'Autarquia', INDIRETA],
  [/^FUNDACAO|\bFUNDACAO\b/, 'Fundação Pública', INDIRETA],
  [/CONSORCIO/, 'Consórcio Público', INDIRETA],
  [/^FUNDO\b|\bFUNDO (MUNICIPAL|ESTADUAL|NACIONAL)/, 'Fundo Público', DIRETA],
  [/MINISTERIO|TRIBUNAL|PREFEITURA|MUNICIPIO D|CAMARA (MUNICIPAL|DOS DEPUTADOS|LEGISLATIVA)|ASSEMBLEIA|SECRETARIA|GOVERNO D|ESTADO D[OEA]|SENADO|PROCURADORIA|DEFENSORIA|COMANDO D|POLICIA|JUSTICA|GABINETE|CONTROLADORIA|ADVOCACIA-?GERAL|EXERCITO|MARINHA|AERONAUTICA|PRESIDENCIA DA REPUBLICA|DEPARTAMENTO DE POLICIA/, 'Órgão Público', DIRETA],
];

function porNome(nome) {
  const n = sem(nome || '').toUpperCase();
  for (const [re, classificacao, administracao] of REGRAS_NOME) {
    if (re.test(n)) {
      return { classificacao, administracao, esfera: classificacao === SISTEMA_S ? 'Paraestatal' : esferaPorNome(n) };
    }
  }
  return { classificacao: null, administracao: null, esfera: esferaPorNome(n) };
}

function esferaPorNome(n) {
  if (/FEDERAL|NACIONAL|BRASILEIR|DA UNIAO|MINISTERIO/.test(n)) return 'Federal';
  if (/DISTRITO FEDERAL/.test(n)) return 'Distrital';
  if (/MUNICIP|PREFEITURA|CAMARA MUNICIPAL/.test(n)) return 'Municipal';
  if (/ESTAD|GOVERNO D/.test(n)) return 'Estadual';
  return null;
}

/**
 * Classificação final. receita = { natureza_codigo, natureza_descricao } (opcional);
 * esferaPncp = esfera informada pelo PNCP ('Federal' | 'Estadual' | 'Municipal' | 'Distrital').
 */
function classificar({ nome, esferaPncp, receita } = {}) {
  const n = receita && (receita.natureza_descricao || receita.natureza_codigo)
    ? porNatureza(receita.natureza_descricao, receita.natureza_codigo) : { classificacao: null, esfera: null, administracao: null };
  const h = porNome(nome);
  const classificacao = n.classificacao || h.classificacao;
  const administracao = n.administracao || h.administracao;
  let esfera = classificacao === SISTEMA_S ? 'Paraestatal' : (esferaPncp || n.esfera || h.esfera || null);
  if (esfera === 'Estadual' && n.esfera === 'Distrital') esfera = 'Distrital';
  return { classificacao, esfera, administracao, fonte: n.classificacao ? 'receita' : (classificacao ? 'nome' : null) };
}

const rotulo = (o) => [o && o.classificacao, o && o.esfera, o && o.administracao].filter(Boolean).join(' · ');

/**
 * O licitante está dentro do perfil escolhido pela empresa?
 * Listas vazias = aceita tudo. Campo desconhecido no órgão = não penaliza.
 */
function dentroDoPerfil(o, pref) {
  if (!o || !pref) return true;
  // Sem diferença de maiúsculas: fonte que grava "federal" não pode ficar fora de quem escolheu "Federal".
  const ok = (lista, v) => !lista || !lista.length || !v || lista.some((x) => String(x).toLowerCase() === String(v).toLowerCase());
  return ok(pref.classificacoes, o.classificacao) && ok(pref.esferas, o.esfera) && ok(pref.administracoes, o.administracao);
}

// Edital de fonte que não informa o CNPJ do órgão (Portal de Compras Públicas, ComprasBR...): sem linha em orgaos, a
// classificação ficava desconhecida e prefeituras passavam por quem não quer Administração Direta (24/12/2026). Aqui vale
// o começo do nome, só nos casos sem dúvida ("Companhia de Águas do Município de X" não é Direta).
const RE_ORGAO_DIRETO = "'^\\s*(prefeitura|munic[iíIÍ]pio d|c[aâAÂ]mara (municipal|de vereadores)|secretaria |defensoria p)'";
const RE_FUNDO = "'^\\s*fundo (municipal|estadual|nacional) '";
// Classificação e administração do órgão em SQL; `l` = licitacoes, `o` = orgaos (LEFT JOIN pelo CNPJ).
const classificacaoSql = (l = 'l', o = 'o') => `(CASE WHEN ${o}.cnpj IS NOT NULL THEN ${o}.classificacao
  WHEN ${l}.orgao_nome ~* ${RE_ORGAO_DIRETO} THEN 'Órgão Público' WHEN ${l}.orgao_nome ~* ${RE_FUNDO} THEN 'Fundo Público' END)`;
const administracaoSql = (l = 'l', o = 'o') => `(CASE WHEN ${o}.cnpj IS NOT NULL THEN ${o}.administracao
  WHEN ${l}.orgao_nome ~* ${RE_ORGAO_DIRETO} OR ${l}.orgao_nome ~* ${RE_FUNDO} THEN '${DIRETA}' END)`;

/**
 * dentroDoPerfil em SQL, para listas que não passam pela nota (filtro por significado). Lê o perfil na hora: mudou o
 * perfil, a lista muda junto. `companyParam` é o placeholder (ou a coluna) do id da empresa.
 */
function dentroDoPerfilSql(companyParam, l = 'l') {
  const fora = (lista, v) => `(coalesce(cardinality(cp.${lista}), 0) > 0 AND coalesce(${v}, '') <> ''
      AND lower(${v}) NOT IN (SELECT lower(x) FROM unnest(cp.${lista}) x))`;
  return `NOT EXISTS (SELECT 1 FROM companies cp LEFT JOIN orgaos og ON og.cnpj = ${l}.orgao_cnpj WHERE cp.id = ${companyParam}
    AND (${fora('licitante_classificacoes', classificacaoSql(l, 'og'))} OR ${fora('licitante_esferas', `coalesce(og.esfera, ${l}.esfera)`)}
      OR ${fora('licitante_administracoes', administracaoSql(l, 'og'))}))`;
}

// ---------------------------------------------------------------------------------------------
// Banco: tabela orgaos (um registro por CNPJ de órgão licitante)
// ---------------------------------------------------------------------------------------------
async function salvar(cnpj, nome, c, extra = {}) {
  const { rows: [antes] } = await db.query('SELECT classificacao, esfera, administracao FROM orgaos WHERE cnpj=$1', [cnpj]);
  await db.query(
    `INSERT INTO orgaos (cnpj, nome, classificacao, esfera, administracao, fonte, natureza_codigo, natureza_descricao, consultado_em, tentativas, sigla, sigla_fonte)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10, 0), $11, $12)
     ON CONFLICT (cnpj) DO UPDATE SET nome = coalesce(EXCLUDED.nome, orgaos.nome),
       classificacao = EXCLUDED.classificacao, esfera = EXCLUDED.esfera, administracao = EXCLUDED.administracao,
       fonte = EXCLUDED.fonte, natureza_codigo = coalesce(EXCLUDED.natureza_codigo, orgaos.natureza_codigo),
       natureza_descricao = coalesce(EXCLUDED.natureza_descricao, orgaos.natureza_descricao),
       consultado_em = coalesce(EXCLUDED.consultado_em, orgaos.consultado_em),
       tentativas = coalesce($10, orgaos.tentativas), atualizado_em = now(),
       sigla = coalesce(orgaos.sigla, EXCLUDED.sigla), sigla_fonte = CASE WHEN orgaos.sigla IS NULL THEN EXCLUDED.sigla_fonte ELSE orgaos.sigla_fonte END`,
    [cnpj, nome, c.classificacao, c.esfera, c.administracao, c.fonte, extra.natureza_codigo || null,
      extra.natureza_descricao || null, extra.consultado_em || null, extra.tentativas == null ? null : extra.tentativas,
      ...(() => { const d = require('./apelido').siglaDeduzida(nome); return d ? [d.sigla, d.fonte] : [null, null]; })()]);
  const mudou = !antes || antes.classificacao !== c.classificacao || antes.esfera !== c.esfera || antes.administracao !== c.administracao;
  // Mudou a classificação: marca as licitações do órgão para a nota ser recalculada.
  if (mudou && antes) await db.query('UPDATE licitacoes SET updated_at = now() WHERE orgao_cnpj = $1', [cnpj]);
  return mudou;
}

/**
 * Classifica os órgãos das licitações: primeiro pelo nome (todos, rápido) e depois consulta a
 * natureza jurídica na Receita (até `limite` por execução, para respeitar as APIs públicas).
 */
async function enriquecer({ limite = 40, log = () => {} } = {}) {
  // 1) Órgãos novos: classificação provisória pelo nome.
  const { rows: novos } = await db.query(
    // Primeiro só os CNPJs que faltam, pelo índice licitacoes_orgao_cnpj; o nome sai do edital mais recente de cada um.
    // Antes lia a tabela licitacoes inteira a cada coleta para, quase sempre, não achar nenhum.
    `WITH faltam AS MATERIALIZED (
       SELECT DISTINCT l.orgao_cnpj AS cnpj FROM licitacoes l
        WHERE l.orgao_cnpj ~ '^[0-9]{14}$' AND NOT EXISTS (SELECT 1 FROM orgaos o WHERE o.cnpj = l.orgao_cnpj)
        ORDER BY 1 LIMIT 5000)
     SELECT f.cnpj, u.nome, u.esfera FROM faltam f, LATERAL (
       SELECT l.orgao_nome AS nome, l.esfera FROM licitacoes l WHERE l.orgao_cnpj = f.cnpj ORDER BY l.updated_at DESC LIMIT 1) u
      ORDER BY f.cnpj`);
  for (const r of novos) await salvar(r.cnpj, r.nome, classificar({ nome: r.nome, esferaPncp: r.esfera }));

  // 2) Consulta à Receita para os que ainda não têm natureza jurídica (nem correção manual).
  const { rows: pend } = await db.query(
    `SELECT o.cnpj, o.nome, (SELECT l.esfera FROM licitacoes l WHERE l.orgao_cnpj = o.cnpj AND l.esfera IS NOT NULL LIMIT 1) AS esfera
       FROM orgaos o WHERE o.fonte IS DISTINCT FROM 'manual' AND o.natureza_codigo IS NULL AND o.tentativas < 3
      ORDER BY o.tentativas, o.criado_em DESC LIMIT $1`, [limite]);
  const { consultarCnpj } = require('./perfil');
  let ok = 0;
  for (const r of pend) {
    try {
      const d = await consultarCnpj(r.cnpj);
      if (!d.natureza_codigo && !d.natureza_descricao) throw new Error('sem natureza jurídica');
      await salvar(r.cnpj, r.nome, classificar({ nome: r.nome, esferaPncp: r.esfera, receita: d }),
        { natureza_codigo: d.natureza_codigo, natureza_descricao: d.natureza_descricao, consultado_em: new Date() });
      ok++;
    } catch {
      await db.query('UPDATE orgaos SET tentativas = tentativas + 1 WHERE cnpj = $1', [r.cnpj]);
    }
  }
  log(`[licitante] ${novos.length} órgão(s) novo(s), ${ok}/${pend.length} consultado(s) na Receita`);
  return { novos: novos.length, consultados: ok };
}

module.exports = {
  CLASSIFICACOES, ESFERAS, ADMINISTRACOES, classificar, porNatureza, porNome, dentroDoPerfil, dentroDoPerfilSql, classificacaoSql, administracaoSql, rotulo, salvar, enriquecer,
};

// Lê as preferências do formulário (campos lic_classificacao, lic_esfera, lic_administracao, lic_modalidade).
function prefsDoForm(body) {
  const l = (v, ok) => [].concat(v || []).map(String).filter((x) => ok.includes(x));
  return {
    classificacoes: l(body.lic_classificacao, CLASSIFICACOES),
    esferas: l(body.lic_esfera, ESFERAS),
    administracoes: l(body.lic_administracao, ADMINISTRACOES),
    modalidades: l(body.lic_modalidade, Object.keys(require('./sources/modalidades').MODALIDADES_FILTRO)),
  };
}
module.exports.prefsDoForm = prefsDoForm;
