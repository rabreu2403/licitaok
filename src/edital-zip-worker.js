'use strict';
// Thread que abre os ZIPs dos editais (ver extrairPdfsFora em edital-arquivos.js).
const { parentPort, workerData } = require('worker_threads');
const EA = require('./edital-arquivos');

const r = EA.extrairPdfs(workerData.map((a) => ({ ...a, buf: Buffer.from(a.buf.buffer, a.buf.byteOffset, a.buf.byteLength) })));
// Cada PDF sai com a sua própria memória, transferida sem nova cópia.
const pdfs = r.pdfs.map((p) => ({ ...p, buf: new Uint8Array(p.buf) }));
parentPort.postMessage({ pdfs, ignorados: r.ignorados }, pdfs.map((p) => p.buf.buffer));
