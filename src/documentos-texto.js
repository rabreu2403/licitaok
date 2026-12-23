'use strict';
/**
 * Consulta aos documentos do edital pelos agentes (Sala do Time e chat de cada agente).
 * Até dez/2026 os agentes só recebiam o resumo do parecer e respondiam "não sei" sobre cláusulas que estavam no edital
 * guardado (ex.: "permite consórcio?"). Aqui o texto dos PDFs é lido uma vez, fica em memória, e só os trechos com os
 * termos pedidos vão para a IA (economia de tokens: o edital inteiro nunca é reenviado).
 */
const db = require('./db');
const EA = require('./edital-arquivos');
const { daEmpresaSql } = require('./arquivos-licitacao');

const MAX_DOCS = 10;          // documentos lidos por edital (os enviados pela empresa primeiro)
const MAX_PAGINAS = 400;      // páginas por documento
const JANELA = 900;           // caracteres por trecho
const MAX_TRECHOS = 8;
const MAX_LEITURA = 9000;     // caracteres ao ler páginas seguidas
const MAX_CACHE = 30;         // documentos com o texto em memória
const PRAZO_MS = 45_000;      // leitura de cada PDF

const FERRAMENTA = {
  name: 'consultar_documentos',
  description: 'Procura no TEXTO dos documentos do edital guardados no LicitaOK (edital, termo de referência, minuta de contrato e anexos, inclusive os enviados pela equipe) e devolve os trechos com o nome do documento e a página. Use sempre que a pergunta for sobre uma regra, exigência, cláusula ou prazo que os outros dados não respondem com clareza. Para ler páginas inteiras, passe documento e pagina.',
  input_schema: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'integer', description: 'Número do edital no LicitaOK.' },
      termos: { type: 'array', items: { type: 'string' }, description: 'De 1 a 8 palavras ou expressões curtas que apareceriam na cláusula, com sinônimos. Ex.: ["consórcio", "consorciadas", "reunidas em consórcio"].' },
      documento: { type: 'integer', description: 'Número do documento (campo "documento" da resposta), para procurar só nele ou ler as páginas dele.' },
      pagina: { type: 'integer', description: 'Com documento: lê a partir desta página, em vez de procurar termos.' },
    },
  },
};

// Um caractere por caractere do original, para a posição achada valer no texto mostrado.
const norm = (s) => Array.from(String(s || ''), (ch) => { const n = ch.normalize('NFD')[0].toLowerCase(); return n.length === ch.length ? n : ch; }).join('');
const limpar = (s) => String(s || '').replace(/(\p{L})-\s*\n\s*(\p{Ll})/gu, '$1$2').replace(/\s+/g, ' ').trim();

const cache = new Map();
function lembrar(chave, paginas) {
  cache.delete(chave);
  cache.set(chave, paginas);
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return paginas;
}

// Texto por página de cada PDF do documento guardado (um ZIP anexado na etapa 1 pode ter vários).
async function lerPaginas(chave, carregar) {
  if (cache.has(chave)) return lembrar(chave, cache.get(chave));
  const buf = await carregar();
  const { textoDoPdf } = require('./sources/pdf-texto');
  const { pdfs } = EA.ehPdf(buf) ? { pdfs: [{ titulo: '', buf }] } : await EA.extrairPdfsFora([{ titulo: 'arquivo', buf }]);
  const paginas = [];
  for (const p of pdfs) {
    const t = await textoDoPdf(p.buf, { maxPaginas: MAX_PAGINAS, prazoMs: PRAZO_MS, separador: '\f' });
    t.split('\f').forEach((x, i) => paginas.push({ n: i + 1, arquivo: p.titulo || undefined, texto: limpar(x) }));
  }
  return lembrar(chave, paginas);
}

/** Documentos com conteúdo guardado que a empresa pode ver (sem os bytes). Os enviados pela equipe vêm primeiro. */
async function listar(companyId, lid) {
  const { rows } = await db.query(
    `SELECT 'arquivo' AS origem, id, tipo, titulo, enviado_por IS NOT NULL AS enviado, criado_em AS em FROM licitacao_arquivos
      WHERE licitacao_id = $2 AND conteudo IS NOT NULL AND ${daEmpresaSql('$1')}
     UNION ALL
     SELECT 'etapa1', id, CASE descricao WHEN 'Edital' THEN 'edital' WHEN 'Termo de Referência' THEN 'tr' ELSE 'anexo' END, nome_arquivo, true, created_at
       FROM documentos WHERE company_id = $1 AND licitacao_id = $2 AND etapa = 1 AND nome_arquivo ~* '\\.(pdf|zip)$'
     ORDER BY 5 DESC, 6 DESC, 2`, [companyId, lid]);
  const peso = { edital: 0, tr: 1, anexo: 2 };
  return rows.sort((a, b) => b.enviado - a.enviado || (peso[a.tipo] ?? 3) - (peso[b.tipo] ?? 3)).slice(0, MAX_DOCS)
    .map((d, i) => ({ ...d, documento: i + 1 }));
}

const carregarDoc = (companyId, d) => async () => {
  const { rows: [r] } = d.origem === 'arquivo'
    ? await db.query('SELECT conteudo FROM licitacao_arquivos WHERE id = $1', [d.id])
    : await db.query('SELECT conteudo FROM documentos WHERE id = $1 AND company_id = $2', [d.id, companyId]);
  if (!r) throw new Error('documento removido');
  return r.conteudo;
};

/** Trechos com mais termos diferentes primeiro; termo raro vale mais que termo que aparece em toda página. */
function procurar(docs, termos) {
  const ts = [...new Set(termos.map((t) => norm(limpar(t))).filter((t) => t.length >= 2))].slice(0, 8);
  const janelas = [];
  for (const d of docs) {
    for (const p of d.paginas) {
      const n = norm(p.texto);
      let ate = -1;
      const achados = ts.flatMap((t) => { const r = []; for (let i = n.indexOf(t); i >= 0; i = n.indexOf(t, i + t.length)) r.push(i); return r; }).sort((a, b) => a - b);
      for (const i of achados) {
        if (i < ate) continue; // já está no trecho anterior
        const ini = Math.max(0, i - JANELA / 3); ate = ini + JANELA;
        const corte = n.slice(ini, ate);
        janelas.push({ documento: d.documento, pagina: p.n, arquivo: p.arquivo, termos: ts.filter((t) => corte.includes(t)), trecho: p.texto.slice(ini, ate) });
      }
    }
  }
  const df = (t) => janelas.filter((j) => j.termos.includes(t)).length;
  const peso = new Map(ts.map((t) => [t, 1 + Math.log((janelas.length + 1) / (df(t) + 1))]));
  const nota = (j) => j.termos.reduce((s, t) => s + peso.get(t), 0);
  return { total: janelas.length, trechos: janelas.map((j, i) => ({ j, i, s: nota(j) })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, MAX_TRECHOS).map((x) => x.j) };
}

/** Ferramenta consultar_documentos. Confere o acesso da pessoa ao edital antes de abrir qualquer arquivo. */
async function consultar(companyId, user, inp) {
  const lid = Number(inp.id) || 0;
  if (!(await require('./usuarioCnpjs').nivelEdital({ ...user, company_id: companyId }, lid))) {
    return { texto: 'SEM ACESSO: a pessoa não está habilitada na empresa (CNPJ) que acompanha este edital. Não comente nada dele; o administrador libera em Usuários.', erro: true };
  }
  const todos = await listar(companyId, lid);
  if (!todos.length) {
    return `Nenhum documento deste edital está guardado. A pessoa pode enviar o PDF em /licitacoes/${lid}, em "Documentos do edital", botão "Enviar arquivo" (o edital precisa estar acompanhado).`;
  }
  const escolhidos = inp.documento ? todos.filter((d) => d.documento === Number(inp.documento)) : todos;
  if (!escolhidos.length) return { texto: `Não existe o documento ${inp.documento}. Há de 1 a ${todos.length}.`, erro: true };
  const termos = (Array.isArray(inp.termos) ? inp.termos : []).map(String).filter((t) => t.trim());
  if (!termos.length && !(inp.documento && inp.pagina)) return { texto: 'Passe termos para procurar, ou documento e pagina para ler.', erro: true };
  for (const d of escolhidos) {
    try { d.paginas = await lerPaginas(`${d.origem}:${d.id}`, carregarDoc(companyId, d)); } catch (e) { d.paginas = []; d.falha = true; console.error('[documentos]', d.id, e.message); }
    d.semTexto = !d.falha && !d.paginas.some((p) => p.texto.length > 20);
  }
  const documentos = escolhidos.map((d) => ({
    documento: d.documento, tipo: EA.TIPOS[d.tipo] || d.tipo, titulo: d.titulo, enviado_pela_equipe: d.enviado || undefined, paginas: d.paginas.length,
    aviso: d.falha ? 'não foi possível ler' : d.semTexto ? 'PDF escaneado (imagem), sem texto para procurar' : undefined,
  }));
  if (inp.documento && inp.pagina) {
    const d = escolhidos[0]; const i = Math.max(0, Number(inp.pagina) - 1); let texto = '';
    for (const p of d.paginas.slice(i)) {
      if (texto && texto.length + p.texto.length > MAX_LEITURA) break;
      texto += `\n[página ${p.n}] ${p.texto}`;
    }
    return JSON.stringify({ documentos, texto: texto.slice(0, MAX_LEITURA).trim() || 'Página sem texto.' });
  }
  const { total, trechos } = procurar(escolhidos, termos);
  const ilegiveis = documentos.some((d) => d.aviso);
  return JSON.stringify({
    documentos, trechos_encontrados: total, trechos,
    observacao: total ? undefined : `Nenhum trecho com esses termos nos documentos que têm texto. Tente sinônimos antes de concluir que o edital não trata do assunto.${ilegiveis ? ' Há documento que não pôde ser lido: avise a pessoa.' : ''}`,
  });
}

module.exports = { FERRAMENTA, consultar, listar, procurar, _internos: { norm, limpar, cache } };
