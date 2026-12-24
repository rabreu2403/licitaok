'use strict';
/**
 * Arquivos do edital para o parecer de IA: classifica (Edital, Termo de Referência, outros anexos),
 * abre arquivos ZIP (muitos órgãos publicam "edital e anexos.zip") e escolhe o que a IA vai ler,
 * sempre com o Edital e o Termo de Referência primeiro.
 */
const zlib = require('zlib');
const path = require('path');
const { Worker } = require('worker_threads');

const TIPOS = { edital: 'Edital', tr: 'Termo de Referência', anexo: 'Anexo' };

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Classifica um texto (nome, título ou tipo). O TR é testado antes do edital porque nomes como
// "Anexo I - Termo de Referência do Edital" são do TR.
function classificarTexto(texto) {
  const t = norm(texto);
  if (/termo\s*(de\s*)?referencia|(^|[^a-z])t\.?\s?r\.?([^a-z]|$)|projeto\s*basico|especificac(ao|oes)\s*tecnicas?|memorial\s*descritivo|caderno\s*de\s*(especificac|encargos)/.test(t)) return 'tr';
  if (/edital|instrumento\s*convocatorio/.test(t)) return 'edital';
  return 'anexo';
}

// IDs de "tipo de documento" do PNCP usados quando o nome do tipo não vem na resposta.
const TIPO_POR_ID = { 1: 'edital' /* Aviso de Contratação Direta */, 2: 'edital', 4: 'tr', 6: 'tr' /* Projeto Básico */ };

// O TIPO informado no PNCP ("Edital", "Termo de Referência"...) é o que vale: o nome do arquivo
// muitas vezes não diz nada (ex.: o TR publicado como "140/2026.pdf"). Só sem tipo conclusivo
// é que o título/nome do arquivo é usado.
function classificar(tipoInformado, titulo, tipoId) {
  if (tipoInformado) {
    const t = norm(tipoInformado);
    if (/aviso\s*de\s*contratacao\s*direta/.test(t)) return 'edital'; // na dispensa, faz o papel do edital
    const porTipo = classificarTexto(tipoInformado);
    if (porTipo !== 'anexo') return porTipo;
  } else if (TIPO_POR_ID[tipoId]) {
    return TIPO_POR_ID[tipoId];
  }
  return classificarTexto(titulo);
}

const ehPdf = (buf) => !!buf && buf.length > 4 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
const ehZip = (buf) => !!buf && buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;

/**
 * Lê um ZIP (sem ZIP64 nem criptografia) e devolve os arquivos: [{ nome, buf }].
 * Arquivos com erro são pulados. limiteBytes evita "bombas" de compactação.
 */
function abrirZip(buf, { limiteBytes = 60 * 1024 * 1024, orcamento = null } = {}) {
  const saida = [];
  let fim = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { fim = i; break; }
  }
  if (fim < 0) return saida;
  const total = buf.readUInt16LE(fim + 10);
  let p = buf.readUInt32LE(fim + 16);
  let usados = 0;
  for (let n = 0; n < total && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const metodo = buf.readUInt16LE(p + 10);
    const tamComp = buf.readUInt32LE(p + 20);
    const tam = buf.readUInt32LE(p + 24);
    const lenNome = buf.readUInt16LE(p + 28);
    const lenExtra = buf.readUInt16LE(p + 30);
    const lenCom = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nome = buf.subarray(p + 46, p + 46 + lenNome).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + lenNome + lenExtra + lenCom;
    if (nome.endsWith('/') || flags & 1) continue;
    if (orcamento && orcamento.arquivos <= 0) break; // teto de nº de arquivos (agregado entre ZIPs aninhados)
    // Teto de bytes por ZIP e agregado (orçamento compartilhado): evita "bomba" de compactação.
    const restante = Math.min(limiteBytes - usados, orcamento ? orcamento.bytes : Infinity);
    if (restante <= 0 || tam > restante) continue;
    try {
      if (buf.readUInt32LE(local) !== 0x04034b50) continue;
      const ini = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const dados = buf.subarray(ini, ini + tamComp);
      const conteudo = metodo === 0 ? Buffer.from(dados) : metodo === 8 ? zlib.inflateRawSync(dados, { maxOutputLength: restante }) : null;
      if (!conteudo) continue;
      usados += conteudo.length;
      if (orcamento) { orcamento.bytes -= conteudo.length; orcamento.arquivos -= 1; }
      saida.push({ nome: nome.split('/').pop(), buf: conteudo });
    } catch { /* arquivo corrompido ou grande demais: pula */ }
  }
  return saida;
}

/**
 * Transforma arquivos baixados em PDFs classificados. Abre ZIPs (um nível dentro do outro também).
 * Entrada: [{ titulo, tipoInformado?, tipoId?, buf }]. Saída: { pdfs: [{ titulo, tipo, buf }], ignorados: [texto] }.
 */
function extrairPdfs(arquivos) {
  const pdfs = [];
  const ignorados = [];
  // Orçamento agregado contra "bomba" de ZIP: soma dos descompactados e nº de arquivos entre todos os ZIPs.
  const orcamento = { bytes: 150 * 1024 * 1024, arquivos: 500 };
  const visitar = (titulo, tipoInformado, buf, nivel, tipoPai, tipoId) => {
    if (ehPdf(buf)) {
      // Dentro de um ZIP vale o nome do arquivo; fora, o tipo do PNCP e o título.
      let tipo = classificar(tipoInformado, titulo, tipoId);
      if (tipo === 'anexo' && tipoPai === 'tr') tipo = 'tr';
      pdfs.push({ titulo, tipo, buf });
    } else if (ehZip(buf) && nivel < 2) {
      const dentro = abrirZip(buf, { orcamento });
      if (!dentro.length) ignorados.push(`${titulo} (ZIP vazio ou protegido)`);
      const pai = classificar(tipoInformado, titulo, tipoId);
      for (const f of dentro) visitar(`${f.nome} (em ${titulo})`, null, f.buf, nivel + 1, pai);
    } else if (nivel === 0 || /\.(docx?|odt|rar|7z)$/i.test(titulo)) {
      const ext = (/\.([a-z0-9]{2,4})$/i.exec(titulo) || [])[1];
      ignorados.push(`${titulo} (${ext ? ext.toUpperCase() : 'formato'} não lido; só PDF e ZIP)`);
    }
  };
  for (const a of arquivos) visitar(a.titulo, a.tipoInformado, a.buf, 0, null, a.tipoId);
  return { pdfs, ignorados };
}

/**
 * O mesmo que extrairPdfs, mas com os ZIPs abertos numa thread separada: descompactar dezenas de MB no processo
 * do site deixava todas as pessoas esperando. Sem ZIP não há o que descompactar, e a resposta sai na hora.
 */
function extrairPdfsFora(arquivos) {
  if (!arquivos.some((a) => ehZip(a.buf))) return Promise.resolve(extrairPdfs(arquivos));
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'edital-zip-worker.js'), {
      workerData: arquivos.map(({ titulo, tipoInformado, tipoId, buf }) => ({ titulo, tipoInformado, tipoId, buf })),
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const limite = setTimeout(() => { w.terminate(); reject(new Error('a abertura do ZIP passou do tempo limite')); }, 60_000);
    w.once('message', (r) => { clearTimeout(limite); resolve({ ignorados: r.ignorados, pdfs: r.pdfs.map((p) => ({ ...p, buf: Buffer.from(p.buf.buffer) })) }); });
    w.once('error', (e) => { clearTimeout(limite); reject(e); });
    w.once('exit', (c) => { clearTimeout(limite); reject(new Error(`abertura do ZIP interrompida (código ${c})`)); });
  });
}

const PRIORIDADE = { edital: 0, tr: 1, anexo: 2 };

/**
 * Escolhe os PDFs que cabem no pedido: primeiro um Edital e um Termo de Referência (o primeiro de
 * cada na ordem do PNCP), depois os demais, até o limite de bytes e de arquivos.
 */
function escolher(pdfs, { maxBytes, maxArquivos }) {
  const ordem = pdfs.map((p, i) => ({ ...p, i })).sort((a, b) => PRIORIDADE[a.tipo] - PRIORIDADE[b.tipo] || a.i - b.i);
  const primeiro = (tipo) => ordem.find((p) => p.tipo === tipo);
  const fila = [primeiro('edital'), primeiro('tr')].filter(Boolean);
  for (const p of ordem) if (!fila.includes(p)) fila.push(p);
  const lidos = [];
  const fora = [];
  let total = 0;
  for (const p of fila) {
    if (lidos.length >= maxArquivos) { fora.push(`${p.titulo} (limite de arquivos)`); continue; }
    if (total + p.buf.length > maxBytes) { fora.push(`${p.titulo} (não coube no limite de tamanho)`); continue; }
    total += p.buf.length;
    lidos.push(p);
  }
  // Mantém o Edital e o TR no começo, depois a ordem original.
  lidos.sort((a, b) => PRIORIDADE[a.tipo] - PRIORIDADE[b.tipo] || a.i - b.i);
  return { lidos: lidos.map(({ i, ...p }) => p), fora };
}

module.exports = { TIPOS, classificar, ehPdf, ehZip, abrirZip, extrairPdfs, extrairPdfsFora, escolher };
