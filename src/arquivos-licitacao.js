'use strict';
/**
 * Arquivos da licitação, guardados no banco quando a empresa começa a acompanhar. Onde procurar
 * depende da fonte (PNCP, Compras.gov.br, Diário Oficial, páginas web): veja fontes-documentos.js.
 *
 *  - O Edital e o Termo de Referência (PDF, inclusive os que vêm dentro de ZIP) ficam guardados
 *    (bytea), para abrir no app mesmo se o PNCP estiver fora do ar ou o órgão trocar o arquivo.
 *  - Dos demais arquivos (anexos, esclarecimentos, impugnações, respostas) guardamos só o link.
 *  - Os baixados da fonte são da licitação (dados públicos), compartilhados entre as empresas que a acompanham.
 *  - Os enviados por alguém (enviar) são só da empresa de quem enviou (company_id).
 */
const db = require('./db');
const EA = require('./edital-arquivos');
const FD = require('./fontes-documentos');

const MAX_DOWNLOADS = 15; // arquivos baixados do PNCP por licitação
const MAX_POR_ARQUIVO = 60 * 1024 * 1024; // ZIPs de "edital e anexos" costumam ser grandes
const MAX_BAIXADO = 120 * 1024 * 1024; // soma dos downloads (ZIPs grandes de edital e anexos)
const RECENTE_MIN = 6 * 60; // não baixa de novo se já baixou há menos de 6 horas (salvo "Baixar de novo")

const TIPOS = { edital: 'Edital', tr: 'Termo de Referência', qa: 'Perguntas e respostas', anexo: 'Anexo' };

// Esclarecimentos, impugnações e respostas publicados como arquivo (testado antes do TR/edital,
// porque "Resposta ao pedido de esclarecimento sobre o Termo de Referência" é pergunta e resposta).
function tipoDoArquivo(tipoInformado, titulo, tipoId) {
  const t = String(`${tipoInformado || ''} | ${titulo || ''}`).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  if (/esclarec|impugna|pergunta|resposta|questionament|recurso|errata|retificac/.test(t)) return 'qa';
  return EA.classificar(tipoInformado, titulo, tipoId);
}

function nomeDoCabecalho(cd) {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd || '');
  try { return m ? decodeURIComponent(m[1]) : null; } catch { return m ? m[1] : null; }
}

async function baixar(url, { timeoutMs = 90_000, maxBytes = MAX_POR_ARQUIVO } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await require('./sources/url-segura').buscarPublico(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; licitaok/1.0)' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await require('./sources/url-segura').lerCorpo(res, maxBytes);
    return { buf, tipo: res.headers.get('content-type') || '', nome: nomeDoCabecalho(res.headers.get('content-disposition')) };
  } finally {
    clearTimeout(timer);
  }
}

// Baixa os arquivos (Edital e TR primeiro; perguntas e respostas só como link).
async function baixarArquivos(lista) {
  const peso = { edital: 0, tr: 0, anexo: 1, qa: 2 };
  const fila = [...lista].sort((a, b) => peso[a.tipo] - peso[b.tipo] || a.seq - b.seq);
  const baixados = [];
  const ignorados = [];
  let total = 0;
  for (const a of fila) {
    if (a.tipo === 'qa') continue;
    if (baixados.length >= MAX_DOWNLOADS || total >= MAX_BAIXADO) { ignorados.push(`${a.titulo} (limite de arquivos)`); continue; }
    try {
      // Fonte com download próprio (ex.: Sebrae, que entrega o arquivo pela sessão do portal).
      const lim = { maxBytes: Math.min(MAX_POR_ARQUIVO, MAX_BAIXADO - total) };
      const r = typeof a.baixar === 'function' ? await a.baixar(lim) : await baixar(a.url, lim);
      total += r.buf.length;
      const nome = r.nome && !String(a.titulo).toLowerCase().includes(String(r.nome).toLowerCase()) ? `${a.titulo} (${r.nome})` : a.titulo;
      baixados.push({ titulo: nome, tipoInformado: a.tipoInformado, tipoId: a.tipoId, buf: r.buf, url: a.url });
    } catch (e) {
      ignorados.push(`${a.titulo} (${e.message})`);
    }
  }
  return { baixados, ignorados };
}

const emAndamento = new Map();

/**
 * Baixa e guarda os arquivos da licitação. Retorna { baixados, ignorados, semPncp } — os arquivos
 * baixados (em memória) servem ao parecer de IA sem baixar de novo.
 * Sem forcar, não faz nada se já baixou há pouco (retorna { recente: true }).
 */
function guardar(licitacaoId, { forcar = false } = {}) {
  // Duas chamadas ao mesmo tempo (ex.: acompanhar e parecer) usam o mesmo download.
  if (emAndamento.has(licitacaoId)) return emAndamento.get(licitacaoId);
  const p = executar(licitacaoId, forcar).finally(() => emAndamento.delete(licitacaoId));
  emAndamento.set(licitacaoId, p);
  return p;
}

async function executar(licitacaoId, forcar) {
  const { rows: [l] } = await db.query(
    `SELECT id, raw, arquivos_em, fontes, plataforma, numero_controle_pncp, link, link_origem, objeto, informacao_complementar
       FROM licitacoes WHERE id=$1`, [licitacaoId]);
  if (!l) return { baixados: [], ignorados: [], semPncp: true };
  // Licitações CAIXA: o portal barra robôs, então nada é baixado; o usuário envia o TR (enviar()).
  if (require('./sources/caixa').ehCaixa(l)) {
    await db.query('UPDATE licitacoes SET arquivos_em=now(), arquivos_erro=NULL, arquivos_origem=NULL WHERE id=$1', [licitacaoId]);
    return { baixados: [], ignorados: [], manual: true };
  }
  // Petronect: o download dos anexos pede reCAPTCHA no portal (não contornar). Guarda só os nomes, com o link
  // para a lista pública, e o usuário envia o edital/TR baixado lá.
  const PN = require('./sources/petronect');
  if (PN.ehPetronect(l)) {
    const nomes = PN.anexos(l);
    await db.tx(async (c) => {
      await c.query('DELETE FROM licitacao_arquivos WHERE licitacao_id=$1 AND enviado_por IS NULL', [licitacaoId]);
      for (const [i, nome] of nomes.entries()) {
        await c.query(
          `INSERT INTO licitacao_arquivos (licitacao_id, tipo, titulo, url_origem, tamanho, conteudo, ordem)
           VALUES ($1,$2,$3,$4,NULL,NULL,$5)`,
          [licitacaoId, tipoDoArquivo(null, nome), `${nome} (no portal Petronect)`.slice(0, 500), PN.LISTA, 1000 + i]);
      }
      await c.query('UPDATE licitacoes SET arquivos_em=now(), arquivos_erro=NULL, arquivos_origem=NULL WHERE id=$1', [licitacaoId]);
    });
    return { baixados: [], ignorados: [], manual: true };
  }
  if (!forcar && l.arquivos_em && Date.now() - new Date(l.arquivos_em).getTime() < RECENTE_MIN * 60_000) return { recente: true, baixados: [], ignorados: [] };
  let achado;
  try {
    achado = await FD.localizar(l);
  } catch (e) {
    await db.query('UPDATE licitacoes SET arquivos_erro=$2 WHERE id=$1', [licitacaoId, `Não foi possível consultar a fonte (${e.message}).`]);
    return { baixados: [], ignorados: [`Lista de arquivos (${e.message})`] };
  }
  if (!achado.lista.length) {
    await db.query('UPDATE licitacoes SET arquivos_em=now(), arquivos_erro=$2, arquivos_origem=NULL WHERE id=$1', [licitacaoId, achado.aviso]);
    return { baixados: [], ignorados: [], semPncp: true };
  }
  // tipo vindo da fonte (ex.: ComprasBR diz qual é o edital e qual é o aviso) vale; senão, pelo tipo informado e o nome.
  const lista = achado.lista.map((a) => ({ ...a, tipo: a.tipo || tipoDoArquivo(a.tipoInformado, a.titulo, a.tipoId) }));
  const { baixados, ignorados } = await baixarArquivos(lista);

  // Guarda: Edital e TR com o conteúdo (PDF; os de dentro do ZIP também); o resto só com o link.
  const linhas = [];
  const comConteudo = new Set();
  for (const b of baixados) {
    const { pdfs } = await EA.extrairPdfsFora([b]);
    for (const p of pdfs) {
      if (p.tipo === 'anexo') continue;
      linhas.push({ tipo: p.tipo, titulo: p.titulo, url: b.url, conteudo: p.buf });
      comConteudo.add(b.url);
    }
  }
  for (const a of lista) {
    if (comConteudo.has(a.url) && a.tipo !== 'qa') continue;
    linhas.push({ tipo: a.tipo, titulo: a.titulo, url: a.url, conteudo: null });
  }
  await db.tx(async (c) => {
    // Os arquivos enviados pelo usuário ficam (enviado_por preenchido).
    await c.query('DELETE FROM licitacao_arquivos WHERE licitacao_id=$1 AND enviado_por IS NULL', [licitacaoId]);
    for (const [i, r] of linhas.entries()) {
      await c.query(
        `INSERT INTO licitacao_arquivos (licitacao_id, tipo, titulo, url_origem, tamanho, conteudo, ordem)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [licitacaoId, r.tipo, r.titulo.slice(0, 500), r.url, r.conteudo ? r.conteudo.length : null, r.conteudo, i]);
    }
    await c.query('UPDATE licitacoes SET arquivos_em=now(), arquivos_erro=NULL, arquivos_origem=$2 WHERE id=$1', [licitacaoId, achado.origem]);
  });
  return { baixados, ignorados };
}

// O que a empresa pode ver: os baixados da fonte (públicos) e os enviados por ela.
const daEmpresaSql = (param) => `(enviado_por IS NULL OR company_id = ${param})`;

// Lista para a tela (sem o conteúdo), na ordem Edital, TR, perguntas e respostas, anexos.
async function listar(licitacaoId, companyId) {
  const { rows } = await db.query(
    `SELECT id, tipo, titulo, url_origem, tamanho, (conteudo IS NOT NULL) AS guardado, criado_em, (enviado_por IS NOT NULL) AS enviado
       FROM licitacao_arquivos WHERE licitacao_id=$1 AND ${daEmpresaSql('$2')}
      ORDER BY CASE tipo WHEN 'edital' THEN 0 WHEN 'tr' THEN 1 WHEN 'qa' THEN 2 ELSE 3 END, (enviado_por IS NULL), ordem`, [licitacaoId, companyId]);
  return rows;
}

async function situacao(licitacaoId) {
  const { rows: [l] } = await db.query('SELECT arquivos_em, arquivos_erro, arquivos_origem, fontes, plataforma, numero, raw FROM licitacoes WHERE id=$1', [licitacaoId]);
  // manual: a fonte não deixa baixar (Licitações CAIXA; Petronect, com reCAPTCHA); a tela pede o envio e aponta o portal.
  const caixa = require('./sources/caixa').ehCaixa(l);
  const petronect = !caixa && require('./sources/petronect').ehPetronect(l);
  const manual = caixa || petronect;
  const num = l && (l.numero || (l.raw && l.raw.OPPORT_NUM) || '');
  return { baixando: emAndamento.has(licitacaoId), em: l && l.arquivos_em, erro: l && l.arquivos_erro, origem: l && l.arquivos_origem,
    manual,
    portal: caixa ? require('./sources/caixa').PORTAL : petronect ? require('./sources/petronect').LISTA : null,
    portalNome: caixa ? 'Licitações CAIXA' : petronect ? 'Petronect' : null,
    motivo: caixa ? 'Esta licitação é da Caixa. O portal' : petronect ? `Esta oportunidade é da Petronect (número ${num}). O portal pede uma verificação "não sou um robô" para baixar os anexos, e o` : null,
    paginaOficial: caixa ? 'Abrir o aviso no Diário Oficial da União' : petronect ? `Abrir a lista da Petronect (procure o número ${num})` : null };
}

const MAX_ENVIO = 30 * 1024 * 1024;
/**
 * Arquivo enviado pelo usuário (ex.: o Termo de Referência baixado no portal Licitações CAIXA). Aceita PDF, ou ZIP
 * com PDFs. Fica guardado na licitação, só para a empresa de quem enviou, e o "Baixar de novo" não apaga. tipo: 'tr' | 'edital' | 'anexo'. Devolve { guardados, ignorados }.
 */
async function enviar(licitacaoId, { nome, buf, tipo, usuarioId, companyId }) {
  if (!companyId) throw new Error('empresa não informada');
  const t = ['tr', 'edital', 'anexo'].includes(tipo) ? tipo : 'tr';
  if (!buf || !buf.length) throw new Error('arquivo vazio');
  if (buf.length > MAX_ENVIO) throw new Error(`arquivo maior que ${MAX_ENVIO / 1048576} MB`);
  const { pdfs, ignorados } = await EA.extrairPdfsFora([{ titulo: nome || 'arquivo.pdf', tipoInformado: null, buf }]);
  if (!pdfs.length) throw new Error(ignorados[0] ? `não foi possível ler: ${ignorados[0]}` : 'envie um PDF (ou um ZIP com PDFs)');
  const { rows: [{ ordem }] } = await db.query('SELECT coalesce(max(ordem), 0) + 1 AS ordem FROM licitacao_arquivos WHERE licitacao_id=$1', [licitacaoId]);
  await db.tx(async (c) => {
    for (const [i, p] of pdfs.entries()) {
      // Num ZIP, o TR é o que foi escolhido; os outros PDFs ficam como anexo, salvo se o nome disser que é o TR/edital.
      const tp = pdfs.length === 1 ? t : (p.tipo === 'anexo' ? 'anexo' : p.tipo);
      await c.query(
        `INSERT INTO licitacao_arquivos (licitacao_id, tipo, titulo, url_origem, tamanho, conteudo, ordem, enviado_por, company_id)
         VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8)`,
        [licitacaoId, tp, String(p.titulo).slice(0, 500), p.buf.length, p.buf, ordem + i, usuarioId || 0, companyId]);
    }
  });
  return { guardados: pdfs.length, ignorados };
}

async function removerEnviado(licitacaoId, arquivoId, companyId) {
  const { rowCount } = await db.query('DELETE FROM licitacao_arquivos WHERE id=$1 AND licitacao_id=$2 AND enviado_por IS NOT NULL AND company_id=$3', [arquivoId, licitacaoId, companyId]);
  return rowCount > 0;
}

async function conteudo(licitacaoId, arquivoId, companyId) {
  const { rows: [a] } = await db.query(`SELECT titulo, conteudo FROM licitacao_arquivos WHERE id=$1 AND licitacao_id=$2 AND conteudo IS NOT NULL AND ${daEmpresaSql('$3')}`, [arquivoId, licitacaoId, companyId]);
  return a || null;
}

module.exports = { TIPOS, tipoDoArquivo, nomeDoCabecalho, guardar, listar, situacao, conteudo, enviar, removerEnviado, daEmpresaSql, MAX_ENVIO };
