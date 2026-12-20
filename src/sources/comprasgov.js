'use strict';
/**
 * Fonte: Compras.gov.br - API de Dados Abertos (https://dadosabertos.compras.gov.br)
 * Documentação: https://dadosabertos.compras.gov.br/swagger-ui/index.html
 *
 * Usa o módulo "contratacoes" (Lei 14.133). Quando o registro tem numeroControlePNCP,
 * ele é mesclado com o mesmo registro vindo do PNCP (sem duplicar).
 */
const { getJson, sleep, ymd, addDays, toDate, toNum, pick } = require('./http');
const { MODALIDADES, modalidadePorNome } = require('./modalidades');

/**
 * Código da modalidade na tabela do PNCP (a mesma de MODALIDADES). O "codigoModalidade" do Compras.gov.br
 * não usa essa tabela (ex.: 6 = Dispensa lá, mas 6 = Pregão Eletrônico no PNCP), então vale, nesta ordem:
 * modalidadeIdPncp e depois o nome da modalidade; sem nenhum dos dois, fica sem modalidade (null).
 */
function modalidadeIdPncp(it) {
  const pncp = toNum(pick(it, 'modalidadeIdPncp'));
  if (MODALIDADES[pncp]) return pncp;
  const nome = pick(it, 'modalidadeNome');
  if (nome) return modalidadePorNome(nome);
  return null;
}

const BASE = 'https://dadosabertos.compras.gov.br';
const PATH = '/modulo-contratacoes/1_consultarContratacoes_PNCP_14133';
const PAGE_SIZE = 50;

function normalize(it) {
  const ncp = pick(it, 'numeroControlePNCP');
  const id = pick(it, 'idCompra', 'id_compra', 'idContratacaoPNCP');
  const modId = modalidadeIdPncp(it);
  const cnpj = pick(it, 'orgaoEntidadeCnpj', 'cnpjOrgao');
  const ano = pick(it, 'anoCompraPncp', 'anoCompra');
  const seq = pick(it, 'sequencialCompraPncp', 'sequencialCompra');
  return {
    chave: ncp || `comprasgov:${id}`,
    fonte: 'comprasgov',
    numero_controle_pncp: ncp,
    numero: pick(it, 'numeroCompra') ? [pick(it, 'numeroCompra'), ano].filter(Boolean).join('/') : null,
    processo: pick(it, 'processo'),
    objeto: pick(it, 'objetoCompra', 'objeto'),
    informacao_complementar: pick(it, 'informacaoComplementar'),
    modalidade_id: modId,
    modalidade: pick(it, 'modalidadeNome') || MODALIDADES[modId] || null,
    modo_disputa: pick(it, 'modoDisputaNomePncp', 'modoDisputaNome'),
    situacao: pick(it, 'situacaoCompraNomePncp', 'situacaoCompraNome'),
    srp: typeof it.srp === 'boolean' ? it.srp : null,
    orgao_cnpj: cnpj,
    orgao_nome: pick(it, 'orgaoEntidadeRazaoSocial', 'nomeOrgao'),
    esfera: ({ F: 'Federal', E: 'Estadual', M: 'Municipal', D: 'Distrital' })[pick(it, 'orgaoEntidadeEsferaId')] || null,
    unidade_nome: pick(it, 'unidadeOrgaoNomeUnidade', 'nomeUnidade'),
    uf: pick(it, 'unidadeOrgaoUfSigla', 'ufSigla'),
    municipio: pick(it, 'unidadeOrgaoMunicipioNome', 'municipioNome'),
    codigo_ibge: pick(it, 'unidadeOrgaoCodigoIbge'),
    valor_estimado: toNum(pick(it, 'valorTotalEstimado')),
    data_publicacao: toDate(pick(it, 'dataPublicacaoPncp', 'dataInclusaoPncp')),
    data_abertura: toDate(pick(it, 'dataAberturaPropostaPncp', 'dataAberturaProposta')),
    data_encerramento: toDate(pick(it, 'dataEncerramentoPropostaPncp', 'dataEncerramentoProposta')),
    link: cnpj && ano && seq ? `https://www.pncp.gov.br/app/editais/${cnpj}/${ano}/${seq}` : null,
    link_origem: pick(it, 'linkSistemaOrigem'),
    raw: it,
  };
}

async function* fetchAll({ daysBack = 3, maxPages = 100, log = console.log } = {}) {
  const hoje = new Date();
  for (const mod of Object.keys(MODALIDADES)) {
    for (let pagina = 1; pagina <= maxPages; pagina++) {
      const qs = new URLSearchParams({
        pagina: String(pagina),
        tamanhoPagina: String(PAGE_SIZE),
        dataPublicacaoPncpInicial: ymd(addDays(hoje, -daysBack), '-'),
        dataPublicacaoPncpFinal: ymd(hoje, '-'),
        codigoModalidade: mod,
      });
      let data;
      try {
        data = await getJson(`${BASE}${PATH}?${qs}`);
      } catch (e) {
        log(`  [comprasgov] modalidade ${mod} falhou: ${e.message}`);
        break;
      }
      const items = (data && (data.resultado || data.data)) || [];
      if (!items.length) break;
      if (pagina === 1) log(`  [comprasgov] modalidade ${mod}: ${data.totalRegistros ?? '?'} registros`);
      yield items.map(normalize);
      if (!data.paginasRestantes && pagina >= (data.totalPaginas || 0)) break;
      await sleep(300);
    }
  }
}

module.exports = { tipo: 'comprasgov', nome: 'Compras.gov.br', fetchAll, normalize, modalidadeIdPncp };
