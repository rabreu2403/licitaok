'use strict';
/**
 * Nota de aderência (1 a 5) de cada edital para cada CNPJ participante.
 *
 * Só contam os produtos/serviços CONFIRMADOS do CNPJ (palavras-chave e categorias CATMAT/CATSER
 * escolhidas). Palavras GENÉRICAS (que aparecem em muitos editais, como "desenvolvimento",
 * "projetos", "oficinas") não bastam sozinhas para dar nota alta.
 *
 *   5  Aderência máxima: o objeto contém um produto/serviço composto (2+ palavras, ex.: "manutenção
 *      predial") escrito junto (na ordem, até 3 palavras no meio) ou 2+ produtos/serviços diferentes — sempre
 *      com pelo menos uma palavra específica. Expressão com as palavras espalhadas pelo objeto vale 3.
 *   4  Alta: o objeto contém um produto/serviço de uma palavra específica (ex.: "notebook").
 *   3  Média: o produto/serviço aparece só nas informações complementares, ou o objeto contém
 *      parte relevante (2+ palavras específicas) de um produto/serviço composto, ou o objeto contém
 *      inteira uma expressão do perfil (2+ palavras, ex.: "tecnologia da informação") cujas palavras só
 *      viraram genéricas por serem comuns na base. A lista automática de genéricas não derruba essa expressão.
 *   2  Baixa: o objeto só tem palavras genéricas dos produtos/serviços confirmados.
 *   1  Mínima: nenhum produto/serviço confirmado encontrado, ou o edital contém uma palavra de exclusão.
 *      Palavras das atividades (CNAE) sozinhas NÃO selecionam edital: só contam produtos/serviços confirmados.
 *
 * Palavras especiais (caixa no Perfil de oportunidades):
 *   ⭐ 5+  O edital tem uma palavra especial E um produto/serviço confirmado (nota 3 ou mais pelas regras acima):
 *          estrela azul, aderência máxima e alerta.
 *   "A ser verificado"  Tem palavra especial, mas nenhum produto/serviço confirmado: fica numa lista à parte.
 *
 * Fora das UFs de interesse da empresa, a nota cai 1 ponto (mínimo 1).
 * Licitante fora do perfil escolhido pela empresa (classificação jurídica, esfera, administração
 * direta/indireta) recebe nota 1.
 *
 * Catálogo Inteligente (catalogo_itens, gerado pela IA a partir de CNAE + site):
 *   - item CONFIRMADO: nome e sinônimos contam como produtos/serviços confirmados do CNPJ.
 *   - item SUGERIDO (ainda não revisado): se o objeto cita o item e não há produto/serviço confirmado
 *     (nota base 1 ou 2), o edital vai para "A verificar" em vez de sumir. A nota não sobe.
 *
 * Casos de sucesso (catalogo_casos, lidos dos documentos da empresa): edital parecido com um caso ganha +1
 *   (máximo 5) quando já tem produto/serviço confirmado, ou vai para "A verificar" quando não tem.
 * Atestados de clientes (menu Documentos, src/atestados.js) valem do mesmo jeito que os casos de sucesso.
 * Editais acompanhados (favoritos em análise, vai participar, proposta enviada, ganhou, perdeu) valem como casos
 *   automáticos: edital parecido (4+ palavras específicas em comum, semelhança ≥ LIMITE_ACOMPANHADO) ganha +1 ou vai
 *   para "A verificar". Nunca baixa a nota do perfil.
 *
 * Aprendizado: quando um usuário marca um edital como "sem relevância" para um CNPJ, o sistema
 *   - passa a dar nota 1 a editais parecidos com ele (mesmas palavras no objeto);
 *   - trata como genéricos os termos que o usuário apontou como insuficientes (termos_fracos);
 *   - exclui editais com as palavras que o usuário escolheu (palavras_excluir do CNPJ).
 * E quando 5 editais parecidos entre si são desconsiderados em "Fiquei na dúvida" (src/duvida.js), os próximos parecidos
 *   com o grupo vão a 1 (ou perdem 1 ponto, se citam produto/serviço confirmado).
 */
const db = require('./db');
const { sem } = require('./sources/text');
const licitante = require('./licitante');

const STOP = new Set(`a o as os de da do das dos e em no na nos nas para por com sem ou ao aos um uma
  comercio varejista atacadista servico servicos atividade atividades fabricacao outros outras nao especificados
  anteriormente exceto inclusive geral tipo produtos produto artigos materiais material contratacao empresa
  especializada prestacao aquisicao fornecimento registro preco precos eventual futura futuro objeto item itens
  conforme termo referencia edital anexo municipio municipal secretaria estado estadual federal publica publico
  lote lotes quantidade unidade unidades demanda atender atendimento necessidades sua seus suas`.split(/\s+/).filter(Boolean));

// Palavras que aparecem em editais de qualquer área. Sozinhas, não indicam aderência.
// (Além desta lista, o sistema marca como genérica toda palavra presente em muitos editais da base.)
const GENERICAS = new Set(`desenvolvimento desenvolver projeto projetos gestao apoio sistema sistemas tecnico tecnica tecnicos
  tecnicas especializado especializados especializadas profissional profissionais pessoa pessoas juridica juridicas fisica
  fisicas social sociais acoes acao programa programas oficina oficinas curso cursos evento eventos realizacao execucao
  implantacao operacao suporte manutencao instalacao consultoria assessoria solucao solucoes equipamento equipamentos
  insumos suprimentos diversos diversas geral gerais publicos publicas populacao municipios estado orgao orgaos
  credenciamento chamamento interessados interessadas pessoas fisicas atividade atividades obras obra reforma
  servicos servico locacao aquisicao contratacao emergencial continuado continuados`.split(/\s+/).filter(Boolean).map((w) => w));

// Consulta por PALAVRA INTEIRA no índice sem acento (ver busca_simples no schema), com as formas
// de plural e gênero: "notebook" -> (notebook | notebooks). "sap" casa "SAP." mas nunca "sapato".
function formas(palavra) {
  const s = sem(palavra).replace(/[^a-z0-9]/g, '');
  if (!s) return [];
  const k = raiz(s);
  const f = new Set([s, k, `${k}s`]);
  if (/([rz]|ch|sh|x)$/.test(k)) f.add(`${k}es`);
  if (/ao$/.test(k)) { const b = k.slice(0, -2); ['oes', 'aes', 'aos'].forEach((x) => f.add(b + x)); }
  const pl = { al: 'ais', el: 'eis', ol: 'ois', ul: 'uis' }[k.slice(-2)];
  if (pl) f.add(k.slice(0, -2) + pl);
  if (/m$/.test(k)) f.add(`${k.slice(0, -1)}ns`);
  if (/o$/.test(k) && k.length > 4) { const b = k.slice(0, -1); f.add(`${b}a`); f.add(`${b}as`); }
  return [...f].filter((x) => x.length >= 2);
}
// op '|' = qualquer palavra (busca de candidatos); op '&' = todas as palavras (busca livre).
function prefixQuery(palavras, op = '|') {
  const grupos = [...new Set(palavras.map((w) => sem(w).replace(/[^a-z0-9]/g, '')).filter((w) => w.length >= 2))]
    .map((w) => formas(w)).filter((f) => f.length);
  if (op === '&') return grupos.map((f) => `(${f.join(' | ')})`).join(' & ');
  return [...new Set(grupos.flat())].join(' | ');
}

// Palavra genérica? (lista fixa ou marcada pela frequência na base, em perfil.genericas)
function generica(palavra, perfil) {
  return GENERICAS.has(sem(palavra)) || (perfil && perfil.genericas && perfil.genericas.has(raiz(palavra)));
}
// Genérica só porque aparece em muitos editais da base (marcarGenericas): não é da lista fixa nem um
// termo que o usuário apontou como insuficiente. Numa expressão inteira do perfil, ela ainda conta.
function genericaDaBase(palavra, perfil) {
  if (!perfil || !perfil.genericas || GENERICAS.has(sem(palavra))) return false;
  const r = raiz(palavra);
  return perfil.genericas.has(r) && !(perfil.fracosUsuario && perfil.fracosUsuario.has(r));
}

// Forma canônica da palavra (singular, masculino, sem acento): "Gerenciáveis" -> "gerenciavel",
// "escolas" -> "escolo", "computadores" -> "computador", "manutenções" -> "manutencao".
// A comparação é sempre de palavra inteira: "SAP" nunca casa com "SAPATO".
const raizSemCache = (w) => {
  let s = sem(w).replace(/[^a-z0-9]/g, '');
  if (s.length <= 3) return s;
  if (/(oes|aes)$/.test(s)) s = `${s.slice(0, -3)}ao`;
  else if (/ais$/.test(s)) s = `${s.slice(0, -3)}al`;
  else if (/eis$/.test(s)) s = `${s.slice(0, -3)}el`;
  else if (/ois$/.test(s)) s = `${s.slice(0, -3)}ol`;
  else if (/uis$/.test(s)) s = `${s.slice(0, -3)}ul`;
  else if (/ns$/.test(s)) s = `${s.slice(0, -2)}m`;
  else if (/([rz]|ch|sh|x)es$/.test(s)) s = s.slice(0, -2); // computadores, luzes, switches
  else if (/[^s]s$/.test(s)) s = s.slice(0, -1);
  if (s.length > 4 && /a$/.test(s)) s = `${s.slice(0, -1)}o`;
  return s;
};
// Desempenho (dez/2026): o recálculo das notas chama raiz() e tokens() centenas de vezes por edital, sempre com as
// mesmas palavras. Guardar o resultado deixou o cálculo ~3x mais rápido (mesmas notas). Os caches são limpos ao
// passar do tamanho máximo, para não crescer sem fim.
const CACHE_MAX = 100_000;
const cacheRaiz = new Map();
const raiz = (w) => {
  let r = cacheRaiz.get(w);
  if (r === undefined) {
    r = raizSemCache(w);
    if (cacheRaiz.size >= CACHE_MAX) cacheRaiz.clear();
    cacheRaiz.set(w, r);
  }
  return r;
};

// Siglas curtas que viram as palavras por extenso (no perfil e no edital, do mesmo jeito). Antes "TI" (2 letras)
// era descartado, e "governança de TI" virava só "governança": dava nota 4 a cursos e congressos de governança
// (dez/2026). Agora "governança de TI" e "governança de tecnologia da informação" casam entre si e nada mais.
const SIGLAS = { ti: ['tecnologia', 'informacao'], tic: ['tecnologia', 'informacao', 'comunicacao'] };
function tokensSemCache(texto) {
  return sem(texto).split(/[^a-z0-9]+/).flatMap((w) => SIGLAS[w] || [w]).filter((w) => w.length > 2 && !STOP.has(w));
}
// Textos curtos (linhas do perfil, palavras) se repetem a cada edital: o resultado fica guardado, congelado
// (quem chama só lê a lista). Textos longos (objeto do edital) não entram no cache.
const cacheTokens = new Map();
function tokens(texto) {
  if (typeof texto !== 'string' || texto.length > 200) return tokensSemCache(texto);
  let r = cacheTokens.get(texto);
  if (r === undefined) {
    r = Object.freeze(tokensSemCache(texto));
    if (cacheTokens.size >= CACHE_MAX) cacheTokens.clear();
    cacheTokens.set(texto, r);
  }
  return r;
}
// Conjunto de radicais do texto (para comparação tolerante a plural/gênero: "notebooks" ~ "notebook").
function radicais(texto) {
  return new Set(tokens(texto).map(raiz));
}
function contem(conj, palavra) {
  return conj.has(raiz(palavra));
}

/**
 * perfil: { palavras: string[], excluir: string[], cnaes: string[] (descrições), ufs: string[] }
 * edital: { objeto, informacao_complementar, uf }
 * Retorna { nota, termos }.
 */
// Semelhança entre dois conjuntos de radicais (0 a 1).
function semelhanca(a, b) {
  if (!a.size || !b.size) return 0;
  let comuns = 0;
  for (const x of a) if (b.has(x)) comuns++;
  return comuns / (a.size + b.size - comuns);
}
const LIMITE_PARECIDO = 0.6;

// Palavras especiais só valem como palavra "solta" no texto: antes dela, início do texto, espaço/quebra
// de linha ou vírgula; depois, espaço/quebra de linha, ponto, vírgula ou fim do texto (pedido do Roberto).
// "PHP, Java e Python." casa "php"; "controlador.php?acao=" não casa (e links já são apagados antes).
const RE_DELIMITADA = /(?<=^|[\s,])[a-z0-9]+(?=[\s.,]|$)/g;
function radicaisDelimitados(texto) {
  return new Set((String(texto || '').match(RE_DELIMITADA) || []).filter((w) => w.length > 2 && !STOP.has(w)).map(raiz));
}
// Palavras especiais presentes no texto do edital (objeto + informações complementares).
function especiaisNoTexto(conj, perfil) {
  return (perfil.especiais || []).filter((e) => { const ws = tokens(e); return ws.length && ws.every((w) => contem(conj, w)); });
}

// Combinações: "switch & gerenciável & PoE" casa quando TODAS as partes aparecem em qualquer parte do texto.
function partesCombinacao(linha) {
  return String(linha || '').split('&').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
// As partes precisam estar PERTO umas das outras (até JANELA_COMBINACAO palavras do primeiro ao último
// trecho, no objeto seguido das informações complementares). Antes valia qualquer distância, e
// "desenvolvimento & software" casava "Subscrições do Software SUSE" por um "desenvolvimento" solto em outro
// parágrafo: 36 das 106 marcações "sem relevância" (dez/2026) tinham nota 5 por combinação.
const JANELA_COMBINACAO = 10; // palavras com significado (sem "de", "para" etc.); 10 não tirou nenhum acompanhado (simulação de 19/12)
function combinacoesNoTexto(conj, perfil, seq = null) {
  return (perfil.combinacoes || []).filter((c) => {
    // Palavras muito comuns (ex.: "materiais", "de") são ignoradas na comparação.
    const partes = partesCombinacao(c).filter((p) => tokens(p).length);
    if (!partes.length || !partes.every((p) => tokens(p).every((w) => contem(conj, w)))) return false;
    return !seq || janelaMinima(seq, partes.flatMap((p) => tokens(p).map(raiz))) <= JANELA_COMBINACAO;
  });
}
// Menor trecho da sequência de radicais (em número de palavras) que contém todos os radicais pedidos.
function janelaMinima(seq, alvos) {
  const precisa = new Set(alvos);
  const cont = new Map();
  let faltam = precisa.size;
  let melhor = Infinity;
  let ini = 0;
  for (let fim = 0; fim < seq.length; fim++) {
    const x = seq[fim];
    if (precisa.has(x)) { cont.set(x, (cont.get(x) || 0) + 1); if (cont.get(x) === 1) faltam--; }
    while (!faltam) {
      melhor = Math.min(melhor, fim - ini + 1);
      const y = seq[ini++];
      if (precisa.has(y)) { cont.set(y, cont.get(y) - 1); if (!cont.get(y)) faltam++; }
    }
  }
  return melhor;
}
// Expressão do perfil escrita junta no texto: as palavras na ordem, com no máximo MAX_ENTRE palavras entre
// uma e outra ("manutenção corretiva e evolutiva de software" casa "manutenção de software"). Espalhadas pelo
// objeto ("licenciamento de software, incluindo ... manutenção") não contam como a expressão inteira.
const MAX_ENTRE = 3;
function juntas(seq, ws) {
  const rs = ws.map(raiz);
  const busca = (i, pos) => {
    if (i === rs.length) return true;
    for (let j = pos + 1; j < seq.length && j <= pos + 1 + MAX_ENTRE; j++) if (seq[j] === rs[i] && busca(i + 1, j)) return true;
    return false;
  };
  for (let k = 0; k < seq.length; k++) if (seq[k] === rs[0] && busca(1, k)) return true;
  return false;
}
const sequencia = (texto) => tokens(texto).map(raiz);
// Normaliza a caixa do Perfil: uma regra por linha, partes separadas por " & ".
function parseCombinacoes(texto) {
  const vistas = new Set();
  const out = [];
  for (const linha of String(texto || '').split(/\r?\n/)) {
    const partes = partesCombinacao(linha);
    if (!partes.length) continue;
    const norm = partes.join(' & ').slice(0, 200);
    if (vistas.has(sem(norm))) continue;
    vistas.add(sem(norm));
    out.push(norm);
  }
  return out.slice(0, 100);
}

// Normaliza caractere a caractere (minúsculas, sem acento) mantendo as posições do texto original,
// para poder mostrar o trecho original onde cada palavra foi encontrada.
const cacheLetra = new Map();
function normalizarAlinhado(texto) {
  let out = '';
  for (const c of String(texto || '').split('')) {
    let n = cacheLetra.get(c);
    if (n === undefined) { n = (sem(c) || ' ')[0]; if (cacheLetra.size < 5000) cacheLetra.set(c, n); }
    out += n;
  }
  return out;
}
// Apaga links/URLs e e-mails do texto normalizado (trocando por espaços, para manter as posições):
// palavras dentro de "https://sei.ifce.edu.br/sei/controlador.php?acao=..." não contam para nenhuma regra.
const RE_LINKS = [
  /\b(?:https?|ftp):\/\/\S*/g,
  /\bwww\.\S*/g,
  /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g,
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:br|com|net|org|gov|edu|mil|leg|jus|mp|def|app|io)(?=$|[\s/:?#),;]|\.(?:\s|$))\S*/g,
];
function semLinks(textoNorm) {
  let t = textoNorm;
  for (const re of RE_LINKS) t = t.replace(re, (m) => {
    const fim = m.match(/[.,;:)]+$/); // pontuação colada no fim do link é da frase, não do link
    const corpo = fim ? m.slice(0, -fim[0].length) : m;
    return ' '.repeat(corpo.length) + (fim ? fim[0] : '');
  });
  return t;
}
// Partes do nome do órgão e da unidade com 2+ palavras ("Consórcio de Desenvolvimento dos Municípios Mineiros").
function nomesDoOrgao(edital) {
  const out = new Set();
  for (const nome of [edital.orgao_nome, edital.unidade_nome]) {
    for (const parte of String(nome || '').split(/\s+[-–—|/]\s+|[()]/)) {
      const ws = sem(parte).split(/[^a-z0-9]+/).filter(Boolean);
      if (ws.length >= 2) out.add(ws.join(' '));
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}
// Apaga do texto (normalizado) o nome do órgão/unidade quando ele aparece no objeto:
// "…que compõem o CODEMM Consórcio de Desenvolvimento dos Municípios Mineiros" não conta "desenvolvimento".
function semNomeDoOrgao(textoNorm, nomes) {
  let t = textoNorm;
  for (const n of nomes) {
    const re = new RegExp(`(^|[^a-z0-9])(${n.split(' ').join('[^a-z0-9]+')})(?=[^a-z0-9]|$)`, 'g');
    t = t.replace(re, (m, a, b) => a + ' '.repeat(b.length));
  }
  return t;
}
// Trecho original em volta da primeira ocorrência (palavra inteira) de `palavra`.
function trechoDe(original, limpo, palavra, estrito = false) {
  const alvo = tokens(palavra).map(raiz);
  if (!alvo.length) return null;
  const re = estrito ? new RegExp(RE_DELIMITADA.source, 'g') : /[a-z0-9]+/g;
  let m;
  while ((m = re.exec(limpo))) {
    if (raiz(m[0]) !== alvo[0]) continue;
    const ini = Math.max(0, m.index - 35);
    const fim = Math.min(original.length, m.index + m[0].length + 35);
    return `${ini > 0 ? '…' : ''}${original.slice(ini, fim).replace(/\s+/g, ' ').trim()}${fim < original.length ? '…' : ''}`;
  }
  return null;
}
function ondeAchou(edital, partes, estrito = false) {
  const out = [];
  for (const p of partes) {
    let t = null;
    for (const campo of ['objeto', 'informacao_complementar']) {
      t = trechoDe(String(edital[`${campo}_original`] ?? edital[campo] ?? ''), edital[`${campo}_limpo`] || '', p, estrito);
      if (t) break;
    }
    if (t) out.push(`${p}: "${t}"`);
  }
  return out.length ? ` Onde: ${out.join('; ')}.` : '';
}

// Nota final: a das regras abaixo, ajustada pelos grupos desconsiderados em "Fiquei na dúvida".
function calcularNota(edital, perfil) {
  return ajustarPorGrupos(calcularNotaBase(edital, perfil), edital, perfil);
}

// Dois editais tratam do mesmo assunto? Objetos quase iguais (LIMITE_PARECIDO), ou 3+ palavras específicas em comum que
// são boa parte dos dois (Dice). Calibrado em 22/12/2026 com os editais em dúvida na produção: 0,35 atingia um edital
// acompanhado; 0,45, nenhum dos 14.
const LIMITE_GRUPO = 0.45;
const MIN_COMUNS_GRUPO = 3;
function parecidos(a, b, perfil) {
  if (semelhanca(a, b) >= LIMITE_PARECIDO) return true;
  const x = especificasDe(a, perfil);
  const y = especificasDe(b, perfil);
  const comuns = [...x].filter((w) => y.has(w)).length;
  return comuns >= MIN_COMUNS_GRUPO && (2 * comuns) / (x.size + y.size) >= LIMITE_GRUPO;
}

// Grupos de editais parecidos entre si que a empresa desconsiderou (src/duvida.js, pedido do Roberto, 2026-12-22):
// edital parecido com MIN_DO_GRUPO deles perde pontuação. Sem produto/serviço confirmado (nota 1 ou 2), vai a 1 e sai de
// "Fiquei na dúvida"; com produto confirmado perde só 1 ponto, porque a semelhança pode ser só do texto padrão
// ("com dedicação exclusiva de mão de obra").
const MIN_DO_GRUPO = 3;
function ajustarPorGrupos(r, edital, perfil) {
  if (!(perfil.grupos || []).length || (r.nota <= 1 && !r.verificar)) return r;
  if (edital.id != null && (perfil.acompanhados || []).some((k) => String(k.licitacaoId) === String(edital.id))) return r;
  const obj = radicais(edital.objeto);
  const g = perfil.grupos.find((x) => x.editais.filter((e) => parecidos(obj, e.radicais, perfil)).length >= MIN_DO_GRUPO);
  if (!g) return r;
  const porque = `parecido com um grupo de ${g.editais.length} editais desconsiderados em "Fiquei na dúvida" (ex.: "${String(g.editais[0].objeto).replace(/\s+/g, ' ').slice(0, 90)}")`;
  if (r.nota <= 2) return { nota: 1, termos: r.termos, especiais: [], catalogo: [], verificar: false, motivo: `Nota 1: ${porque}.` };
  return { ...r, nota: r.nota - 1, motivo: `${r.motivo} Nota -1: ${porque}.` };
}

function calcularNotaBase(edital0, perfil) {
  // O nome do órgão/unidade escrito dentro do objeto não conta para produtos, especiais e combinações.
  const nomes = nomesDoOrgao(edital0);
  // Links/URLs nunca contam (nem para produtos, especiais, combinações ou exclusões).
  const objSemLinks = semLinks(normalizarAlinhado(edital0.objeto));
  const limpoObj = semNomeDoOrgao(objSemLinks, nomes);
  const limpoInfo = semNomeDoOrgao(semLinks(normalizarAlinhado(edital0.informacao_complementar)), nomes);
  const edital = { ...edital0, objeto: limpoObj, informacao_complementar: limpoInfo,
    objeto_completo: objSemLinks,
    objeto_original: edital0.objeto || '', informacao_complementar_original: edital0.informacao_complementar || '',
    objeto_limpo: limpoObj, informacao_complementar_limpo: limpoInfo };
  const conj = new Set([...radicais(edital.objeto), ...radicais(edital.informacao_complementar)]);
  const combos = combinacoesNoTexto(conj, perfil, [...sequencia(edital.objeto), ...sequencia(edital.informacao_complementar)]);
  let r = calcularBase(edital, perfil);
  // Combinação de palavras prevalece sobre as palavras excluídas (do Perfil ou vindas de "sem relevância"),
  // pedido do Roberto. Perfil do licitante e editais parecidos com um marcado como sem relevância continuam valendo.
  let sobrepos = '';
  if (r.final && r.exclusoes && combos.length) {
    sobrepos = ` A combinação prevaleceu sobre a palavra excluída ${r.exclusoes.map((e) => `"${e}"`).join(', ')}.`;
    r = calcularBase(edital, { ...perfil, excluir: [] });
  }
  if (r.final) return { nota: r.nota, termos: r.termos, motivo: r.motivo, especiais: [], catalogo: [], verificar: false };
  const conjEsp = new Set([...radicaisDelimitados(edital.objeto), ...radicaisDelimitados(edital.informacao_complementar)]);
  const palavrasEsp = especiaisNoTexto(conjEsp, perfil);
  const listaEsp = palavrasEsp.map((e) => `"${e}"`).join(', ');
  // Casos de sucesso parecidos com o edital (Catálogo Inteligente, etapa 2).
  // Editais que a equipe acompanha também ensinam (aprendizado positivo, dez/2026): um edital parecido sobe +1
  // ou vai para "A verificar", do mesmo jeito que um caso de sucesso. Nunca baixa a nota do perfil.
  const doCatalogo = casosNoObjeto(edital, perfil);
  const sucesso = doCatalogo.filter((k) => k.tipo !== 'atestado');
  const atest = doCatalogo.filter((k) => k.tipo === 'atestado');
  const acomp = acompanhadosNoObjeto(edital, perfil);
  const casos = [...sucesso, ...atest, ...acomp];
  const txtCasos = [
    sucesso.length ? `parecido com o caso de sucesso ${sucesso.map(rotuloCaso).join('; ')}` : '',
    atest.length ? `parecido com o atestado de capacidade técnica de ${atest.map(rotuloCaso).join('; ')}` : '',
    acomp.length ? `parecido com ${acomp.length > 1 ? 'os editais acompanhados' : 'o edital acompanhado'} ${acomp.map((k) => `"${k.titulo}" (${ROTULO_STATUS[k.status] || k.status})`).join('; ')}` : '',
  ].filter(Boolean).join(' e ');
  const motivoCasos = casos.length ? ` Também ${txtCasos}.` : '';
  const nomesCasos = [...sucesso.map((k) => `Caso: ${k.titulo}`), ...atest.map((k) => `Atestado: ${k.titulo}`), ...acomp.map((k) => `Acompanhado: ${k.titulo}`)];
  // Palavra especial + produto confirmado: 5+ com estrela (vale mais que a combinação).
  if (palavrasEsp.length && r.notaBase >= 3) {
    return { nota: 5, termos: r.termos, especiais: palavrasEsp, catalogo: [], verificar: false,
      motivo: `⭐ 5+: palavra especial ${listaEsp} com produto/serviço confirmado. ${r.motivoBase}${ondeAchou(edital, palavrasEsp, true)}${sobrepos}${motivoCasos}` };
  }
  // Combinação de palavras (Perfil): quando a linha bate, nota 5 direto (pedido do Roberto).
  if (combos.length) {
    return { nota: 5, termos: r.termos, especiais: [], catalogo: [], verificar: false,
      motivo: `Nota 5: combinação ${combos.map((e) => `"${e}"`).join(', ')} encontrada no texto do edital.${ondeAchou(edital, [...new Set(combos.flatMap((c) => partesCombinacao(c).filter((p) => tokens(p).length)))])}${sobrepos}${motivoCasos}` };
  }
  // Item sugerido do Catálogo Inteligente no objeto, sem produto/serviço confirmado: "A verificar".
  const cat = r.notaBase <= 2 ? catalogoNoObjeto(edital, perfil) : [];
  const motivoCat = cat.length
    ? ` O objeto cita ${cat.map((x) => `"${x.termo}"${sem(x.termo) !== sem(x.nome) ? ` (item "${x.nome}")` : ''}`).join(', ')}, sugerido pelo Catálogo Inteligente a partir ${{ site: 'do site da empresa', documento: 'de um documento da empresa' }[cat[0].origem] || 'das atividades (CNAE)'} e ainda não confirmado. Confirme ou recuse o item no Catálogo.${ondeAchou(edital, cat.map((x) => x.termo))}`
    : '';
  if (palavrasEsp.length) {
    return { nota: r.nota, termos: r.termos, especiais: palavrasEsp, catalogo: [...cat.map((x) => x.nome), ...nomesCasos], verificar: true,
      motivo: `A ser verificado: palavra de interesse ${listaEsp} localizada, sem produto/serviço confirmado.${ondeAchou(edital, palavrasEsp, true)}${motivoCat}${motivoCasos}` };
  }
  if (cat.length) {
    return { nota: r.nota, termos: r.termos, especiais: [], catalogo: [...cat.map((x) => x.nome), ...nomesCasos], verificar: true,
      motivo: `A ser verificado.${motivoCat}${motivoCasos}` };
  }
  if (casos.length && r.notaBase <= 2) {
    return { nota: r.nota, termos: r.termos, especiais: [], catalogo: nomesCasos, verificar: true,
      motivo: `A ser verificado: ${txtCasos}, mas sem produto/serviço confirmado do CNPJ.${ondeAchou(edital, casos.flatMap((k) => k.achados))}` };
  }
  if (casos.length) {
    const nota = Math.min(5, r.nota + 1);
    return { nota, termos: r.termos, especiais: [], catalogo: [], verificar: false,
      motivo: `${r.motivo}${nota > r.nota ? ' Nota +1:' : ' Também'} ${txtCasos}.` };
  }
  return { nota: r.nota, termos: r.termos, motivo: r.motivo, especiais: [], catalogo: [], verificar: false };
}

const ROTULO_STATUS = { em_analise: 'em análise', vai_participar: 'vai participar', proposta_enviada: 'proposta enviada', ganhou: 'ganhou', perdeu: 'perdeu' };

// Acompanhados parecidos com o edital: dividem com ele 3+ palavras específicas (não genéricas) e a semelhança
// (Dice) entre as palavras específicas dos dois objetos passa de LIMITE_ACOMPANHADO. O próprio edital não conta.
// Retorna [{ titulo, status, achados }].
const LIMITE_ACOMPANHADO = 0.35; // 0,35 e 4 palavras: na simulação de 19/12 pôs em "A verificar" os 2 editais de governança de TI acompanhados que o perfil não achava
const MIN_COMUNS_ACOMP = 4;
// Palavras específicas para comparar objetos: tira as da lista fixa e as comuns na base (mais de 2% dos editais).
// Os termos fracos do usuário continuam valendo aqui: "tecnologia da informação" não basta para dar nota, mas
// ajuda a dizer que dois editais tratam do mesmo assunto.
function especificasDe(conj, perfil) {
  const base = (x) => perfil.genericas && perfil.genericas.has(x) && !(perfil.fracosUsuario && perfil.fracosUsuario.has(x));
  return new Set([...conj].filter((x) => x.length > 3 && !GENERICAS.has(x) && !STOP.has(x) && !base(x)));
}
function acompanhadosNoObjeto(edital, perfil) {
  const lista = perfil.acompanhados || [];
  if (!lista.length) return [];
  const obj = especificasDe(radicais(edital.objeto), perfil);
  if (obj.size < MIN_COMUNS_ACOMP) return [];
  const out = [];
  for (const k of lista) {
    if (edital.id != null && String(k.licitacaoId) === String(edital.id)) continue;
    const esp = especificasDe(k.radicais, perfil);
    const comuns = [...esp].filter((x) => obj.has(x));
    if (comuns.length >= MIN_COMUNS_ACOMP && (2 * comuns.length) / (esp.size + obj.size) >= LIMITE_ACOMPANHADO) {
      out.push({ titulo: k.titulo, status: k.status, achados: [], semelhanca: (2 * comuns.length) / (esp.size + obj.size) });
    }
  }
  return out.sort((a, b) => b.semelhanca - a.semelhanca).slice(0, 2);
}

const rotuloCaso = (k) => `"${k.titulo}"${[k.orgao, k.ano].filter(Boolean).length ? ` (${[k.orgao, k.ano].filter(Boolean).join(', ')})` : ''}`;

// Casos de sucesso parecidos com o edital: o objeto cita uma das expressões do caso (palavra inteira, com
// palavra específica) ou divide com o objeto do caso 3+ palavras específicas que são a maior parte dele.
// Retorna [{ titulo, orgao, ano, achados }].
const MIN_COMUNS_CASO = 3;
function casosNoObjeto(edital, perfil) {
  const casos = perfil.casos || [];
  if (!casos.length) return [];
  const obj = radicais(edital.objeto);
  const out = [];
  for (const k of casos) {
    const achados = (k.termos || []).filter((t) => { const ws = tokens(t); return ws.length && ws.every((w) => contem(obj, w)) && ws.some((w) => !generica(w, perfil)); });
    let parecido = achados.length > 0;
    if (!parecido) {
      const esp = [...(k.radicais || [])].filter((x) => x.length > 3 && !GENERICAS.has(x) && !(perfil.genericas && perfil.genericas.has(x)));
      const comuns = esp.filter((x) => obj.has(x));
      parecido = comuns.length >= MIN_COMUNS_CASO && comuns.length / esp.length >= 0.6;
    }
    if (parecido) out.push({ titulo: k.titulo, orgao: k.orgao, ano: k.ano, achados, tipo: k.tipo });
  }
  return out.slice(0, 3);
}

// Itens sugeridos do catálogo cujo nome ou sinônimo aparece inteiro no objeto, com pelo menos uma palavra
// específica (não genérica). Retorna [{ nome, termo, origem }].
function catalogoNoObjeto(edital, perfil) {
  const sug = perfil.catalogoSugerido || [];
  if (!sug.length) return [];
  const obj = radicais(edital.objeto);
  const out = [];
  for (const it of sug) {
    for (const termo of [it.nome, ...(it.sinonimos || [])]) {
      const ws = tokens(termo);
      if (ws.length && ws.every((w) => contem(obj, w)) && ws.some((w) => !generica(w, perfil))) {
        out.push({ nome: it.nome, termo, origem: it.origem });
        break;
      }
    }
  }
  return out.slice(0, 5);
}

function calcularBase(edital, perfil) {
  const obj = radicais(edital.objeto);
  const seqObj = sequencia(edital.objeto);
  // Exclusões e "parecida com rejeitada" olham o texto completo (inclusive o nome do órgão).
  const objCompleto = radicais(edital.objeto_completo ?? edital.objeto_original ?? edital.objeto);
  const info = radicais(edital.informacao_complementar);
  const linhas = (perfil.palavras || []).map((l) => ({ txt: l, ws: tokens(l) })).filter((l) => l.ws.length);

  const exclusoes = (perfil.excluir || []).filter((ex) => {
    const ws = tokens(ex);
    return ws.length && ws.every((w) => contem(objCompleto, w));
  });
  if (exclusoes.length) return { final: true, nota: 1, termos: [], exclusoes, motivo: `Contém a palavra de exclusão "${exclusoes[0]}".` };
  if (perfil.licitante && edital.licitante && !licitante.dentroDoPerfil(edital.licitante, perfil.licitante)) {
    return { final: true, nota: 1, termos: [], motivo: `Licitante fora do perfil da empresa: ${licitante.rotulo(edital.licitante)}.` };
  }
  for (const r of perfil.rejeitados || []) {
    if (semelhanca(objCompleto, r.radicais) >= LIMITE_PARECIDO) {
      return { final: true, nota: 1, termos: [], motivo: `Parecida com uma licitação marcada como sem relevância: "${String(r.objeto || '').slice(0, 120)}".` };
    }
  }

  const noObjeto = []; // casou inteira no objeto, com pelo menos uma palavra específica
  const fracas = [];   // casou só com palavras genéricas
  const frases = [];   // expressão inteira do perfil, genérica só pela frequência na base (vale 3)
  const soInfo = [];
  const parcial = [];
  for (const l of linhas) {
    const especificas = l.ws.filter((w) => !generica(w, perfil));
    const achadas = l.ws.filter((w) => contem(obj, w));
    const achadasEsp = especificas.filter((w) => contem(obj, w));
    // Expressão de 2+ palavras espalhada pelo objeto vale como "parte" (nota 3), não como a expressão inteira.
    if (achadas.length === l.ws.length && l.ws.length >= 2 && !juntas(seqObj, l.ws)) {
      if (achadasEsp.length) parcial.push(l);
      else fracas.push(l);
    } else if (achadas.length === l.ws.length) {
      if (achadasEsp.length) noObjeto.push(l);
      else if (l.ws.length >= 2 && l.ws.some((w) => genericaDaBase(w, perfil))
        && !l.ws.some((w) => perfil.fracosUsuario && perfil.fracosUsuario.has(raiz(w)))) frases.push(l);
      else fracas.push(l);
    } else if (especificas.length && l.ws.every((w) => contem(info, w) || contem(obj, w))) soInfo.push(l);
    else if (achadasEsp.length >= 2 && achadas.length / l.ws.length >= 0.5) parcial.push(l);
  }

  let nota;
  let termos;
  let motivo;
  const lista = (ls) => ls.slice(0, 5).map((l) => `"${l.txt}"`).join(', ');
  const composta = (l) => l.ws.length >= 2;
  if (noObjeto.length >= 2 || noObjeto.some(composta)) {
    nota = 5; termos = noObjeto;
    motivo = noObjeto.length >= 2 ? `O objeto cita ${noObjeto.length} produtos/serviços do CNPJ: ${lista(noObjeto)}.`
      : `O objeto cita o produto/serviço ${lista(noObjeto.filter(composta))} por completo.`;
  } else if (noObjeto.length === 1) {
    nota = 4; termos = noObjeto; motivo = `O objeto cita o produto/serviço ${lista(noObjeto)}.`;
  } else if (soInfo.length || parcial.length || frases.length) {
    nota = 3; termos = [...soInfo, ...parcial, ...frases];
    motivo = soInfo.length ? `${lista(soInfo)} aparece só nas informações complementares.`
      : parcial.length ? `O objeto cita parte de ${lista(parcial)}.`
        : `O objeto cita a expressão ${lista(frases)} do perfil (palavras comuns em muitos editais).`;
  } else {
    // Palavras das atividades (CNAE) não contam: só produtos/serviços confirmados.
    nota = fracas.length ? 2 : 1;
    termos = fracas;
    motivo = fracas.length ? `Só palavras genéricas em comum: ${lista(fracas)}.`
      : 'Nenhum produto/serviço confirmado do CNPJ aparece no edital.';
  }
  const notaBase = nota;
  const motivoBase = motivo;
  if (nota > 1 && perfil.ufs && perfil.ufs.length && edital.uf && !perfil.ufs.includes(edital.uf)) {
    nota -= 1; motivo += ` Nota reduzida em 1 por estar fora das UFs de interesse (${edital.uf}).`;
  }
  return { nota, notaBase, motivoBase, termos: termos.map((l) => l.txt).slice(0, 8), motivo };
}

// ----------------------------------------------------------------------------------------------
// Cálculo em lote no banco
// ----------------------------------------------------------------------------------------------
// Grava a nota de um edital × CNPJ (nota 1 sem "a verificar" = sem registro). Retorna true se gravou.
// Edital marcado como "sem relevância" para o CNPJ nunca ganha nota gravada, mesmo que o cálculo tenha
// usado um perfil carregado antes da marcação (recálculo longo em andamento): a conferência é feita aqui,
// na hora de gravar, direto na tabela irrelevantes.
async function gravar(c, licitacaoId, cnpjId, companyId, { nota, termos, motivo, especiais, verificar, catalogo = [] }) {
  if (nota >= 2 || verificar) {
    const { rowCount } = await c.query(
      `INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo, especiais, verificar, catalogo)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9
        WHERE NOT EXISTS (SELECT 1 FROM irrelevantes i WHERE i.cnpj_id = $2 AND i.licitacao_id = $1)
       ON CONFLICT (licitacao_id, cnpj_id) DO UPDATE SET nota = EXCLUDED.nota, termos = EXCLUDED.termos,
         motivo = EXCLUDED.motivo, especiais = EXCLUDED.especiais, verificar = EXCLUDED.verificar,
         catalogo = EXCLUDED.catalogo, calculado_em = now()`,
      [licitacaoId, cnpjId, companyId, nota, termos, motivo, especiais, verificar, catalogo || []]);
    if (rowCount) return true;
  }
  await c.query('DELETE FROM aderencias WHERE licitacao_id = $1 AND cnpj_id = $2', [licitacaoId, cnpjId]);
  return false;
}

// Grava as notas de um lote de editais de um CNPJ em 2 consultas (antes era 1 ou 2 por edital: com ~27 mil candidatos
// por CNPJ, o recálculo do zero levava horas na produção, dez/2026). Mesma regra de gravar(): nota 1 sem "a verificar"
// e edital marcado como "sem relevância" ficam sem linha. itens = [{ id, nota: {nota, termos, motivo, ...} }].
// Retorna quantos foram gravados.
async function gravarLote(c, cnpjId, companyId, itens) {
  if (!itens.length) return 0;
  const vale = itens.filter((x) => x.nota.nota >= 2 || x.nota.verificar);
  let gravados = new Set();
  if (vale.length) {
    const dados = vale.map(({ id, nota: n }) => ({ id: String(id), nota: n.nota, termos: n.termos || [], motivo: n.motivo || null,
      especiais: n.especiais || [], verificar: !!n.verificar, catalogo: n.catalogo || [] }));
    const { rows } = await c.query(
      `INSERT INTO aderencias (licitacao_id, cnpj_id, company_id, nota, termos, motivo, especiais, verificar, catalogo)
       SELECT x.id, $2, $3, x.nota, ARRAY(SELECT jsonb_array_elements_text(x.termos)), x.motivo,
              ARRAY(SELECT jsonb_array_elements_text(x.especiais)), x.verificar, ARRAY(SELECT jsonb_array_elements_text(x.catalogo))
         FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, nota int, termos jsonb, motivo text, especiais jsonb, verificar boolean, catalogo jsonb)
        WHERE NOT EXISTS (SELECT 1 FROM irrelevantes i WHERE i.cnpj_id = $2 AND i.licitacao_id = x.id)
       ON CONFLICT (licitacao_id, cnpj_id) DO UPDATE SET nota = EXCLUDED.nota, termos = EXCLUDED.termos,
         motivo = EXCLUDED.motivo, especiais = EXCLUDED.especiais, verificar = EXCLUDED.verificar,
         catalogo = EXCLUDED.catalogo, calculado_em = now()
       RETURNING licitacao_id`, [JSON.stringify(dados), cnpjId, companyId]);
    gravados = new Set(rows.map((r) => String(r.licitacao_id)));
  }
  const apagar = itens.map((x) => String(x.id)).filter((id) => !gravados.has(id));
  if (apagar.length) await c.query('DELETE FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = ANY($2::bigint[])', [cnpjId, apagar]);
  return gravados.size;
}

// Calcula fn(item) para cada item, devolvendo a vez ao site a cada ~10 ms de processamento. O cálculo das notas é
// JavaScript puro e roda no processo do site: num lote de 1000 editais, o Node ficava 8 a 12 s sem atender ninguém
// (medido em /diag/processo em 20/12/2026, durante um recálculo do zero). Assim as páginas são atendidas no meio.
const FATIA_MS = 10;
async function calcularCedendo(itens, fn) {
  const out = [];
  let inicio = Date.now();
  for (const x of itens) {
    out.push(fn(x));
    if (Date.now() - inicio >= FATIA_MS) {
      await new Promise((ok) => setImmediate(ok));
      inicio = Date.now();
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------------------
const MAX_ACOMPANHADOS = 200; // acompanhados mais recentes que ensinam o perfil (aprendizado positivo)
const JANELA_DIAS = 60; // ao (re)calcular do zero, considera editais atualizados nos últimos N dias

// [{ grupo, objeto }] -> [{ editais: [{ objeto, radicais }] }]
function agrupar(linhas) {
  const m = new Map();
  for (const x of linhas) {
    if (!x.objeto) continue;
    if (!m.has(x.grupo)) m.set(x.grupo, { editais: [] });
    m.get(x.grupo).editais.push({ objeto: x.objeto, radicais: radicais(x.objeto) });
  }
  return [...m.values()];
}

async function carregarPerfis(companyId) {
  const { rows } = await db.query(
    `SELECT e.id, e.company_id, e.cnpj, e.razao_social, e.cnaes, e.palavras_chave AS p_cnpj, e.pontuado_ate,
            e.termos_fracos, e.palavras_excluir AS excluir_cnpj, e.pontuado_assinatura,
            c.palavras_chave AS p_emp, c.palavras_excluir, c.ufs_interesse, c.palavras_especiais, c.palavras_combinadas,
            c.licitante_classificacoes, c.licitante_esferas, c.licitante_administracoes,
            (SELECT coalesce(array_agg(i.objeto), '{}') FROM irrelevantes i WHERE i.cnpj_id = e.id) AS rejeitados,
            (SELECT coalesce(json_agg(json_build_object('nome', ci.nome, 'sinonimos', ci.sinonimos, 'status', ci.status, 'origem', ci.origem) ORDER BY ci.id), '[]')
               FROM catalogo_itens ci WHERE ci.cnpj_id = e.id AND ci.status <> 'recusado') AS catalogo,
            (SELECT coalesce(json_agg(json_build_object('titulo', k.titulo, 'orgao', k.orgao, 'ano', k.ano, 'objeto', k.objeto, 'termos', k.termos) ORDER BY k.id), '[]')
               FROM catalogo_casos k WHERE k.cnpj_id = e.id AND k.ativo) AS casos,
            (SELECT coalesce(json_agg(json_build_object('titulo', d.cliente, 'ano', extract(year FROM d.emitido_em)::int, 'objeto', d.objeto, 'termos', d.termos, 'tipo', 'atestado') ORDER BY d.id), '[]')
               FROM documentos_empresa d WHERE d.company_id = e.company_id AND d.cnpj_id = e.id AND d.tipo = 'atestados' AND d.ativo
                AND d.objeto IS NOT NULL AND d.cliente IS NOT NULL) AS atestados,
            (SELECT coalesce(json_agg(json_build_object('id', x.licitacao_id, 'objeto', x.objeto, 'status', x.status) ORDER BY x.licitacao_id), '[]')
               FROM (SELECT f.licitacao_id, l.objeto, f.status FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
                      WHERE f.company_id = e.company_id -- todos os CNPJs: a empresa decidiu acompanhar
                        AND f.status IN ('em_analise', 'vai_participar', 'proposta_enviada', 'ganhou', 'perdeu')
                      ORDER BY f.created_at DESC LIMIT ${MAX_ACOMPANHADOS}) x) AS acompanhados,
            (SELECT coalesce(json_agg(json_build_object('grupo', d.aprendido_em, 'objeto', l.objeto) ORDER BY d.aprendido_em, d.licitacao_id), '[]')
               FROM duvida_decisoes d JOIN licitacoes l ON l.id = d.licitacao_id
              WHERE d.cnpj_id = e.id AND d.aprendido_em IS NOT NULL) AS desconsiderados
       FROM empresa_cnpjs e JOIN companies c ON c.id = e.company_id
      ${companyId ? 'WHERE e.company_id = $1' : ''}`,
    companyId ? [companyId] : [],
  );
  return rows.map((r) => {
    const mapa = new Map();
    const cat = r.catalogo || [];
    const confirmados = cat.filter((i) => i.status === 'confirmado').flatMap((i) => [i.nome, ...(i.sinonimos || [])]);
    for (const p of [...(r.p_cnpj || []), ...(r.p_emp || []), ...confirmados]) if (!mapa.has(sem(p))) mapa.set(sem(p), p);
    const jaConta = new Set(mapa.keys());
    return {
      cnpjId: r.id, companyId: r.company_id, pontuadoAte: r.pontuado_ate, assinatura: r.pontuado_assinatura,
      perfil: {
        palavras: [...mapa.values()], excluir: [...(r.palavras_excluir || []), ...(r.excluir_cnpj || [])], ufs: r.ufs_interesse || [],
        cnaes: (r.cnaes || []).map((c) => c.descricao),
        genericas: new Set((r.termos_fracos || []).flatMap(tokens).map(raiz)),
        fracosUsuario: new Set((r.termos_fracos || []).flatMap(tokens).map(raiz)),
        rejeitados: (r.rejeitados || []).filter(Boolean).map((o) => ({ objeto: o, radicais: radicais(o) })),
        especiais: r.palavras_especiais || [],
        combinacoes: r.palavras_combinadas || [],
        // Casos de sucesso (etapa 2): edital parecido ganha +1 ou vai para "A verificar".
        casos: [...(r.casos || []), ...(r.atestados || [])].map((k) => ({ ...k, termos: k.termos || [], radicais: radicais(k.objeto) })),
        // Editais acompanhados (aprendizado positivo): parecidos sobem +1 ou vão para "A verificar".
        acompanhados: (r.acompanhados || []).filter((k) => k.objeto).map((k) => ({
          licitacaoId: k.id, status: k.status, titulo: String(k.objeto).replace(/\s+/g, ' ').slice(0, 90), objeto: k.objeto, radicais: radicais(k.objeto) })),
        // Grupos de parecidos desconsiderados em "Fiquei na dúvida": baixam a nota dos próximos (ajustarPorGrupos).
        grupos: agrupar(r.desconsiderados || []),
        // Itens sugeridos (não revisados) que ainda não são produto/serviço confirmado.
        catalogoSugerido: cat.filter((i) => i.status === 'sugerido' && !jaConta.has(sem(i.nome)))
          .map((i) => ({ nome: i.nome, sinonimos: i.sinonimos || [], origem: i.origem })),
        licitante: { classificacoes: r.licitante_classificacoes || [], esferas: r.licitante_esferas || [], administracoes: r.licitante_administracoes || [] },
      },
    };
  });
}

/**
 * Calcula a aderência dos editais novos/atualizados para todos os CNPJs (ou só os da empresa).
 * recalcular=true ignora o que já foi calculado (usado quando o perfil muda).
 */
// Execuções são enfileiradas (uma por vez) para evitar corrida entre recálculos simultâneos.
let fila = Promise.resolve();
function pontuar(opts = {}) {
  const run = fila.then(() => pontuarAgora(opts));
  fila = run.catch(() => {});
  return run;
}

// Uma palavra presente em mais que esta fração dos editais da base é tratada como genérica.
const LIMITE_GENERICA = 0.02;
const MIN_BASE = 500; // abaixo disso a base é pequena demais para medir frequência

// Proporção da base em que cada radical aparece (palavra genérica = aparece em muita coisa). Contar exige ler a
// tabela licitacoes inteira (~80 ms por palavra em dez/2026); antes isso rodava a cada abertura de edital, uma vez
// por palavra do perfil (~1,5 s por tela). A proporção muda devagar: fica guardada por 6 horas e é a mesma para a
// tela do edital e para o cálculo em lote (assim os dois chegam à mesma nota).
const GENERICAS_VALIDADE = 6 * 3600_000;
const proporcoes = new Map(); // radical -> { p, em }
let totalBase = null; // { n, em }

// Passadas as 6 horas, a tela continua com as proporções antigas enquanto as novas são contadas em segundo plano. Antes
// a primeira pessoa a abrir um edital esperava a contagem de todas as palavras do perfil.
let renovando = null;
async function contarBase() {
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM licitacoes');
  return { n, em: Date.now() };
}
async function proporcao(radical, consulta, n) {
  const { rows: [c] } = await db.query("SELECT count(*)::int AS n FROM licitacoes WHERE busca_simples @@ to_tsquery('simple', $1)", [consulta]);
  return { p: c.n / n, consulta };
}
async function renovarProporcoes() {
  const base = totalBase;
  const nova = await contarBase();
  const novas = new Map();
  for (const [r, { consulta }] of [...proporcoes]) novas.set(r, await proporcao(r, consulta, nova.n));
  if (totalBase !== base) return; // esquecer() no meio: descarta
  for (const [r, x] of novas) proporcoes.set(r, x);
  totalBase = nova;
}

async function marcarGenericas(perfis) {
  if (!totalBase) totalBase = await contarBase();
  else if (Date.now() - totalBase.em > GENERICAS_VALIDADE && !renovando) {
    renovando = renovarProporcoes().catch((e) => console.error('[aderencia] palavras genéricas:', e.message)).finally(() => { renovando = null; });
  }
  const { n } = totalBase;
  if (n < MIN_BASE) return;
  for (const p of perfis) {
    p.perfil.genericas = p.perfil.genericas || new Set();
    for (const w of new Set(p.perfil.palavras.flatMap(tokens))) {
      const r = raiz(w);
      if (r.length < 3) continue;
      if (!proporcoes.has(r)) proporcoes.set(r, await proporcao(r, prefixQuery([w]), n));
      if (proporcoes.get(r).p > LIMITE_GENERICA) p.perfil.genericas.add(raiz(w));
    }
  }
}
marcarGenericas.esquecer = () => { totalBase = null; proporcoes.clear(); };

// Mude este número sempre que a regra de cálculo da nota mudar: todas as notas são recalculadas.
const VERSAO_REGRA = 9; // 9: órgão sem CNPJ na fonte é classificado pelo nome (prefeitura = Direta); 7: expressões e combinações só valem com as palavras perto; 8: acompanhados parecidos ensinam e "TI" = tecnologia da informação

// Assinatura de tudo que entra na nota de um CNPJ (perfil, palavras genéricas da base, versão da regra).
// Se mudar, as notas antigas deixam de valer e o CNPJ é recalculado do zero. Antes só os editais novos
// eram calculados, e uma nota antiga (ex.: 3, de quando "tecnologia" ainda não era genérica) ficava na
// lista mesmo sem o edital ter mais relação com o perfil.
function assinatura(perfil) {
  const ord = (a) => [...(a || [])].map(String).sort();
  const dados = {
    v: VERSAO_REGRA,
    palavras: ord(perfil.palavras), excluir: ord(perfil.excluir), ufs: ord(perfil.ufs),
    genericas: ord(perfil.genericas), rejeitados: ord((perfil.rejeitados || []).map((r) => r.objeto)),
    especiais: ord(perfil.especiais), combinacoes: ord(perfil.combinacoes),
    catalogo: ord((perfil.catalogoSugerido || []).map((i) => [i.nome, ...i.sinonimos].join('|'))),
    casos: ord((perfil.casos || []).map((k) => [k.titulo, k.objeto, ...k.termos].join('|'))),
    acompanhados: ord((perfil.acompanhados || []).map((k) => `${k.licitacaoId}|${k.status}`)),
    // Só entra quando existe: CNPJ sem grupo mantém a assinatura (e as notas) que já tinha.
    ...((perfil.grupos || []).length ? { grupos: ord(perfil.grupos.map((g) => ord(g.editais.map((e) => e.objeto)).join('|'))) } : {}),
    licitante: perfil.licitante ? [ord(perfil.licitante.classificacoes), ord(perfil.licitante.esferas), ord(perfil.licitante.administracoes)] : null,
  };
  return require('crypto').createHash('sha1').update(JSON.stringify(dados)).digest('hex');
}

async function pontuarAgora({ companyId = null, recalcular = false, log = () => {} } = {}) {
  if (recalcular && companyId) await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL WHERE company_id = $1', [companyId]);
  const perfis = await carregarPerfis(companyId);
  await marcarGenericas(perfis);
  let total = 0;
  for (const p of perfis) {
    const ass = assinatura(p.perfil);
    if (p.pontuadoAte && p.assinatura !== ass) {
      log(`[aderencia] perfil/regra mudou para o CNPJ ${p.cnpjId}: recalculando todas as notas`);
      p.pontuadoAte = null;
    }
    // Palavras candidatas: produtos/serviços confirmados + palavras especiais (a nota é calculada em JS).
    // Sem limite de palavras: antes só as 300 primeiras entravam na busca, e editais com produtos/serviços
    // do fim da lista ficavam sem nota (apareciam com 1 na tela, mas com a explicação de nota 5).
    const palavras = [...new Set([...p.perfil.palavras.flatMap(tokens), ...p.perfil.especiais.flatMap(tokens), ...p.perfil.combinacoes.flatMap(tokens),
      ...(p.perfil.catalogoSugerido || []).flatMap((i) => [i.nome, ...i.sinonimos]).flatMap(tokens),
      // Casos de sucesso: expressões e palavras específicas do objeto do caso.
      ...(p.perfil.casos || []).flatMap((k) => [...k.termos.flatMap(tokens), ...tokens(k.objeto).filter((w) => w.length > 3 && !GENERICAS.has(w))]),
      // Acompanhados: palavras específicas do objeto (para achar editais parecidos que o perfil não acha).
      ...(p.perfil.acompanhados || []).flatMap((k) => tokens(k.objeto).filter((w) => w.length > 3 && !GENERICAS.has(w) && !(p.perfil.genericas && p.perfil.genericas.has(raiz(w)))))])];
    if (!palavras.length) {
      // Perfil sem palavras: nenhuma nota antiga pode continuar valendo.
      await db.query('DELETE FROM aderencias WHERE cnpj_id = $1', [p.cnpjId]);
      continue;
    }
    const desde = p.pontuadoAte || new Date(Date.now() - JANELA_DIAS * 86400000);
    // Recálculo do zero: as notas antigas ficam na lista enquanto o cálculo anda (leva minutos) e só as
    // que não foram regravadas são apagadas no fim. Antes elas eram apagadas aqui, no início, e os editais
    // sumiam da aba "A avaliar" até o recálculo terminar (ex.: logo depois de marcar um "sem relevância").
    const doZero = !p.pontuadoAte;
    const { rows: [{ inicio }] } = await db.query('SELECT now() AS inicio');
    const query = prefixQuery(palavras);
    if (!query) {
      if (doZero) await db.query('DELETE FROM aderencias WHERE cnpj_id = $1', [p.cnpjId]);
      continue;
    }
    // Paginação por chave composta (updated_at, id), com updated_at em precisão plena (texto): com ≥1000
    // editais de mesmo updated_at, o cursor em Date (ms) voltava a casar os mesmos e a página se repetia
    // para sempre. A chave (updated_at, id) é única, então a varredura sempre avança e termina.
    let cursorUa = desde;
    let cursorId = '9223372036854775807'; // maior bigint: 1ª página equivale a updated_at > desde
    let maxVisto = desde;
    // O cálculo leva minutos e o perfil foi lido no início: se o usuário marcar um edital como "sem relevância"
    // ou excluir palavras nesse meio-tempo, o resto do cálculo passa a usar o perfil novo (senão editais
    // parecidos voltavam com a nota antiga, inclusive no processo de coleta).
    let marca = await marcaAprendizado(p);
    for (;;) {
      const agora = await marcaAprendizado(p);
      if (agora !== marca) {
        const novo = (await carregarPerfis(p.companyId)).find((x) => x.cnpjId === p.cnpjId);
        if (novo) { await marcarGenericas([novo]); p.perfil = novo.perfil; }
        marca = agora;
        log(`[aderencia] aprendizado novo no CNPJ ${p.cnpjId}: perfil recarregado no meio do cálculo`);
      }
      const { rows } = await db.query(
        `SELECT l.id, l.objeto, l.informacao_complementar, l.orgao_nome, l.unidade_nome, l.uf, l.updated_at, l.updated_at::text AS cursor_ua,
                ${licitante.classificacaoSql()} AS classificacao, coalesce(o.esfera, l.esfera) AS esfera, ${licitante.administracaoSql()} AS administracao
           FROM licitacoes l LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj
          WHERE (l.updated_at, l.id) > ($1::timestamptz, $3::bigint) AND NOT l.oculta AND l.busca_simples @@ to_tsquery('simple', $2)
          ORDER BY l.updated_at, l.id LIMIT 1000`,
        [cursorUa, query, cursorId],
      );
      if (!rows.length) break;
      const itens = await calcularCedendo(rows, (r) => ({ id: r.id, nota: calcularNota({ ...r, licitante: { classificacao: r.classificacao, esfera: r.esfera, administracao: r.administracao } }, p.perfil) }));
      total += await db.tx((c) => gravarLote(c, p.cnpjId, p.companyId, itens));
      const ultimo = rows[rows.length - 1];
      cursorUa = ultimo.cursor_ua;
      cursorId = ultimo.id;
      maxVisto = ultimo.updated_at;
      if (rows.length < 1000) break;
    }
    if (doZero) await db.query('DELETE FROM aderencias WHERE cnpj_id = $1 AND calculado_em < $2', [p.cnpjId, inicio]);
    // Registra até onde já calculou (também quando não havia nada novo).
    const { rows: [m] } = await db.query('SELECT greatest($1::timestamptz, (SELECT max(updated_at) FROM licitacoes)) AS t', [maxVisto]);
    await db.query('UPDATE empresa_cnpjs SET pontuado_ate = $2, pontuado_assinatura = $3 WHERE id = $1', [p.cnpjId, m.t || maxVisto, assinatura(p.perfil)]);
  }
  log(`[aderencia] ${total} notas calculadas`);
  return total;
}

// Retrato do que o usuário ensinou ao CNPJ (marcações "sem relevância" e palavras excluídas).
async function marcaAprendizado(p) {
  const { rows: [r] } = await db.query(
    `SELECT (SELECT count(*) || '/' || coalesce(max(criado_em)::text, '') FROM irrelevantes WHERE cnpj_id = $1)
            || '|' || coalesce((SELECT md5(array_to_string(palavras_excluir, '|')) FROM companies WHERE id = $2), '')
            || '|' || coalesce((SELECT md5(array_to_string(palavras_excluir, '|') || '#' || array_to_string(termos_fracos, '|'))
                                  FROM empresa_cnpjs WHERE id = $1), '') AS m`, [p.cnpjId, p.companyId]);
  return r.m;
}

/**
 * Reaplica na hora o perfil atual às notas JÁ gravadas da empresa (os editais que aparecem nas listas).
 * Marcar um edital como "sem relevância" ou excluir palavras só pode baixar notas, então basta recalcular
 * essas linhas (poucas centenas, leva segundos): os editais parecidos saem da lista antes de a tela recarregar,
 * sem esperar o recálculo completo, que roda depois em segundo plano e pode demorar minutos.
 * Retorna quantas notas mudaram.
 */
async function reaplicar(companyId) {
  const perfis = await carregarPerfis(companyId);
  await marcarGenericas(perfis);
  const porCnpj = new Map(perfis.map((p) => [p.cnpjId, p]));
  const { rows } = await db.query(
    `SELECT a.cnpj_id, a.nota, a.motivo, a.verificar, l.id, l.objeto, l.informacao_complementar, l.orgao_nome, l.unidade_nome, l.uf,
            ${licitante.classificacaoSql()} AS classificacao, coalesce(o.esfera, l.esfera) AS esfera, ${licitante.administracaoSql()} AS administracao
       FROM aderencias a JOIN licitacoes l ON l.id = a.licitacao_id LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj
      WHERE a.company_id = $1`, [companyId]);
  const mudancas = new Map(); // cnpjId -> [{ id, nota }]
  await calcularCedendo(rows, (r) => {
    const p = porCnpj.get(r.cnpj_id);
    if (!p) return;
    const nova = calcularNota({ ...r, licitante: { classificacao: r.classificacao, esfera: r.esfera, administracao: r.administracao } }, p.perfil);
    if (nova.nota === Number(r.nota) && nova.motivo === r.motivo && !!nova.verificar === !!r.verificar) return;
    if (!mudancas.has(r.cnpj_id)) mudancas.set(r.cnpj_id, []);
    mudancas.get(r.cnpj_id).push({ id: r.id, nota: nova });
  });
  // Mesma regra de gravar(), em 2 consultas por CNPJ (antes eram 1 ou 2 por edital, com a tela esperando).
  let mudou = 0;
  for (const [cnpjId, itens] of mudancas) {
    await db.tx((c) => gravarLote(c, cnpjId, companyId, itens));
    mudou += itens.length;
  }
  return mudou;
}

/**
 * Ao subir o app: se a regra (VERSAO_REGRA) ou o perfil mudou desde o último cálculo, refaz na hora as notas já
 * gravadas (as que aparecem nas listas, segundos) e então recalcula tudo em segundo plano. Antes o recálculo só
 * começava no fim da primeira rodada de coleta (~1 h depois do deploy), e nesse meio-tempo a lista mostrava a nota
 * antiga enquanto a tela do edital, que calcula na hora, mostrava a nova (19/12/2026: nota 4 na lista, 1 no edital).
 * Retorna quantas notas gravadas mudaram.
 */
async function aoIniciar({ log = console.log } = {}) {
  const perfis = await carregarPerfis();
  await marcarGenericas(perfis);
  const desatualizadas = [...new Set(perfis.filter((p) => p.assinatura !== assinatura(p.perfil)).map((p) => p.companyId))];
  let mudou = 0;
  for (const companyId of desatualizadas) mudou += await reaplicar(companyId);
  if (desatualizadas.length) log(`[aderencia] regra/perfil mudou: ${mudou} nota(s) refeitas na hora em ${desatualizadas.length} empresa(s); recálculo completo em seguida`);
  pontuar({ log }).catch((e) => console.error('[aderencia]', e.message));
  return mudou;
}

/**
 * Explica a nota de um edital para cada CNPJ da empresa (cálculo na hora, com o perfil atual).
 * Retorna Map cnpjId -> { nota, termos, motivo }.
 */
async function explicar(companyId, licitacaoId) {
  const { rows: [l] } = await db.query(
    `SELECT l.objeto, l.informacao_complementar, l.orgao_nome, l.unidade_nome, l.uf, ${licitante.classificacaoSql()} AS classificacao, coalesce(o.esfera, l.esfera) AS esfera, ${licitante.administracaoSql()} AS administracao
       FROM licitacoes l LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj WHERE l.id = $1`, [licitacaoId]);
  const out = new Map();
  if (!l) return out;
  const perfis = await carregarPerfis(companyId);
  await marcarGenericas(perfis);
  const ed = { ...l, id: licitacaoId, licitante: { classificacao: l.classificacao, esfera: l.esfera, administracao: l.administracao } };
  for (const p of perfis) out.set(p.cnpjId, { ...calcularNota(ed, p.perfil), perfil: p.perfil });
  return out;
}

/**
 * Recalcula na hora a nota do edital para cada CNPJ da empresa e corrige a nota gravada quando ela
 * está diferente (nota antiga, ou edital que ficou fora do cálculo em lote). Assim a nota e o
 * "por que esta nota" da tela sempre vêm do mesmo cálculo. CNPJs com o edital marcado como
 * "sem relevância" (ignorarCnpjs) ficam sem nota gravada (nota 1).
 * Retorna o Map de explicar().
 */
async function sincronizar(companyId, licitacaoId, atuais = [], ignorarCnpjs = new Set()) {
  const ex = await explicar(companyId, licitacaoId);
  const porId = new Map(atuais.map((a) => [a.id, a]));
  for (const [cnpjId, r] of ex) {
    const a = porId.get(cnpjId);
    if (ignorarCnpjs.has(cnpjId)) {
      // Marcado como "sem relevância": apaga nota antiga que tenha sobrado (ex.: gravada por um recálculo
      // que começou antes da marcação), para o edital sair das listas também.
      if (a && (Number(a.nota) > 1 || a.motivo)) await db.query('DELETE FROM aderencias WHERE licitacao_id = $1 AND cnpj_id = $2', [licitacaoId, cnpjId]);
      continue;
    }
    const gravada = a ? { nota: Number(a.nota) || 1, motivo: a.motivo || null } : null;
    const nova = (r.nota >= 2 || r.verificar) ? { nota: r.nota, motivo: r.motivo } : null;
    const igual = (!gravada || (gravada.nota === 1 && !gravada.motivo)) ? !nova
      : nova && gravada.nota === nova.nota && gravada.motivo === nova.motivo;
    if (igual) continue;
    await gravar(db, licitacaoId, cnpjId, companyId, r);
  }
  return ex;
}

module.exports = { parecidos, calcularCedendo, aoIniciar, gravarLote, acompanhadosNoObjeto, LIMITE_ACOMPANHADO, reaplicar, gravar, casosNoObjeto, catalogoNoObjeto, assinatura, VERSAO_REGRA, sincronizar, semLinks, radicaisDelimitados, formas, contem, explicar, calcularNota, parseCombinacoes, combinacoesNoTexto, juntas, janelaMinima, sequencia, JANELA_COMBINACAO, MAX_ENTRE, pontuar, tokens, radicais, raiz, prefixQuery, generica, semelhanca, carregarPerfis, marcarGenericas, GENERICAS };
