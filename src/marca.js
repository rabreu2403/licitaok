'use strict';
// Logo da plataforma para o tema claro e para o tema escuro (Plataforma > Aparência).
// Sem logo: o topo mostra a marca em texto (✓ LicitaOK). Com um só: ele vale para os dois temas.
const express = require('express');
const db = require('./db');

const TIPOS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
const MAX_KB = 1024;

let cache = null; // { claro, escuro, versao }
async function situacao() {
  if (cache) return cache;
  const { rows: [r] } = await db.query(`SELECT logo_claro IS NOT NULL AS claro, logo_escuro IS NOT NULL AS escuro,
    extract(epoch FROM atualizado_em)::bigint AS versao FROM marca_config WHERE id = 1`);
  cache = { claro: !!(r && r.claro), escuro: !!(r && r.escuro), versao: r ? String(r.versao) : '0' };
  return cache;
}

// Deixa em res.locals.marcaLogos o que o partial views/partials/marca.ejs precisa.
async function locais(req, res, next) {
  try { res.locals.marcaLogos = await situacao(); } catch { res.locals.marcaLogos = null; }
  next();
}

async function gravar(tema, arquivo, userId) {
  if (!['claro', 'escuro'].includes(tema)) throw new Error('tema inválido');
  const col = tema === 'claro' ? 'logo_claro' : 'logo_escuro';
  await db.query(`UPDATE marca_config SET ${col} = $1, ${col}_tipo = $2, atualizado_em = now(), atualizado_por = $3 WHERE id = 1`,
    [arquivo ? arquivo.buffer : null, arquivo ? arquivo.mimetype : null, userId || null]);
  cache = null;
}

// Imagem pública (aparece também na página inicial e no login). Se faltar a do tema pedido, usa a do outro.
const router = express.Router();
router.get('/marca/logo/:tema', async (req, res, next) => {
  try {
    const tema = req.params.tema === 'escuro' ? 'escuro' : 'claro';
    const outro = tema === 'claro' ? 'escuro' : 'claro';
    const { rows: [r] } = await db.query(`SELECT COALESCE(logo_${tema}, logo_${outro}) AS img,
      CASE WHEN logo_${tema} IS NOT NULL THEN logo_${tema}_tipo ELSE logo_${outro}_tipo END AS tipo FROM marca_config WHERE id = 1`);
    if (!r || !r.img) return res.status(404).end();
    res.set('Content-Type', TIPOS[r.tipo] ? r.tipo : 'application/octet-stream');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.set('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
    res.send(r.img);
  } catch (e) { next(e); }
});

module.exports = { TIPOS, MAX_KB, situacao, locais, gravar, router };
