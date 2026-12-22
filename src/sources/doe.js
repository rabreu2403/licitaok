'use strict';
/**
 * Conector: Diários Oficiais dos Estados (licitações de secretarias, autarquias, fundações e
 * universidades estaduais). Cada estado tem um adaptador em ./estados/<uf>.js que exporta
 *   { uf, nome, site, publicacoes({ de, ate, cfg, log }) (gerador de lotes), link(item, cfg), orgaos(item) }.
 * Este arquivo cuida do que é comum: separar o que é aviso de licitação e normalizar.
 *
 * Para incluir um novo estado: crie ./estados/<uf>.js, registre em ESTADOS e cadastre a fonte
 * na tela "Fontes" com o tipo "Diário Oficial do Estado" e config { "uf": "<UF>" }.
 *
 * config: { "uf": "SP" } para o diário do estado, ou { "diario": "SP-SAO-PAULO" } para o da capital
 *         (capitais pelo Querido Diário: { "diario": "PR-CURITIBA" } etc., veja municipios/querido-diario.js);
 *         "palavras": ["..."] (opcional: só guarda avisos que citem uma delas)
 */
const { addDays, pick, toDate } = require('./http');
const { stripHtml, detectarModalidade, detectarValor, dataBr, hash, sem } = require('./text');

// Chave = config.diario (ou config.uf para o diário do estado).
const ESTADOS = {
  SP: require('./estados/sp'),
  DF: require('./estados/df'), // DODF (vale também para Brasília)
  RS: require('./estados/rs'),
  SC: require('./estados/sc'),
  PR: require('./estados/pr'),
  ES: require('./estados/es'),
  AM: require('./estados/am'),
  MT: require('./estados/mt'),
  AC: require('./estados/ac'),
  MG: require('./estados/mg'),
  RJ: require('./estados/rj'),
  BA: require('./estados/ba'),
  PA: require('./estados/pa'),
  PE: require('./estados/pe'),
  CE: require('./estados/ce'),
  PB: require('./estados/pb'),
  RN: require('./estados/rn'),
  AL: require('./estados/al'),
  MA: require('./estados/ma'),
  TO: require('./estados/to'),
  RO: require('./estados/ro'),
  RR: require('./estados/rr'),
  AP: require('./estados/ap'),
  'MG-BELO-HORIZONTE': require('./municipios/belo-horizonte'),
  'BA-SALVADOR': require('./municipios/salvador'),
  'RS-PORTO-ALEGRE': require('./municipios/porto-alegre'),
  'CE-FORTALEZA': require('./municipios/fortaleza'),
  'PE-RECIFE': require('./municipios/recife'),
  'AM-MANAUS': require('./municipios/manaus'),
  'MT-CUIABA': require('./municipios/cuiaba'),
  'PB-JOAO-PESSOA': require('./municipios/joao-pessoa'),
  'PI-TERESINA': require('./municipios/teresina'),
  'MA-SAO-LUIS': require('./municipios/sao-luis'),
  'SP-SAO-PAULO': require('./municipios/sao-paulo'), // Diário Oficial da Cidade de São Paulo
  ...require('./municipios/querido-diario').ADAPTADORES, // capitais pelo Querido Diário (RJ-RIO-DE-JANEIRO, PR-CURITIBA...)
};

// Um aviso de licitação novo diz que o certame "encontra-se aberto", informa a sessão pública,
// a disponibilidade do edital, os itens licitados... Homologações, extratos, empenhos, recursos,
// retificações etc. também citam "pregão", mas não são oportunidades novas.
const ABERTURA = /aviso de (licitacao|abertura|contratacao direta|chamamento|dispensa)|encontra-?\s?se abert|acha-se abert|disponibilidade do edital|data da sessao publica|realizacao da sessao publica|sessao publica sera|total de itens licitados|torna-se publico que|chamada publica|chamamento publico|edital de credenciamento|republicacao do aviso/;
const NAO_E = /homologa|adjudica|nota de empenho|resposta|esclarecimento|retifica|errata|fracassad|desert|intimac|notificac|penalidade|termo de doac|resultado|extrato|resumo do contrato|termo aditivo|cancelad|revogad|anulad|suspens|prorrogac|recurso|impugnac|ata de (sessao|registro|julgamento)|processo seletivo|concurso publico|classificacao final/;

function anunciaLicitacao(titulo, texto) {
  const t = sem(titulo);
  const inicio = `${t} ${sem(texto).slice(0, 160)}`;
  if (NAO_E.test(inicio)) return false;
  return ABERTURA.test(`${t} ${sem(texto)}`);
}

function dataItem(v) {
  if (!v) return null;
  return /^\d{2}\/\d{2}\/\d{4}/.test(String(v)) ? dataBr(v) : toDate(v);
}

function normalize(it, fonte, estado) {
  const cfg = fonte.config || {};
  const titulo = stripHtml(pick(it, 'title', 'titulo') || '');
  const resumo = stripHtml(pick(it, 'excerpt', 'content', 'resumo') || '');
  const texto = `${titulo} ${resumo}`;
  const { orgao, unidade } = estado.orgaos(it);
  const link = estado.link(it, cfg);
  const numero = pick(it, 'numero') || (titulo.match(/n[ºo°.]\s*([\w./-]*\d[\w./-]*)/i) || resumo.match(/(?:preg[aã]o|edital|concorr[eê]ncia)[^\d]{0,30}n?[ºo°.]?\s*([\d./-]{3,})/i) || [])[1] || null;
  return {
    chave: `${fonte.slug}:${pick(it, 'id') || hash(link || texto)}`,
    numero,
    objeto: resumo ? `${titulo} — ${resumo}`.slice(0, 4000) : titulo,
    ...detectarModalidade(texto),
    processo: pick(it, 'processo') || null,
    situacao: `Publicado no ${estado.nome}`,
    orgao_nome: orgao,
    unidade_nome: unidade,
    esfera: estado.esfera || 'Estadual',
    uf: estado.uf,
    municipio: estado.municipio || null,
    valor_estimado: detectarValor(resumo),
    data_publicacao: dataItem(pick(it, 'date', 'publicationDate')) || new Date(),
    link,
    link_origem: link,
    raw: it,
  };
}

async function* fetchAll({ fonte, daysBack = 3, log = console.log, info = {}, testar = false }) {
  const cfg = fonte.config || {};
  const chave = String(cfg.diario || cfg.uf || '').toUpperCase();
  const estado = ESTADOS[chave];
  if (!estado) throw new Error(`config "${cfg.diario || cfg.uf || ''}" sem adaptador. Diários disponíveis: ${Object.keys(ESTADOS).join(', ')}`);
  const ehAviso = estado.ehAviso || ((it) => anunciaLicitacao(stripHtml(pick(it, 'title', 'titulo') || ''), stripHtml(pick(it, 'excerpt', 'content', 'resumo') || '')));
  const palavras = (cfg.palavras || []).map(sem).filter(Boolean);
  const ate = new Date();
  const de = addDays(ate, -daysBack);
  const memoria = testar ? null : require('./edicoes-lidas').criar(fonte, info);
  const vistos = new Set();
  let total = 0;
  let avisos = 0;
  for await (const lista of estado.publicacoes({ de, ate, cfg, memoria, log: (m) => log(`  [${fonte.slug}]${m}`) })) {
    total += lista.length;
    const lote = [];
    for (const it of lista) {
      const titulo = stripHtml(pick(it, 'title', 'titulo') || '');
      const resumo = stripHtml(pick(it, 'excerpt', 'content', 'resumo') || '');
      if (!ehAviso(it)) continue;
      if (palavras.length && !palavras.some((p) => sem(`${titulo} ${resumo}`).includes(p))) continue;
      const n = normalize(it, fonte, estado);
      if (vistos.has(n.chave)) continue;
      vistos.add(n.chave);
      lote.push(n);
    }
    avisos += lote.length;
    if (memoria) memoria.aceitos = lote.length;
    if (lote.length) yield lote;
  }
  log(`  [${fonte.slug}] ${total} publicações lidas, ${avisos} avisos de licitação`);
}

module.exports = { tipo: 'doe', nome: 'Diário Oficial do Estado', ESTADOS, fetchAll, normalize, anunciaLicitacao };
