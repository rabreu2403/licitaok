'use strict';
/**
 * Onde ficam o Edital e o Termo de Referência de cada licitação. Cada fonte guarda os
 * documentos de um jeito, então a busca tem uma estratégia por fonte:
 *
 *  - PNCP (e plataformas que publicam no PNCP, como Licitar Digital e Licitações-e): API de
 *    arquivos da compra, com o campo Tipo ("Edital", "Termo de Referência"...).
 *  - Compras.gov.br: os registros da Lei 14.133 trazem o número de controle do PNCP; os arquivos
 *    vêm da mesma API do PNCP. Sem número do PNCP, tenta a página do sistema de origem.
 *  - Diário Oficial da União: o aviso não traz o arquivo. Lê a página do aviso e procura o número
 *    do PNCP (aí usa a API do PNCP) ou o endereço onde o edital está disponível.
 *  - ComprasBR: API pública que os botões "Baixar" da página usam (src/sources/comprasbr.js).
 *  - Licitar Digital (portal próprio da Cemig e plataforma geral): documentos pela API pública do processo.
 *  - Páginas web / RSS (prefeituras, diários estaduais): lê a página da licitação e pega os links
 *    de PDF/ZIP, classificados pelo texto do link e pelo nome do arquivo.
 *
 * Resultado de localizar(): { lista: [{ titulo, tipoInformado, tipoId, url, seq }], origem, aviso }.
 * O tipo de cada arquivo (edital, tr, qa, anexo) é definido por quem chama, salvo quando a fonte já diz (campo tipo).
 */
const { getJson, getText } = require('./sources/http');
const { stripHtml, decodeEntities } = require('./sources/text');

// Número de controle do PNCP: "00394460000141-1-000123/2026" (CNPJ-tipo-sequencial/ano).
const RE_CONTROLE = /(\d{14})-\d-(\d{1,6})\/(\d{4})/;
// Link do PNCP: https://pncp.gov.br/app/editais/00394460000141/2026/123
const RE_LINK_PNCP = /pncp\.gov\.br\/(?:app\/editais|api\/pncp\/v1\/orgaos)\/(\d{14})\/(?:compras\/)?(\d{4})\/(\d{1,6})/;

const idDoTexto = (txt) => {
  const s = String(txt || '');
  let m = RE_CONTROLE.exec(s);
  if (m) return { cnpj: m[1], ano: Number(m[3]), seq: Number(m[2]) };
  m = RE_LINK_PNCP.exec(s);
  if (m) return { cnpj: m[1], ano: Number(m[2]), seq: Number(m[3]) };
  return null;
};

/**
 * Identificação da compra no PNCP, venha o registro de onde vier. O `raw` guarda a resposta da
 * última fonte que sincronizou (PNCP ou Compras.gov.br, com nomes de campo diferentes), por isso
 * também olha o número de controle, os links e o texto do aviso.
 */
function idPncp(l) {
  const raw = (l && l.raw) || {};
  const cnpj = (raw.orgaoEntidade && raw.orgaoEntidade.cnpj) || raw.orgaoEntidadeCnpj || raw.cnpjOrgao;
  const ano = raw.anoCompra || raw.anoCompraPncp;
  const seq = raw.sequencialCompra || raw.sequencialCompraPncp;
  if (cnpj && ano && seq) return { cnpj: String(cnpj).replace(/\D/g, ''), ano: Number(ano), seq: Number(seq) };
  return idDoTexto(l.numero_controle_pncp || raw.numeroControlePNCP)
    || idDoTexto(l.link) || idDoTexto(l.link_origem)
    || idDoTexto(`${l.objeto || ''} ${l.informacao_complementar || ''}`);
}

async function listaPncp({ cnpj, ano, seq }) {
  const url = `https://pncp.gov.br/api/pncp/v1/orgaos/${cnpj}/compras/${ano}/${seq}/arquivos`;
  const lista = await getJson(url, { retries: 2, timeoutMs: 30_000 });
  // A API devolve a lista direto; o manual também descreve { documentos: [...] }.
  const itens = Array.isArray(lista) ? lista : (lista && Array.isArray(lista.documentos) ? lista.documentos : []);
  return itens
    .filter((a) => a && a.url && a.statusAtivo !== false)
    .map((a) => ({
      titulo: a.titulo || a.tipoDocumentoNome || `Arquivo ${a.sequencialDocumento || ''}`.trim(),
      tipoInformado: a.tipoDocumentoNome || null,
      tipoId: a.tipoDocumentoId || null,
      url: a.url,
      seq: a.sequencialDocumento || 0,
    }));
}

const EXT_DOC = /\.(pdf|zip|rar|7z|docx?|odt)(\?|#|$)/i;
// PDFs do rodapé/menu do site (não são do processo): a página do ComprasBR trazia só estes dois.
const INSTITUCIONAL = /pol[ií]tica[-_ ]*de[-_ ]*privacidade|termos?[-_ ]*de[-_ ]*uso|pol[ií]tica[-_ ]*de[-_ ]*cookies|regulamento[-_ ]*comprasbr|termo[-_ ]*de[-_ ]*ades[aã]o/i;
const TEXTO_DOC = /edital|termo\s*de\s*refer|projeto\s*b[aá]sico|anexo|instrumento\s*convocat|especifica[cç]|download|baixar|arquivo|esclarec|impugna|errata/i;

/**
 * Links de documentos numa página HTML: arquivos PDF/ZIP/DOC, ou links cujo texto fala em
 * edital, termo de referência, anexo, download. Devolve [{ titulo, url }], sem repetir.
 */
function linksDeDocumentos(html, baseUrl) {
  const out = new Map();
  const re = /<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html || ''))) {
    let url;
    try { url = new URL(decodeEntities(m[1]), baseUrl).toString(); } catch { continue; }
    if (!/^https?:/.test(url)) continue;
    const texto = stripHtml(m[2]).replace(/\s+/g, ' ').trim();
    const bruto = (new URL(url).pathname.split('/').pop() || '').replace(/\+/g, ' ');
    let arquivo; try { arquivo = decodeURIComponent(bruto); } catch { arquivo = bruto; } // %-sequência inválida não derruba a leitura
    const ehArquivo = EXT_DOC.test(url);
    if (!ehArquivo && !(TEXTO_DOC.test(texto) && /download|arquivo|anexo|documento|file|getfile|visualizar/i.test(url))) continue;
    if (out.has(url)) continue;
    if (INSTITUCIONAL.test(arquivo) || INSTITUCIONAL.test(texto)) continue;
    const titulo = texto && texto.length > 3 && texto.toLowerCase() !== arquivo.toLowerCase()
      ? (ehArquivo && arquivo ? `${texto} (${arquivo})` : texto)
      : arquivo || texto || url;
    out.set(url, { titulo: titulo.slice(0, 300), url });
  }
  return [...out.values()];
}

// Endereços escritos no texto do aviso ("O edital está disponível em www.exemplo.gov.br/licitacoes").
function enderecosNoTexto(texto) {
  const out = new Set();
  const re = /\b((?:https?:\/\/|www\.)[^\s<>"')]+)/gi;
  let m;
  while ((m = re.exec(String(texto || '')))) {
    let u = m[1].replace(/[.,;:]+$/, '');
    if (!/^https?:/i.test(u)) u = `https://${u}`;
    try {
      const url = new URL(u);
      if (url.pathname.length > 1 || url.search) out.add(url.toString()); // só endereços com caminho (não a página inicial)
    } catch { /* ignora */ }
  }
  return [...out];
}

async function lerPagina(url) {
  const html = await getText(url, { retries: 1, timeoutMs: 30_000, accept: 'text/html,*/*', publico: true });
  return html || '';
}

/**
 * Procura os documentos numa página (do DOU, da prefeitura, do sistema de origem): se a página
 * citar a compra no PNCP, usa a API do PNCP; senão pega os links de documentos da página e, sem
 * nenhum, segue os endereços citados no texto (um nível).
 */
async function porPagina(url, { seguirEnderecos = false } = {}) {
  const html = await lerPagina(url);
  const id = idDoTexto(html);
  if (id) {
    const lista = await listaPncp(id).catch(() => null);
    if (lista && lista.length) return { lista, id };
  }
  let lista = linksDeDocumentos(html, url).map((a, i) => ({ ...a, tipoInformado: null, tipoId: null, seq: i + 1 }));
  if (!lista.length && seguirEnderecos) {
    const texto = stripHtml(html);
    for (const outro of enderecosNoTexto(texto).filter((u) => u !== url).slice(0, 3)) {
      try {
        const r = await porPagina(outro);
        if (r.lista.length) return { ...r, via: outro };
      } catch { /* tenta o próximo */ }
    }
  }
  return { lista };
}

const ehDou = (l) => (l.fontes || []).some((f) => /^do[ue]/.test(f)) || /in\.gov\.br|doe\.sp\.gov\.br/.test(l.link || '');
const ehPncpUrl = (u) => /pncp\.gov\.br/.test(u || '');

/** Encontra os arquivos da licitação conforme a fonte. Lança erro só quando nada pôde ser consultado. */
async function localizar(l) {
  const erros = [];
  const id = idPncp(l);
  if (id) {
    try {
      const lista = await listaPncp(id);
      if (lista.length) return { lista, origem: 'PNCP' };
      erros.push('o PNCP não tem arquivos publicados para esta compra');
    } catch (e) {
      erros.push(`PNCP (${e.message})`);
    }
  }
  // Canal do Fornecedor Sebrae: arquivos da página do processo, baixados com a sessão do portal.
  if (require('./sources/sebrae').ehSebrae(l)) {
    try {
      const lista = await require('./sources/sebrae').documentos(l);
      if (lista.length) return { lista, origem: 'Canal do Fornecedor Sebrae' };
      erros.push('o Canal do Fornecedor Sebrae não tem arquivos publicados para este processo');
    } catch (e) {
      erros.push(`Canal do Fornecedor Sebrae (${e.message})`);
    }
  }
  // ComprasBR: a página é WordPress com o sistema num iframe; os arquivos vêm da API pública dos botões "Baixar".
  const CBR = require('./sources/comprasbr');
  if (CBR.ehComprasbr(l)) {
    try {
      const lista = await CBR.documentos(l);
      if (lista.length) return { lista, origem: 'ComprasBR' };
      erros.push('o ComprasBR não tem arquivos publicados para este processo');
    } catch (e) {
      erros.push(`ComprasBR (${e.message})`);
    }
  }
  // Portal próprio na Licitar Digital (ex.: Cemig): o edital é o ZIP indicado pela própria busca do portal.
  const doPortal = await require('./sources/licitar').documentos(l);
  if (doPortal.length) return { lista: doPortal, origem: 'portal de compras da fonte' };
  // Páginas a tentar, na ordem: a do aviso/licitação e a do sistema de origem.
  const paginas = [...new Set([l.link, l.link_origem].filter((u) => u && /^https?:/.test(u) && !ehPncpUrl(u)))];
  const nomeOrigem = ehDou(l) ? 'página do aviso no Diário Oficial' : 'página da licitação na fonte';
  for (const [i, url] of paginas.entries()) {
    try {
      const r = await porPagina(url, { seguirEnderecos: ehDou(l) || (l.fontes || []).some((f) => !/^(pncp|comprasgov)$/.test(f)) });
      if (r.lista.length) {
        const origem = r.id ? 'PNCP (número citado na página)' : r.via ? `endereço citado no aviso (${new URL(r.via).hostname})` : i === 0 ? nomeOrigem : 'sistema de origem';
        return { lista: r.lista, origem };
      }
    } catch (e) {
      erros.push(`${new URL(url).hostname} (${e.message})`);
    }
  }
  if (!id && !paginas.length) {
    return { lista: [], origem: null, aviso: 'Esta licitação não tem número do PNCP nem página com os documentos; os arquivos não puderam ser baixados.' };
  }
  const onde = [id ? 'no PNCP' : null, paginas.length ? (ehDou(l) ? 'no aviso do Diário Oficial' : 'na página da fonte') : null].filter(Boolean).join(' nem ');
  return {
    lista: [],
    origem: null,
    aviso: `Não encontramos os documentos ${onde}${erros.length ? ` (${erros.join('; ')})` : ''}. Abra a página oficial e envie o Edital e o TR em "Enviar arquivo".`,
  };
}

module.exports = { idPncp, idDoTexto, listaPncp, linksDeDocumentos, enderecosNoTexto, porPagina, localizar };
