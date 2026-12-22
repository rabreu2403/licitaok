'use strict';
/**
 * Apelido curto do edital acompanhado (favoritos.apelido): o nome que a equipe usa para falar do edital.
 *
 * Ao clicar em "Acompanhar", o campo já vem com uma sugestão no formato "<como o órgão é conhecido> – <assunto>",
 * ex.: "CAESB – Dados e analytics", "SERPRO – Fábrica de software", "Pref. Caxias do Sul – Sinalização viária".
 *  - sugerirLocal(l): regra simples, na hora (sigla do nome do órgão/unidade, "Pref. <cidade>", começo do objeto).
 *  - sugerirIA(l):    pede à IA (modelo rápido) como o órgão é conhecido no mercado (ANS, ANCINE, ICMBio, AGU…)
 *                     e um assunto curto. Só com ANTHROPIC_API_KEY; resultado guardado em memória.
 * O usuário sempre pode trocar a sugestão, antes ou depois de acompanhar.
 */

const MAX = 40;
const MODELO = require('./ia-modelos').modelo('apelido');
const TEMPO_IA_MS = 12_000;

/** Uma linha, espaços normalizados, até MAX caracteres. */
function limpar(v) {
  return String(v || '').replace(/\s+/g, ' ').trim().slice(0, MAX).trim();
}

const MINUSCULAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'na', 'no', 'nas', 'nos', 'a', 'o', 'para', 'com', 'por', 'à', 'ao']);
// Abreviações que aparecem antes do nome da unidade e não são o órgão (códigos de sistema, "Prefeitura" etc.).
const NAO_SIGLA = new Set(['MRS', 'EPA', 'EPI', 'PMSP', 'CPL', 'LTDA', 'S.A', 'SA', 'ME', 'EPP', 'DF', 'RJ', 'SP', 'MG', 'PR', 'RS', 'SC', 'BA', 'PE', 'CE', 'AM', 'PA', 'GO',
  'MT', 'MS', 'ES', 'PB', 'RN', 'AL', 'SE', 'PI', 'MA', 'TO', 'RO', 'RR', 'AP', 'AC', 'FME', 'FMS', 'FMAS', 'FUNDO', 'SEDE', 'UASG', 'CNPJ', 'PREGAO', 'PREGÃO']);

function titulo(s) {
  return String(s || '').toLowerCase().split(/\s+/).filter(Boolean)
    .map((p, i) => (i > 0 && MINUSCULAS.has(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join(' ');
}

const ehSigla = (t) => /^[A-ZÀ-Ý][A-ZÀ-Ý0-9]{2,9}$/.test(t) && !NAO_SIGLA.has(t) && !/^(PREFEITURA|MUNICIPIO|MUNICÍPIO|SECRETARIA|ESTADO|GOVERNO)$/.test(t);

/** Sigla escrita no próprio nome: "... - CAESB", "... (SERPRO)", "... ESTATISTICA IBGE", "EPAGRI - S.A.", "IBGE-FUN.INST...". */
function siglaDoNome(nome) {
  const s = String(nome || '').trim();
  if (!s) return null;
  let m = s.match(/\(([A-ZÀ-Ý][A-ZÀ-Ý0-9]{1,9})\)/);
  if (m && ehSigla(m[1])) return m[1];
  m = s.match(/[-–]\s*([A-ZÀ-Ý][A-ZÀ-Ý0-9]{2,9})\s*(?:\/[A-Z]{2})?$/);
  if (m && ehSigla(m[1])) return m[1];
  m = s.match(/^(?:\d+\s*-\s*)?([A-ZÀ-Ý][A-ZÀ-Ý0-9]{2,9})\s*[-–]/);
  if (m && ehSigla(m[1])) return m[1];
  // Última palavra em maiúsculas que é a sigla do resto do nome (ex.: "FUNDACAO INSTIT BRAS DE GEOGRAFIA E ESTATISTICA IBGE":
  // as letras de IBGE aparecem, em ordem, nas iniciais das palavras anteriores). Assim "MUNICIPIO DE NATAL" não vira sigla.
  const palavras = s.split(/\s+/);
  const ult = palavras[palavras.length - 1];
  if (palavras.length >= 3 && ehSigla(ult)) {
    const iniciais = palavras.slice(0, -1).map((p) => p.charAt(0).toUpperCase()).join('');
    let i = 0;
    for (const c of iniciais) if (c === ult[i]) i++;
    if (i === ult.length) return ult;
  }
  return null;
}

/**
 * Município, prefeitura e câmara não viram sigla (regra do Roberto, 2026-12-03): abrevia só a primeira palavra.
 * "MUNICIPIO DO RIO DE JANEIRO" → "Mun. do Rio de Janeiro"; "PREFEITURA MUNICIPAL DE CAMPINAS" → "Pref. de Campinas";
 * "CAMARA MUNICIPAL DE RECIFE" → "Câm. de Recife". Outros nomes: null.
 */
function nomeLocal(nome) {
  const s = String(nome || '').replace(/\s+/g, ' ').trim().replace(/\s*[-–/]\s*[A-Z]{2}$/, '');
  // Ministério também (Roberto): "MINISTERIO DA SAUDE" → "Min. da Saúde". Ministério Público não: é MPF, MPSP...
  if (/^minist[ée]rio\s+p[úu]blico\b/i.test(s)) return null;
  const m = s.match(/^(munic[íi]pio|prefeitura(?: municipal)?|c[âa]mara municipal|minist[ée]rio)\s+(de|da|do|das|dos)\s+(.+)$/i);
  if (!m) return null;
  const tipo = /^munic/i.test(m[1]) ? 'Mun.' : /^pref/i.test(m[1]) ? 'Pref.' : /^minist/i.test(m[1]) ? 'Min.' : 'Câm.';
  return `${tipo} ${m[2].toLowerCase()} ${comAcento(titulo(m[3].replace(/,/g, '')))}`;
}

// Nomes vêm do PNCP em maiúsculas e sem acento ("SAUDE"); volta o acento das palavras mais comuns.
const ACENTOS = Object.fromEntries(['Saúde', 'Educação', 'Ciência', 'Inovação', 'Inovações', 'Justiça', 'Segurança', 'Pública', 'Públicos', 'Pecuária',
  'Integração', 'Gestão', 'Serviços', 'Comunicações', 'Relações', 'Previdência', 'Assistência', 'Família', 'Agrário', 'Cultura', 'Turismo',
  'Indústria', 'Comércio', 'Exteriores', 'Mudança', 'Igualdade', 'Racial', 'Povos', 'Indígenas', 'Esporte', 'Fazenda', 'Planejamento', 'Orçamento',
  'Portos', 'Aeroportos', 'Defesa', 'Energia', 'Minas', 'Cidades', 'Mulheres', 'Desenvolvimento', 'Combate', 'Fome', 'Trabalho', 'Emprego',
  'São', 'João', 'José', 'Goiânia', 'Brasília', 'Paraná', 'Pará', 'Amapá', 'Ceará', 'Piauí', 'Maranhão', 'Goiás', 'Rondônia', 'Espírito',
  'Anápolis', 'Jataí', 'Florianópolis', 'Maceió', 'Vitória', 'Belém', 'Macapá', 'Petrópolis', 'Niterói', 'Uberlândia', 'Ribeirão', 'Bauru', 'Londrina']
  .map((w) => [w.normalize('NFD').replace(/[\u0300-\u036f]/g, ''), w]));
function comAcento(s) {
  return s.split(' ').map((p) => ACENTOS[p] || p).join(' ');
}

/**
 * Sigla do órgão deduzida sem IA: tabela/regras de src/siglas-orgaos.js, depois a sigla escrita no próprio nome.
 * Devolve { sigla, fonte: 'tabela' | 'nome' } ou null. Usada para preencher orgaos.sigla.
 */
function siglaDeduzida(nome) {
  const loc = nomeLocal(nome);
  if (loc) return { sigla: loc, fonte: 'regra' };
  const t = require('./siglas-orgaos').siglaConhecida(nome);
  if (t) return { sigla: t, fonte: 'tabela' };
  const n = siglaDoNome(nome);
  return n ? { sigla: n, fonte: 'nome' } : null;
}

/** Como o órgão aparece no apelido, sem IA. `l.orgao_sigla` = orgaos.sigla (Plataforma > Órgãos), quando houver. */
function orgaoCurto(l) {
  const nome = String(l.orgao_nome || '').trim();
  const unidade = String(l.unidade_nome || '').trim();
  if (l.orgao_sigla) return limpar(l.orgao_sigla);
  const ded = siglaDeduzida(nome);
  if (ded) return ded.sigla;
  // Órgão genérico ("ESTADO DO PIAUI") com unidade conhecida (Tribunal de Justiça...): a unidade é mais conhecida.
  const daUnidadeConhecida = require('./siglas-orgaos').siglaConhecida(unidade);
  if (daUnidadeConhecida) return daUnidadeConhecida;
  let m = nome.match(/^(?:estado|governo do estado)\s+(?:de|da|do)\s+(.+)$/i);
  if (m) return `Estado ${titulo(m[1])}`;
  // Sigla da unidade compradora (ex.: "SERPRO - SEDE BRASILIA") só quando o nome do órgão não ajudou.
  const daUnidade = siglaDoNome(unidade);
  if (daUnidade) return daUnidade;
  // Sem sigla: o nome por extenso, cortado em palavra inteira (a IA, quando ligada, sugere a sigla conhecida).
  let curto = '';
  for (const p of titulo(nome).split(' ')) {
    if ((curto + ' ' + p).trim().length > 24) break;
    curto = (curto + ' ' + p).trim();
  }
  return curto.replace(/\s+(?:de|da|do|das|dos|e)$/i, '') || titulo(nome).slice(0, 24);
}

// Começos de objeto que não dizem o assunto ("Contratação de empresa especializada na prestação de serviços de ...").
const PREFIXOS = [
  /^\s*\[[^\]]*\]\s*[-–:]?\s*/i,
  /^\s*(?:pregão|preg[aã]o eletr[ôo]nico|dispensa|edital)[^:]{0,40}:\s*/i,
  /^\s*(?:registro de pre[çc]os?|srp)\s*(?:para|visando|objetivando)?\s*(?:a\s+)?(?:futuras?\s+e\s+eventua(?:l|is)\s+|eventua(?:l|is)\s+e\s+futuras?\s+|futuras?\s+|eventua(?:l|is)\s+)?/i,
  /^\s*(?:chamada p[úu]blica|chamamento p[úu]blico|credenciamento)\s*(?:para|de|com vistas ao)?\s*/i,
  /^\s*(?:contrata[çc][ãa]o|aquisi[çc][ãa]o|aquisi[çc][õo]es|fornecimento|presta[çc][ãa]o|loca[çc][ãa]o|execu[çc][ãa]o|sele[çc][ãa]o|servi[çc]os?)\b\s*(?:integrada|parcelada|continuada|eventual)?\s*(?:de|da|do|das|dos|para|em)?\s*/i,
  /^\s*(?:empresas?|pessoas?\s+jur[íi]dicas?|institui[çc][ãa]o|cooperativas?)(?:\(s\))?\s*(?:especializadas?(?:\(s\))?)?\s*(?:no|na|nos|nas|em|para|de)?\s*/i,
  /^\s*(?:especializad[ao]s?)\s*(?:no|na|em|de)?\s*/i,
  /^\s*(?:presta[çc][ãa]o|fornecimento|execu[çc][ãa]o)\s*(?:continuada)?\s*(?:de|do|da|dos|das)?\s*/i,
  /^\s*(?:servi[çc]os?|solu[çc][ãa]o|solu[çc][õo]es)\s*(?:t[ée]cnicos?|especializados?|continuados?|cont[íi]nuos?|de tecnologia da informa[çc][ãa]o e comunica[çc][ãa]o|e\s+)*\s*(?:de|do|da|dos|das|em|para)?\s*/i,
  /^\s*(?:atividades relacionadas ao|apoio t[ée]cnico especializado [àa])\s*/i,
];

// Palavras que, no começo do objeto (já sem os prefixos), ainda não são o assunto.
const INICIO_VAZIO = new Set(['a', 'o', 'os', 'as', 'e', 'de', 'da', 'do', 'das', 'dos', 'para', 'em', 'na', 'no', 'ao', 'à', 'por', 'futura', 'futuras', 'futuro',
  'eventual', 'eventuais', 'continuada', 'continu-ada', 'contínua', 'continua', 'integrada', 'parcelada', 'direta', 'prestação', 'prestaçao', 'execução', 'execuçao',
  'contratação', 'contrataçao', 'aquisição', 'aquisiçao', 'aquisicao', 'aqusição', 'fornecimento', 'serviço', 'serviços', 'servico', 'servicos', 'empresa', 'especializada',
  'solicitação', 'objetivando', 'visando', 'destinada', 'destinado', 'destinados', 'destinadas', 'atendimento', 'atender', '(i)', 'i', 'ii', 'iii', 'pela', 'pelo']);

/** Assunto curto tirado do começo do objeto (2 a 4 palavras, até ~24 letras). */
function assuntoCurto(objeto) {
  let s = String(objeto || '').replace(/\s+/g, ' ').trim();
  for (let volta = 0; volta < 4; volta++) {
    const antes = s;
    for (const re of PREFIXOS) s = s.replace(re, '');
    const ps = s.split(' ');
    while (ps.length > 1 && INICIO_VAZIO.has(ps[0].toLowerCase().replace(/[,;:]$/, ''))) ps.shift();
    s = ps.join(' ');
    if (s === antes) break;
  }
  const palavras = s.split(/[\s,;:.()]+/).filter(Boolean);
  const out = [];
  for (const p of palavras) {
    const tentativa = [...out, p].join(' ');
    if (out.length && tentativa.length > 24) break;
    out.push(p);
    if (out.filter((x) => !MINUSCULAS.has(x.toLowerCase())).length >= 3) break;
  }
  while (out.length && MINUSCULAS.has(out[out.length - 1].toLowerCase())) out.pop();
  const t = out.join(' ').toLowerCase();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}

function juntar(orgao, assunto) {
  orgao = limpar(orgao);
  if (!assunto) return orgao;
  const resto = MAX - orgao.length - 3;
  if (resto < 6) return orgao;
  let a = assunto;
  if (a.length > resto) {
    // Só palavras inteiras que cabem (nunca "Medicament").
    let cabe = '';
    for (const p of a.split(' ')) { if ((cabe + ' ' + p).trim().length > resto) break; cabe = (cabe + ' ' + p).trim(); }
    a = cabe.replace(/\s+(?:de|da|do|das|dos|e|em|para)$/i, '');
  }
  return limpar(a ? `${orgao} – ${a}` : orgao);
}

/** Sugestão na hora, sem IA. `l`: { orgao_nome, unidade_nome, objeto }. */
function sugerirLocal(l) {
  return juntar(orgaoCurto(l), assuntoCurto(l.objeto));
}

// ---------- IA ----------
const cache = new Map(); // licitacao_id -> apelido (guarda até 500)
const configurado = () => !!process.env.ANTHROPIC_API_KEY;

const SISTEMA = [
  'Você cria apelidos curtos para editais de licitação no Brasil, para a equipe de uma empresa fornecedora se referir ao edital.',
  `Formato: "<órgão> – <assunto em 1 a 3 palavras>", no máximo ${MAX} caracteres.`,
  'O órgão: SEMPRE QUE POSSÍVEL, a SIGLA pela qual ele é conhecido no mercado. Exemplos: Companhia de Saneamento Ambiental do Distrito Federal = CAESB;',
  'Fundação Instituto Brasileiro de Geografia e Estatística = IBGE; Agência Nacional do Cinema = ANCINE; Agência Nacional de Saúde Suplementar = ANS;',
  'Agência Amazonense de Desenvolvimento Econômico, Social e Ambiental = AADESAM; Advocacia-Geral da União = AGU; Serviço Federal de Processamento de Dados = SERPRO;',
  'Empresa de Assistência Técnica e Extensão Rural do DF = EMATER; Instituto de Gestão Previdenciária do Estado do Pará = IGEPPS; Instituto Chico Mendes = ICMBio; Tribunal de Justiça do Piauí = TJPI.',
  'Se for informada uma "Sigla já cadastrada", use exatamente ela. Só sem sigla conhecida use o nome curto.',
  'Município, prefeitura, câmara e ministério NÃO viram sigla: abrevie só a primeira palavra ("Mun. do Rio de Janeiro", "Pref. de Campinas", "Câm. de Recife", "Min. da Saúde"). Ministério Público continua sigla (MPF, MPSP).'
  + ' Se a sigla já cadastrada for assim, use-a como está. Se a unidade compradora for mais conhecida (ex.: um tribunal dentro do "Estado do Piauí"), use ela.',
  'O assunto: o que está sendo comprado, sem "contratação de empresa especializada", "registro de preços" etc. Ex.: "Fábrica de software", "Dados e analytics", "Merenda escolar".',
  'Responda só com o apelido, sem aspas e sem explicação.',
].join('\n');

/** Sugestão da IA (ou null se a IA estiver desligada ou falhar). */
async function sugerirIA(l) {
  if (!configurado()) return null;
  if (cache.has(l.id)) return cache.get(l.id);
  const assistente = require('./assistente');
  const pedido = assistente.criarMensagem({
    model: MODELO, max_tokens: 60, system: SISTEMA,
    messages: [{ role: 'user', content: `${l.orgao_sigla ? `Sigla já cadastrada: ${l.orgao_sigla}\n` : ''}Órgão: ${l.orgao_nome || '—'}\nUnidade: ${l.unidade_nome || '—'}\nLocal: ${[l.municipio, l.uf].filter(Boolean).join('/') || '—'}\nObjeto: ${String(l.objeto || '').slice(0, 600)}` }],
  }, { origem: 'apelido' });
  let tempo;
  const limite = new Promise((resolve) => { tempo = setTimeout(() => resolve(null), TEMPO_IA_MS); });
  try {
    const r = await Promise.race([pedido, limite]);
    if (!r) return null;
    const texto = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ');
    const apelido = limpar(texto.replace(/^["'“”]+|["'“”.]+$/g, '').split('\n')[0]);
    if (!apelido) return null;
    await guardarSiglaIA(l, apelido);
    if (cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(l.id, apelido);
    return apelido;
  } catch (e) {
    console.error('[apelido] IA:', e.message);
    return null;
  } finally { clearTimeout(tempo); }
}

/**
 * A sigla que a IA usou no apelido ("ANCINE – Desenvolvimento" → ANCINE) fica guardada no cadastro do órgão
 * (Plataforma > Órgãos) para os próximos editais dele. Só preenche quando o órgão ainda não tem sigla:
 * nunca troca uma sigla da tabela, do nome ou corrigida à mão.
 */
async function guardarSiglaIA(l, apelido) {
  if (!l.orgao_cnpj || l.orgao_sigla) return;
  const sigla = apelido.split(/\s+[–-]\s+/)[0].trim();
  if (!/^[A-Za-zÀ-ÿ0-9-]{2,14}$/.test(sigla) || (sigla.match(/[A-ZÀ-Ý]/g) || []).length < 2) return; // "Pref. Natal" não é sigla
  try {
    await require('./db').query("UPDATE orgaos SET sigla = $2, sigla_fonte = 'ia' WHERE cnpj = $1 AND sigla IS NULL", [l.orgao_cnpj, sigla]);
  } catch (e) { console.error('[apelido] sigla:', e.message); }
}

module.exports = { MAX, limpar, sugerirLocal, sugerirIA, configurado, siglaDeduzida, _interno: { orgaoCurto, assuntoCurto, siglaDoNome, guardarSiglaIA } };
