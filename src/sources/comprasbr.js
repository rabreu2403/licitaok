'use strict';
/**
 * Documentos das licitações do ComprasBR (comprasbr.com.br), para src/fontes-documentos.js.
 *
 * A página do processo (comprasbr.com.br/pregao-eletronico-detalhe/?idlicitacao=N) é um site WordPress com
 * o sistema num iframe (app.comprasbr.com.br/licitacao-pub). Lendo o HTML da página só aparecem os PDFs do
 * rodapé (Política de Privacidade, Regulamento), não os do processo. Os botões "Baixar" usam a API pública
 * que o próprio iframe chama:
 *   GET {API}/licitacao-readonly/api/licitacao/public/portal/paginaInterna/idLicitacao={id}
 *     → { documentos: [{ arquivoNome, arquivoUri: "repo1:licitacao/....pdf", tipo: "EDITAL" | "ADENDO" | "AVISO" ..., situacao }] }
 *   GET {API}/licitacao/hal/public/arquivos?uri={arquivoUri}&thumbnail=false   → o arquivo (PDF, ZIP)
 * Conferido em 2026-12-20 com o pregão 0073/2026 da CEDAE (idlicitacao=50443).
 */
const { getJson } = require('./http');

const API = 'https://app.comprasbr.com.br';
const RE_ID = /comprasbr\.com\.br\/[^\s"']*[?&#/]idlicitacao=(\d+)/i;

/** Id do processo no ComprasBR, pelo link ou pela fonte (ia-comprasbr guarda o id em raw.id). */
function idComprasbr(l) {
  if (!l) return null;
  for (const u of [l.link, l.link_origem]) {
    const m = RE_ID.exec(String(u || ''));
    if (m) return Number(m[1]);
  }
  const raw = l.raw || {};
  const daFonte = (l.fontes || []).some((f) => /comprasbr/i.test(f)) || /comprasbr/i.test(l.plataforma || '');
  if (daFonte && raw.id && /^\d+$/.test(String(raw.id))) return Number(raw.id);
  return null;
}

const ehComprasbr = (l) => idComprasbr(l) !== null;

const urlArquivo = (uri) => `${API}/licitacao/hal/public/arquivos?uri=${encodeURIComponent(uri)}&thumbnail=false`;

// Tipo do ComprasBR → tipo do LicitaOK. Sem tipo conclusivo (ADENDO, ANEXO...), quem chama decide pelo nome
// do arquivo (um "Anexos do Edital.zip" é aberto e cada PDF de dentro é classificado pelo nome).
const TIPOS = { EDITAL: 'edital', TERMO_REFERENCIA: 'tr', TERMO_DE_REFERENCIA: 'tr', PROJETO_BASICO: 'tr', AVISO: 'anexo', ATA: 'anexo' };
const NOMES = { EDITAL: 'Edital', ADENDO: 'Adendo', AVISO: 'Aviso', ANEXO: 'Anexo', ATA: 'Ata', ESCLARECIMENTO: 'Esclarecimento', IMPUGNACAO: 'Impugnação' };

async function documentos(l, { buscarJson = (u) => getJson(u, { retries: 2, timeoutMs: 30_000 }) } = {}) {
  const id = idComprasbr(l);
  if (id === null) return [];
  const j = await buscarJson(`${API}/licitacao-readonly/api/licitacao/public/portal/paginaInterna/idLicitacao=${id}`);
  const docs = (j && Array.isArray(j.documentos)) ? j.documentos : [];
  const vistos = new Set();
  const lista = [];
  for (const d of docs) {
    if (!d || !d.arquivoUri || (d.situacao && d.situacao !== 'ATIVO') || vistos.has(d.arquivoUri)) continue;
    vistos.add(d.arquivoUri);
    const tipoFonte = String(d.tipo || '').toUpperCase();
    const nomeTipo = NOMES[tipoFonte] || (tipoFonte ? tipoFonte.charAt(0) + tipoFonte.slice(1).toLowerCase().replace(/_/g, ' ') : null);
    lista.push({
      titulo: String(d.arquivoNome || nomeTipo || 'Documento').slice(0, 300),
      tipoInformado: nomeTipo,
      tipoId: null,
      tipo: TIPOS[tipoFonte],
      url: urlArquivo(d.arquivoUri),
      seq: lista.length + 1,
    });
  }
  return lista;
}

module.exports = { idComprasbr, ehComprasbr, documentos, urlArquivo };
