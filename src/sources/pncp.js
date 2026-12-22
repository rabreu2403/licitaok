'use strict';
/**
 * Fonte: PNCP - Portal Nacional de Contratações Públicas (https://pncp.gov.br)
 * API pública de consulta: https://pncp.gov.br/api/consulta/swagger-ui/index.html
 *
 * O PNCP é obrigatório pela Lei 14.133/2021 para União, estados, DF e municípios,
 * então cobre também a maioria das licitações estaduais e municipais.
 */
const { getJson, sleep, ymd, addDays, toDate, toNum, pick } = require('./http');
const { MODALIDADES, UFS } = require('./modalidades');

const BASE = 'https://pncp.gov.br/api/consulta/v1';
const PAGE_SIZE = 50;

function normalize(it) {
  const cnpj = pick(it, 'orgaoEntidade.cnpj');
  const ano = pick(it, 'anoCompra');
  const seq = pick(it, 'sequencialCompra');
  const ncp = pick(it, 'numeroControlePNCP');
  const modId = toNum(pick(it, 'modalidadeId'));
  return {
    chave: ncp || `pncp:${cnpj}-${ano}-${seq}`,
    fonte: 'pncp',
    numero_controle_pncp: ncp,
    numero: [pick(it, 'numeroCompra'), ano].filter(Boolean).join('/') || null,
    processo: pick(it, 'processo'),
    objeto: pick(it, 'objetoCompra'),
    informacao_complementar: pick(it, 'informacaoComplementar'),
    modalidade_id: modId,
    modalidade: pick(it, 'modalidadeNome') || MODALIDADES[modId] || null,
    modo_disputa: pick(it, 'modoDisputaNome'),
    situacao: pick(it, 'situacaoCompraNome'),
    srp: typeof it.srp === 'boolean' ? it.srp : null,
    orgao_cnpj: cnpj,
    orgao_nome: pick(it, 'orgaoEntidade.razaoSocial'),
    esfera: ({ F: 'Federal', E: 'Estadual', M: 'Municipal', D: 'Distrital' })[pick(it, 'orgaoEntidade.esferaId')] || null,
    unidade_nome: pick(it, 'unidadeOrgao.nomeUnidade'),
    uf: pick(it, 'unidadeOrgao.ufSigla'),
    municipio: pick(it, 'unidadeOrgao.municipioNome'),
    codigo_ibge: pick(it, 'unidadeOrgao.codigoIbge'),
    valor_estimado: toNum(pick(it, 'valorTotalEstimado')),
    data_publicacao: toDate(pick(it, 'dataPublicacaoPncp', 'dataInclusao')),
    data_abertura: toDate(pick(it, 'dataAberturaProposta')),
    data_encerramento: toDate(pick(it, 'dataEncerramentoProposta')),
    link: cnpj && ano && seq ? `https://www.pncp.gov.br/app/editais/${cnpj}/${ano}/${seq}` : null,
    link_origem: pick(it, 'linkSistemaOrigem'),
    raw: it,
  };
}

// O PNCP às vezes leva mais de um minuto por página (dez/2026: 20 a 80 s). Limite folgado por página,
// e uma página que não vem é pulada em vez de derrubar a coleta inteira.
const TIMEOUT_MS = 150_000;
const RETRIES = 2;
const FALHAS_SEGUIDAS = 3; // desiste da consulta depois de 3 páginas seguidas sem resposta
// Caminho alternativo: com 3 páginas seguidas lentas (acima de LENTA_MS) ou sem resposta, a coleta troca a
// API de consulta pela busca do portal (que responde em menos de 1 s) e faz a coleta inteira por ela.
const LENTA_MS = 15_000;
const RUINS_PARA_TROCAR = 3;

const CAMINHOS = { api: 'API de consulta', busca: 'Busca do portal' };

// Situação dos editais já gravados (revogado, anulado, suspenso...): o PNCP não avisa, e o edital revogado sai de
// /contratacoes/proposta. A coleta lê também as contratações ATUALIZADAS nos últimos ATUALIZADAS_DIAS dias
// (/contratacoes/atualizacao). As publicadas antes da janela normal da coleta vêm marcadas so_atualizar: só
// corrigem a situação e as datas do edital que já está na base, sem entrar edital antigo novo (src/sync.js).
const ATUALIZADAS_DIAS = 1; // ontem e hoje: a coleta roda de hora em hora; ~1.500 pregões atualizados por dia (dez/2026)
const ATUALIZADAS_MAX_PAGINAS = 40; // por modalidade (2.000 contratações)
const marcarAntigas = (corte) => (lote) => lote.map((it) => (
  it.data_publicacao && ymd(it.data_publicacao, '-') < corte ? { ...it, so_atualizar: true } : it));

async function* paginate(path, params, maxPages, log, estado, getPagina = getJson) {
  let total = maxPages;
  let seguidas = 0;
  let soube = false; // já sabe o total de páginas
  for (let pagina = 1; pagina <= Math.min(maxPages, total); pagina++) {
    const qs = new URLSearchParams({ ...params, pagina: String(pagina), tamanhoPagina: String(PAGE_SIZE) });
    let data;
    const t0 = Date.now();
    try {
      data = await getPagina(`${BASE}${path}?${qs}`, { timeoutMs: TIMEOUT_MS, retries: RETRIES });
      seguidas = 0;
      const ms = Date.now() - t0;
      estado.ruins = ms > LENTA_MS ? estado.ruins + 1 : 0;
      if (ms > LENTA_MS) log(`  [pncp] ${path} página ${pagina} lenta: ${Math.round(ms / 1000)} s`);
    } catch (e) {
      estado.falhas++;
      estado.ruins++;
      estado.ultimoErro = e;
      log(`  [pncp] ${path} página ${pagina} falhou: ${e.message}`);
      if (estado.podeTrocar && estado.ruins >= RUINS_PARA_TROCAR) { estado.trocar = 'sem resposta ou lenta em 3 páginas seguidas'; return; }
      if (++seguidas >= FALHAS_SEGUIDAS) {
        log(`  [pncp] ${path}: ${seguidas} páginas seguidas falharam; seguindo para a próxima consulta`);
        return;
      }
      continue;
    }
    const items = (data && data.data) || [];
    if (!items.length) return;
    estado.itens += items.length;
    yield items.map(normalize);
    if (estado.podeTrocar && estado.ruins >= RUINS_PARA_TROCAR) { estado.trocar = 'lenta em 3 páginas seguidas'; return; }
    if (!soube) {
      soube = true;
      total = data.totalPaginas || 0;
      log(`  ${path} ${JSON.stringify(params)}: ${data.totalRegistros ?? '?'} registros, ${total} páginas`);
    }
    if (pagina >= total) return;
    await sleep(250);
  }
}

// ------------------------------------------------------------------ busca do portal (caminho alternativo)
// É a API por trás de pncp.gov.br/app/editais. Traz os mesmos editais com o mesmo numero_controle_pncp, então
// grava no mesmo registro (sem duplicar). Limite dela: pagina x tam_pagina <= 10.000, por isso a coleta é
// dividida por UF (e por modalidade, se uma UF passar de 10.000).
const BUSCA = 'https://pncp.gov.br/api/search/';
const BUSCA_TAM = 100;
const BUSCA_JANELA = 10_000;
const BUSCA_TIMEOUT_MS = 30_000;

const seg19 = (v) => (v ? String(v).slice(0, 19) : null); // a busca traz microssegundos; a API de consulta, não
const int = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/** Converte um item da busca para o formato da API de consulta (o mesmo raw que o resto do sistema já lê). */
function deBusca(b) {
  const modId = int(b.modalidade_licitacao_id);
  const r = {
    numeroControlePNCP: b.numero_controle_pncp,
    anoCompra: int(b.ano),
    sequencialCompra: int(b.numero_sequencial),
    numeroCompra: b.numero,
    objetoCompra: b.description,
    informacaoComplementar: b.informacao_complementar,
    modalidadeId: modId,
    modalidadeNome: MODALIDADES[modId] || b.modalidade_licitacao_nome,
    modoDisputaNome: b.modo_disputa_nome,
    situacaoCompraNome: b.situacao_nome,
    srp: typeof b.srp === 'boolean' ? b.srp : undefined,
    orgaoEntidade: { cnpj: b.orgao_cnpj, razaoSocial: b.orgao_nome, esferaId: b.esfera_id, poderId: b.poder_id },
    unidadeOrgao: { codigoUnidade: b.unidade_codigo, nomeUnidade: b.unidade_nome, ufSigla: b.uf, municipioNome: b.municipio_nome, codigoIbge: b.codigo_ibge },
    valorTotalEstimado: b.valor_total_estimado,
    dataPublicacaoPncp: seg19(b.data_publicacao_pncp),
    dataAtualizacao: seg19(b.data_atualizacao_pncp),
    // Na busca, o período de propostas do edital vem como início e fim de vigência.
    dataAberturaProposta: seg19(b.data_inicio_recebimento_propostas || b.data_inicio_vigencia),
    dataEncerramentoProposta: seg19(b.data_fim_recebimento_propostas || b.data_fim_vigencia),
    linkSistemaOrigem: b.link_sistema_origem,
    usuarioNome: b.usuario_nome,
    tipoInstrumentoConvocatorioNome: b.tipo_nome,
    _origem: 'busca',
  };
  // Sem campos vazios: o raw da busca é somado ao que a API de consulta já gravou (não apaga o que ela trouxe).
  const limpo = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  r.orgaoEntidade = limpo(r.orgaoEntidade);
  r.unidadeOrgao = limpo(r.unidadeOrgao);
  return limpo(r);
}

/**
 * Uma consulta à busca, página a página. parar(item) = true encerra (a busca vem da atualização mais nova para
 * a mais antiga). Devolve o total informado na primeira página.
 */
async function* buscaPaginas(params, { maxPaginas, log, estado, getPagina, parar, filtro, info }) {
  const limite = Math.min(maxPaginas, Math.floor(BUSCA_JANELA / BUSCA_TAM));
  for (let pagina = 1; pagina <= limite; pagina++) {
    const qs = new URLSearchParams({ tipos_documento: 'edital', ordenacao: '-data', ...params, pagina: String(pagina), tam_pagina: String(BUSCA_TAM) });
    let data;
    try {
      data = await getPagina(`${BUSCA}?${qs}`, { timeoutMs: BUSCA_TIMEOUT_MS, retries: RETRIES });
    } catch (e) {
      estado.falhas++;
      estado.ultimoErro = e;
      log(`  [pncp] busca ${JSON.stringify(params)} página ${pagina} falhou: ${e.message}`);
      return;
    }
    const items = (data && data.items) || [];
    if (pagina === 1 && info) info.total = Number(data && data.total) || 0;
    if (!items.length) return;
    const fim = parar ? items.findIndex(parar) : -1;
    const usados = (fim >= 0 ? items.slice(0, fim) : items).filter((b) => b.numero_controle_pncp && (!filtro || filtro(b)));
    estado.itens += usados.length;
    if (usados.length) yield usados.map((b) => normalize(deBusca(b)));
    if (fim >= 0 || items.length < BUSCA_TAM || pagina * BUSCA_TAM >= (Number(data.total) || 0)) return;
    await sleep(100);
  }
}

/** Uma consulta por UF; se uma UF passar da janela de 10.000, repete a UF por modalidade. */
async function* buscaPorUf(params, opts) {
  for (const uf of UFS) {
    const info = {};
    yield* buscaPaginas({ ...params, ufs: uf }, { ...opts, info });
    if (info.total > BUSCA_JANELA && !opts.parar) {
      opts.log(`  [pncp] busca ${uf}: ${info.total} registros (acima de ${BUSCA_JANELA}); dividindo por modalidade`);
      for (const mod of Object.keys(MODALIDADES)) yield* buscaPaginas({ ...params, ufs: uf, modalidades: mod }, opts);
    }
  }
}

/**
 * Coleta pela busca do portal, equivalente à da API de consulta:
 *  1) editais recebendo propostas; 2) publicados nos últimos N dias (das modalidades conhecidas).
 */
async function* fetchBusca({ daysBack, maxPages, log, estado, getPagina }) {
  const corte = ymd(addDays(new Date(), -daysBack), '-');
  const opts = { maxPaginas: Math.max(1, maxPages), log, estado, getPagina: getPagina || getJson };
  if (maxPages <= 2) { // Testar: uma consulta só, sem dividir por UF
    yield* buscaPaginas({ status: 'recebendo_proposta' }, opts);
    return;
  }
  yield* buscaPorUf({ status: 'recebendo_proposta' }, opts);
  log(`  [pncp] busca: ${estado.itens} editais recebendo propostas`);
  // Atualizados na janela: os publicados antes dela só corrigem a situação de quem já está na base (so_atualizar).
  const marcar = marcarAntigas(corte);
  for await (const lote of buscaPorUf({ status: 'todos' }, {
    ...opts,
    parar: (b) => String(b.data_atualizacao_pncp || '').slice(0, 10) < corte,
    filtro: (b) => MODALIDADES[int(b.modalidade_licitacao_id)],
  })) yield marcar(lote);
}

// Coleta curta (dez/2026): a completa lê ~35 mil editais em 25 a 35 minutos e só 0,6% é novidade. De hora em hora basta
// pedir à busca do portal o que foi publicado ou atualizado desde a última coleta sem falhas (com folga, porque a busca
// leva até algumas horas para mostrar um edital). A completa continua a cada COMPLETA_HORAS e pega o que escapar.
const COMPLETA_HORAS = 8;
const FOLGA_HORAS = 6;
const REPETIR_COMPLETA_HORAS = 2; // completa com falhas: tenta outra completa depois disto
const CURTA = 'Só publicados e atualizados desde a última coleta';

/** Data a partir da qual basta coletar, ou null para fazer a completa. */
async function desdeQuando(fonte) {
  try {
    const { rows: [r] } = await require('../db').query(
      `SELECT max(started_at) FILTER (WHERE mensagem IS NULL) - make_interval(hours => $4) AS desde,
              coalesce(max(started_at) FILTER (WHERE NOT curta AND mensagem IS NULL) > now() - make_interval(hours => $3), false)
              OR coalesce(max(started_at) FILTER (WHERE NOT curta) > now() - make_interval(hours => $5), false) AS completa_em_dia
         FROM (SELECT started_at, mensagem, coalesce(caminho, '') LIKE $2 || '%' AS curta FROM sync_runs
                WHERE fonte = $1 AND status = 'ok' AND recebidos > 0 AND started_at > now() - interval '2 days') x`,
      [fonte.slug, CURTA, COMPLETA_HORAS, FOLGA_HORAS, REPETIR_COMPLETA_HORAS]);
    return r && r.completa_em_dia && r.desde ? new Date(r.desde) : null;
  } catch {
    return null;
  }
}

const emBrasilia = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' });

/** O que foi publicado ou atualizado desde a data, pela busca do portal. */
async function* fetchCurta({ desde, daysBack, maxPages, log, estado, getPagina }) {
  const limite = emBrasilia.format(desde).replace(' ', 'T');
  const marcar = marcarAntigas(ymd(addDays(new Date(), -daysBack), '-'));
  log(`  [pncp] coleta curta: publicados e atualizados desde ${limite}`);
  for await (const lote of buscaPorUf({ status: 'todos' }, {
    maxPaginas: maxPages, log, estado, getPagina: getPagina || getJson,
    parar: (b) => String(b.data_atualizacao_pncp || '').slice(0, 19) < limite,
    filtro: (b) => MODALIDADES[int(b.modalidade_licitacao_id)],
  })) yield marcar(lote);
}

/** A sondagem (a cada 5 min) já viu a API de consulta lenta ou fora? Devolve o motivo, ou null. */
async function apiRuimNaSondagem(fonte) {
  try {
    const sondagem = require('../sondagem');
    const comps = (await sondagem.resumo())[fonte.slug] || [];
    const api = sondagem.avaliar(comps.filter((c) => c.componente === 'api'));
    if (!api) return null;
    if (sondagem.avaliar(comps.filter((c) => c.componente === 'busca'))) return null; // a busca também está ruim
    return api.titulo;
  } catch {
    return null;
  }
}

/**
 * Coleta:
 *  1) Contratações com recebimento de propostas em aberto (/contratacoes/proposta);
 *  2) Publicações dos últimos N dias, por modalidade (/contratacoes/publicacao).
 * Falhas de páginas ou modalidades ficam no log (aviso parcial); a coleta só termina em erro
 * se o PNCP não devolveu nada.
 *
 * Caminho: normalmente a API de consulta. Vai direto para a busca do portal se a sondagem mostra a API lenta ou
 * fora (e a busca bem), e troca no meio se a API ficar lenta ou sem resposta em 3 páginas seguidas.
 * Entre uma coleta completa e outra (COMPLETA_HORAS), só o que mudou (fetchCurta).
 * fonte.config.caminho = 'api' ou 'busca' fixa um dos dois. O caminho usado fica em info.caminho (tela Fontes).
 */
async function* fetchAll({ fonte, daysBack = 3, maxPages = 100, log = console.log, getPagina, info = {}, testar = false } = {}) {
  const hoje = new Date();
  const estado = { itens: 0, falhas: 0, ultimoErro: null, ruins: 0, trocar: null, podeTrocar: true };
  const fixo = fonte && fonte.config && fonte.config.caminho;
  if (fixo === 'api') estado.podeTrocar = false;

  // Com config.caminho = 'api' a fonte pede só a API de consulta, que não tem a coleta curta.
  const desde = fonte && !testar && maxPages > 2 && fixo !== 'api' ? await desdeQuando(fonte) : null;
  if (desde) {
    info.caminho = CURTA;
    yield* fetchCurta({ desde, daysBack, maxPages, log, estado, getPagina });
    if (!estado.itens && estado.falhas) throw estado.ultimoErro;
    return;
  }

  let motivo = fixo === 'busca' ? 'definido na configuração da fonte' : null;
  if (!motivo && !fixo && fonte && !testar) {
    const s = await apiRuimNaSondagem(fonte);
    if (s) motivo = `sondagem: ${s}`;
  }

  if (!motivo) {
    info.caminho = CAMINHOS.api;
    yield* paginate('/contratacoes/proposta', { dataFinal: ymd(addDays(hoje, 60)) }, maxPages, log, estado, getPagina);
    for (const mod of Object.keys(MODALIDADES)) {
      if (estado.trocar) break;
      yield* paginate(
        '/contratacoes/publicacao',
        { dataInicial: ymd(addDays(hoje, -daysBack)), dataFinal: ymd(hoje), codigoModalidadeContratacao: mod },
        maxPages,
        log,
        estado,
        getPagina,
      );
    }
    // Contratações atualizadas (revogadas, anuladas, suspensas, datas novas...). Não roda no "Testar" da fonte.
    if (!testar && maxPages > 2) {
      const marcar = marcarAntigas(ymd(addDays(hoje, -daysBack), '-'));
      for (const mod of Object.keys(MODALIDADES)) {
        if (estado.trocar) break;
        for await (const lote of paginate(
          '/contratacoes/atualizacao',
          { dataInicial: ymd(addDays(hoje, -ATUALIZADAS_DIAS)), dataFinal: ymd(hoje), codigoModalidadeContratacao: mod },
          Math.min(maxPages, ATUALIZADAS_MAX_PAGINAS),
          log,
          estado,
          getPagina,
        )) yield marcar(lote);
      }
    }
    if (estado.trocar) motivo = `API de consulta ${estado.trocar}`;
  }

  if (motivo) {
    info.caminho = info.caminho ? `${CAMINHOS.api} → ${CAMINHOS.busca} (${motivo})` : `${CAMINHOS.busca} (${motivo})`;
    log(`  [pncp] usando a busca do portal: ${motivo}`);
    estado.podeTrocar = false;
    yield* fetchBusca({ daysBack, maxPages, log, estado, getPagina });
  }

  if (!estado.itens && estado.falhas) throw estado.ultimoErro;
}

module.exports = { tipo: 'pncp', nome: 'PNCP', fetchAll, normalize, deBusca, CAMINHOS, CURTA };
