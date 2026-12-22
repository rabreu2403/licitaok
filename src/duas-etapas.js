'use strict';
// Verificação em duas etapas (TOTP, RFC 6238): código de 6 dígitos do aplicativo autenticador, pedido depois da senha.
// É opcional: cada pessoa liga em Minha conta. Há 8 códigos de reserva, de uso único, para quando o celular se perde.
const crypto = require('crypto');
const db = require('./db');

const PASSO = 30;                       // segundos de validade de cada código
const FOLGA = 1;                        // aceita um passo antes e um depois (relógio do celular um pouco fora)
const VALIDADE_MS = 10 * 60_000;        // prazo entre a senha e o código
const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(buf) {
  let bits = 0; let valor = 0; let out = '';
  for (const b of buf) {
    valor = (valor << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALFABETO[(valor >>> bits) & 31]; }
    valor &= (1 << bits) - 1;
  }
  return bits ? out + ALFABETO[(valor << (5 - bits)) & 31] : out;
}
function deBase32(txt) {
  let bits = 0; let valor = 0; const out = [];
  for (const c of String(txt)) {
    valor = (valor << 5) | ALFABETO.indexOf(c); bits += 5;
    if (bits >= 8) { bits -= 8; out.push((valor >>> bits) & 255); }
    valor &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

const novoSegredo = () => base32(crypto.randomBytes(20));
const passoDe = (ms = Date.now()) => Math.floor(ms / 1000 / PASSO);

function codigo(segredo, passo = passoDe()) {
  const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(passo));
  const h = crypto.createHmac('sha1', deBase32(segredo)).update(n).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Passo de tempo em que o código vale, ou null. `ultimo` = último passo já usado: o mesmo código não vale duas vezes. */
function conferir(segredo, digitado, ultimo = 0, agora = Date.now()) {
  const d = String(digitado || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(d)) return null;
  const atual = passoDe(agora);
  let achou = null;
  for (let p = atual - FOLGA; p <= atual + FOLGA; p++) {
    if (crypto.timingSafeEqual(Buffer.from(codigo(segredo, p)), Buffer.from(d)) && p > Number(ultimo || 0)) achou = p;
  }
  return achou;
}

// Códigos de reserva: 50 bits aleatórios cada, guardados só como hash.
const limpar = (c) => String(c || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
const hashReserva = (c) => crypto.createHash('sha256').update(limpar(c)).digest('hex');
function novosReserva(n = 8) {
  return Array.from({ length: n }, () => base32(crypto.randomBytes(7)).slice(0, 10).replace(/^(.{5})/, '$1-'));
}

const endereco = (segredo, email) => `otpauth://totp/${encodeURIComponent(`LicitaOK:${email}`)}?secret=${segredo}&issuer=LicitaOK`;
const qr = (segredo, email) => require('qrcode').toDataURL(endereco(segredo, email), { margin: 1, width: 220 });

/** Confere o código (do aplicativo ou de reserva) e o gasta no mesmo comando: dois pedidos juntos não usam o mesmo. */
async function usar(userId, digitado) {
  const { rows: [u] } = await db.query('SELECT totp_segredo, totp_ultimo FROM users WHERE id = $1', [userId]);
  if (!u || !u.totp_segredo) return false;
  const passo = conferir(u.totp_segredo, digitado, u.totp_ultimo);
  if (passo) {
    return (await db.query('UPDATE users SET totp_ultimo = $2 WHERE id = $1 AND totp_ultimo < $2', [userId, passo])).rowCount === 1;
  }
  if (limpar(digitado).length !== 10) return false;
  return (await db.query('UPDATE users SET totp_reserva_hash = array_remove(totp_reserva_hash, $2) WHERE id = $1 AND $2 = ANY(totp_reserva_hash)',
    [userId, hashReserva(digitado)])).rowCount === 1;
}

/** Liga e devolve os códigos de reserva (só aparecem uma vez). */
async function ligar(userId, segredo, passo) {
  const reserva = novosReserva();
  await db.query('UPDATE users SET totp_segredo = $2, totp_desde = now(), totp_ultimo = $3, totp_reserva_hash = $4 WHERE id = $1',
    [userId, segredo, passo, reserva.map(hashReserva)]);
  return reserva;
}
const desligar = (userId) => db.query('UPDATE users SET totp_segredo = NULL, totp_desde = NULL, totp_ultimo = 0, totp_reserva_hash = \'{}\' WHERE id = $1', [userId]);

// Entre a senha e o código a sessão guarda só isto (não há userId: nenhuma tela abre). A marca da senha faz a espera
// cair se a senha for trocada nesse meio-tempo.
const marca = (hash) => crypto.createHash('sha256').update(hash).digest('hex').slice(0, 16);
const pendente = (u, next) => ({ id: u.id, next, marca: marca(u.password_hash), ate: Date.now() + VALIDADE_MS });
const pendenteVale = (p, u) => !!p && !!u && u.active && Date.now() < p.ate && p.marca === marca(u.password_hash);

module.exports = { base32, deBase32, novoSegredo, codigo, conferir, passoDe, novosReserva, qr, usar, ligar, desligar, pendente, pendenteVale };
