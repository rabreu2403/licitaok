'use strict';
/**
 * Texto de um PDF de diário oficial (pdfjs-dist, sem programas externos).
 * Mantém as quebras de linha do PDF (hasEOL) e separa as páginas com "\n\n", para o separador de avisos
 * (./diario-texto.js) reconhecer títulos em linhas próprias. PDF escaneado (só imagem) devolve texto vazio.
 *
 * Desempenho (dez/2026): ler um diário de centenas de páginas ocupa o processador por minutos. Feito no mesmo
 * processo do site, o site parava de responder enquanto isso (o "app travando" das coletas de hora em hora).
 * Agora textoDoPdf lê o PDF numa thread separada (worker_threads), um PDF por vez no app inteiro, com memória
 * limitada; a thread é encerrada no fim de cada PDF, devolvendo a memória. textoDoPdfAqui lê na thread atual
 * (usado pela própria thread e pelos testes).
 */
const path = require('path');
const { Worker } = require('worker_threads');
// S9: falha rápido num PDF gigante (pathológico), para não ocupar a fila única (um PDF por vez) por minutos à toa.
const MAX_PDF_BYTES = Number(process.env.PDF_MAX_MB || 150) * 1048576;

let pdfjs = null;
async function carregar() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

const MEMORIA_MB = Number(process.env.PDF_MEMORIA_MB || 768);

/**
 * buf (Buffer/Uint8Array) -> texto, lido aqui mesmo. opcoes.maxPaginas limita páginas lidas (padrão 1500).
 * opcoes.separador: texto entre as páginas (padrão linha em branco).
 * opcoes.prazoMs: para de ler quando o tempo acaba e devolve o que já leu (sem travar a fonte).
 */
async function textoDoPdfAqui(buf, { maxPaginas = 1500, prazoMs = 10 * 60 * 1000, separador = '\n\n' } = {}) {
  const { getDocument } = await carregar();
  const data = buf instanceof Uint8Array && !Buffer.isBuffer(buf) ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const doc = await getDocument({ data: new Uint8Array(data), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  const fim = Date.now() + prazoMs;
  const paginas = [];
  try {
    const total = Math.min(doc.numPages, maxPaginas);
    for (let n = 1; n <= total; n++) {
      if (Date.now() > fim) break;
      const pagina = await doc.getPage(n);
      const conteudo = await pagina.getTextContent();
      let linha = '';
      const linhas = [];
      for (const it of conteudo.items) {
        if (typeof it.str !== 'string') continue;
        linha += it.str;
        if (it.hasEOL) { linhas.push(linha); linha = ''; }
      }
      if (linha) linhas.push(linha);
      paginas.push(linhas.join('\n'));
      pagina.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return paginas.join(separador);
}

// Fila: um PDF por vez no app inteiro (várias fontes coletam ao mesmo tempo; cada PDF pode ter 150 MB).
let fila = Promise.resolve();

function lerNaThread(buf, opcoes, separar = null) {
  if (buf.byteLength > MAX_PDF_BYTES) return Promise.reject(new Error(`PDF acima de ${Math.round(MAX_PDF_BYTES / 1048576)} MB; não será lido`));
  const item = buf.byteLength > 20 * 1048576 ? 'PDF acima de 20 MB' : buf.byteLength > 5 * 1048576 ? 'PDF de 5 a 20 MB' : 'PDF até 5 MB';
  return require('../componentes').medir('pdf', item, () => new Promise((resolve, reject) => {
    // Cópia própria do conteúdo, transferida (sem nova cópia) para a thread.
    const dados = new Uint8Array(buf.byteLength);
    dados.set(buf instanceof Uint8Array ? buf : new Uint8Array(buf));
    const w = new Worker(path.join(__dirname, 'pdf-worker.js'), {
      workerData: { opcoes, separar },
      resourceLimits: { maxOldGenerationSizeMb: MEMORIA_MB },
    });
    let terminou = false;
    const fim = (erro, texto) => {
      if (terminou) return;
      terminou = true;
      clearTimeout(limite);
      w.terminate().catch(() => {});
      if (erro) reject(erro); else resolve(texto);
    };
    // A thread já para sozinha no prazo; isto é só a garantia caso ela trave.
    const limite = setTimeout(() => fim(new Error('leitura do PDF passou do tempo limite')), (opcoes.prazoMs || 10 * 60 * 1000) + 60_000);
    w.once('message', (m) => (m && m.ok ? fim(null, m.resultado) : fim(new Error((m && m.erro) || 'falha ao ler o PDF'))));
    w.once('error', (e) => fim(e));
    w.once('exit', (code) => fim(new Error(`leitura do PDF interrompida (código ${code})`)));
    w.postMessage(dados, [dados.buffer]);
  }));
}

/** buf -> texto, lido numa thread separada (ver o comentário no topo). Mesmas opções de textoDoPdfAqui. */
function textoDoPdf(buf, opcoes = {}) {
  if (process.env.PDF_SEM_THREAD === '1') return textoDoPdfAqui(buf, opcoes);
  const vez = fila.then(() => lerNaThread(buf, opcoes));
  fila = vez.catch(() => {});
  return vez;
}

/**
 * buf -> { temTexto, avisos } de um diário oficial: lê o PDF e separa os avisos (./diario-texto.js) na mesma
 * thread separada. Separar o texto de um diário grande (milhões de caracteres) também ocupava o servidor por
 * 1 a 3 s (medido em /diag/processo, dez/2026); assim só a lista de avisos volta para o processo do site.
 */
function avisosDoPdf(buf, { base = '', ...opcoes } = {}) {
  if (process.env.PDF_SEM_THREAD === '1') return separarAqui(textoDoPdfAqui(buf, opcoes), base);
  const vez = fila.then(() => lerNaThread(buf, opcoes, { base }));
  fila = vez.catch(() => {});
  return vez;
}

async function separarAqui(texto, base) {
  const t = await texto;
  const temTexto = t.replace(/\s/g, '').length > 0;
  return { temTexto, avisos: temTexto ? require('./diario-texto').separarAvisos(t, { base }) : [] };
}

module.exports = { textoDoPdf, textoDoPdfAqui, avisosDoPdf, separarAqui };
