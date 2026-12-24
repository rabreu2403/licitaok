'use strict';
/**
 * Petronect (tipo 'petronect'): portal de compras da Petrobras e das suas empresas (Transpetro, PBio, ANSA...).
 *
 * A Petrobras é estatal (Lei 13.303) e não publica essas oportunidades no PNCP. A lista pública "Abertas para
 * propostas" (LISTA, abaixo) é montada pelo navegador a partir de um feed JSON público, o mesmo que esta fonte lê:
 *   FEED   .../YPCON_GET_XML_SRV/getXMLSet('01')/EvXml/$value   (todas as oportunidades abertas, com itens e anexos)
 *   HEADER .../YPCON_GET_HEADER_INFO_SRV/headerInfoSet('<número>')?$format=json   (modalidade da Lei 13.303 etc.)
 *
 * O que NÃO dá para fazer:
 *   - link direto para a oportunidade: o portal não tem página por número (a busca "busca_intr.html?search=" não
 *     acha pelo número). O link leva à lista pública, onde o usuário procura o número.
 *   - baixar os anexos: o portal só mostra o botão de download depois de um reCAPTCHA. Não contornar. A tela lista
 *     os anexos pelo nome e o usuário envia o edital/TR baixado (src/arquivos-licitacao.js, envio manual).
 *   - valor estimado: não é divulgado na lista pública.
 *
 * A chave é a mesma da antiga fonte 'ia-petronect' (tipo api, mapeada pela IA): `${slug}:${hash(número)}`, então
 * os editais já coletados são atualizados, sem duplicar.
 *
 * config: { "max_cabecalhos": 60, "cabecalhos": { "User-Agent": "..." } }
 *   max_cabecalhos: quantos cabeçalhos novos buscar por coleta (os já buscados ficam no raw)
 *   cabecalhos: cabeçalhos HTTP dos pedidos (opcional; a revisão pela IA, src/revisao-acesso-ia.js, pode ajustar)
 */
const { requisitar } = require('./url-segura');
const { hash, detectarModalidade } = require('./text');

const BASE = 'https://www.petronect.com.br';
const FEED = `${BASE}/sap/opu/odata/SAP/YPCON_GET_XML_SRV/getXMLSet('01')/EvXml/$value`;
const HEADER = (n) => `${BASE}/sap/opu/odata/SAP/YPCON_GET_HEADER_INFO_SRV/headerInfoSet('${n}')?$format=json`;
const LISTA = `${BASE}/irj/go/km/docs/pccshrcontent/Site%20Content%20(Legacy)/Portal2018/pt/lista_licitacoes_publicadas_ft.html`;
const PLATAFORMA = 'Petronect';

// Código da empresa no Petronect -> CNPJ (matriz). Só os conferidos; as outras ficam sem CNPJ.
const CNPJS = {
  1000: '33000167000101', // Petróleo Brasileiro S.A.
  905: '02709449000159', // Petrobras Transporte S.A. - Transpetro
  9000: '10144628000114', // Petrobras Biocombustível S.A.
};

/** "2026-12-11" + "12:00:00" -> Date em Brasília (sem hora: meio-dia). Datas zeradas do SAP viram null. */
function dataHora(d, h) {
  if (!d || /^0000/.test(d) || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const hora = /^\d{2}:\d{2}/.test(h || '') && h !== '00:00:00' ? h.slice(0, 5) : '12:00';
  const r = new Date(`${d}T${hora}:00-03:00`);
  return Number.isNaN(r.getTime()) ? null : r;
}

const limpar = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

function unicos(lista) {
  const vistos = new Set();
  return lista.map(limpar).filter((t) => t && !vistos.has(t.toLowerCase()) && vistos.add(t.toLowerCase()));
}

/** Texto das informações complementares: detalhe, itens, abrangência, anexos e como achar no portal. */
function complemento(it) {
  const partes = [];
  if (limpar(it.DESC_DETAIL)) partes.push(limpar(it.DESC_DETAIL));
  const itens = unicos((it.ITEMS || []).flatMap((x) => [x.FAMILY_DESCR, x.ITEM_DESC]).filter((t) => !/^valor total da ppu$/i.test(limpar(t))));
  if (itens.length) partes.push(`Itens: ${itens.slice(0, 40).join('; ')}.`);
  const anexos = unicos((it.ANEXOS || []).map((a) => a.DESCRIPTION));
  if (anexos.length) partes.push(`Anexos no portal: ${anexos.join('; ')}.`);
  const regioes = unicos((it.REGIONS || []).map((r) => r.REGION_DESCRIPTION || r.REGION));
  if (regioes.length) partes.push(`Local de entrega: ${regioes.join(', ')}.`);
  partes.push(`Abrangência: ${it.NAT_COVERAGE === 'S' || it.NAT_COVERAGE === 'X' ? 'Internacional' : 'Nacional'}.`);
  partes.push(`Na Petronect, procure o número ${it.OPPORT_NUM} na lista "Abertas para propostas".`);
  return partes.join(' ').slice(0, 4000);
}

function normalizar(it, fonte) {
  const numero = limpar(it.OPPORT_NUM);
  const objeto = limpar(it.DESC_OBJ_CONTRAT) || limpar(it.OPPORT_DESCR);
  if (!numero || !objeto) return null;
  const h = it.HEADER || {};
  const modNome = limpar(h.YPCON_MODALITY_NAME);
  const mod = detectarModalidade(`${modNome} ${objeto}`);
  const regiao = (it.REGIONS || [])[0];
  return {
    chave: `${fonte.slug}:${hash(numero)}`,
    numero,
    processo: null,
    objeto: objeto.slice(0, 4000),
    informacao_complementar: complemento(it),
    modalidade_id: mod.modalidade_id,
    modalidade: modNome || mod.modalidade || `Petronect ${limpar(it.OPPORT_TYPE)}`.trim(),
    situacao: limpar(it.SUB_STATUS) || 'Recebimento de Propostas',
    orgao_cnpj: CNPJS[Number(it.COMPANY)] || null,
    orgao_nome: limpar(it.COMPANY_DESC) || 'Petrobras',
    unidade_nome: null,
    esfera: 'Federal',
    uf: regiao && /^[A-Z]{2}$/.test(regiao.REGION || '') ? regiao.REGION : null,
    municipio: null,
    valor_estimado: null,
    data_publicacao: dataHora(it.DOU_PUBL_DATE, it.START_HOUR) || dataHora(it.START_DATE, it.START_HOUR) || dataHora(it.POSTING_DATE) || new Date(),
    data_abertura: dataHora(it.OPEN_DATE, it.OPEN_HOUR) || dataHora(it.END_DATE, it.END_HOUR),
    data_encerramento: dataHora(it.END_DATE, it.END_HOUR),
    link: LISTA,
    link_origem: LISTA,
    plataforma: PLATAFORMA,
    raw: it,
  };
}

/**
 * Pede um endereço do portal e lê o JSON.
 * O feed é text/plain: desde 04/12/2026 o portal responde 406 a quem pede "Accept: application/json" e redireciona
 * para uma página de erro com status 200 (.../erros/petronect/erro_406.html). Por isso pedimos qualquer tipo.
 */
async function json(url, cabecalhos) {
  const r = await requisitar(url, { accept: '*/*', cabecalhos, timeoutMs: 60_000, maxBytes: 60 * 1024 * 1024 });
  const erroPortal = /\/erro_(\d{3})\.html/.exec(r.url || '');
  if (erroPortal) throw new Error(`HTTP ${erroPortal[1]} em ${url} (o portal mandou para a página de erro dele)`);
  if (r.status >= 400) throw new Error(`HTTP ${r.status} em ${url}`);
  try { return JSON.parse(r.texto); } catch { throw new Error(`a resposta de ${url} não é JSON`); }
}

/** Cabeçalho da oportunidade (modalidade etc.). Falha não derruba a coleta. */
async function cabecalho(numero, cabecalhos) {
  const d = await json(HEADER(numero), cabecalhos);
  const t = JSON.parse(d.d.Data).TAB || {};
  return { YPCON_MODALITY: t.YPCON_MODALITY, YPCON_MODALITY_NAME: t.YPCON_MODALITY_NAME, CURRENCY: t.CURRENCY,
    CREATED_AT_DATE: t.CREATED_AT_DATE, MEPP: t.MEPP };
}

async function* fetchAll({ fonte, testar = false, log = console.log, db = require('../db') }) {
  const cfg = (fonte && fonte.config) || {};
  const dados = await json(FEED, cfg.cabecalhos);
  const lista = Array.isArray(dados.TAB) ? dados.TAB : [];
  if (!lista.length) throw new Error('o feed da Petronect veio sem oportunidades');

  // Cabeçalhos: reaproveita os que já estão no banco e busca só os novos (até max_cabecalhos por coleta).
  const numeros = lista.map((x) => String(x.OPPORT_NUM));
  const conhecidos = new Map();
  try {
    const { rows } = await db.query(
      `SELECT numero, raw->'HEADER' AS h FROM licitacoes WHERE fontes @> ARRAY[$1]::text[] AND numero = ANY($2) AND raw ? 'HEADER'`,
      [fonte.slug, numeros]);
    for (const r of rows) conhecidos.set(r.numero, r.h);
  } catch (e) { log(`  [${fonte.slug}] não consegui ler os cabeçalhos guardados: ${e.message}`); }
  const faltam = lista.filter((x) => !conhecidos.has(String(x.OPPORT_NUM))).slice(0, testar ? 3 : Math.max(0, Number(cfg.max_cabecalhos ?? 60)));
  let falhas = 0;
  for (let i = 0; i < faltam.length; i += 4) {
    await Promise.all(faltam.slice(i, i + 4).map(async (x) => {
      try { conhecidos.set(String(x.OPPORT_NUM), await cabecalho(x.OPPORT_NUM, cfg.cabecalhos)); } catch { falhas++; }
    }));
  }
  if (falhas) log(`  [${fonte.slug}] cabeçalho de ${falhas} oportunidade(s) falhou; tenta de novo na próxima coleta`);

  const itens = lista.map((x) => {
    const h = conhecidos.get(String(x.OPPORT_NUM));
    return normalizar(h ? { ...x, HEADER: h } : x, fonte);
  }).filter(Boolean);
  log(`  [${fonte.slug}] Petronect: ${itens.length} oportunidades abertas (${faltam.length - falhas} cabeçalhos novos)`);
  for (let i = 0; i < itens.length; i += 50) yield itens.slice(i, i + 50);
}

/** A licitação é da Petronect (anexos com reCAPTCHA: envio manual)? */
const ehPetronect = (l) => !!l && (l.plataforma === PLATAFORMA || (l.fontes || []).some((f) => /petronect/.test(f)));

/** Anexos informados no feed (só o nome; o download pede reCAPTCHA no portal). */
const anexos = (l) => ((l && l.raw && l.raw.ANEXOS) || []).map((a) => limpar(a.DESCRIPTION)).filter(Boolean);

module.exports = { tipo: 'petronect', nome: 'Petronect (Petrobras)', fetchAll, normalizar, dataHora, complemento, ehPetronect, anexos,
  LISTA, FEED, CNPJS, PLATAFORMA };
