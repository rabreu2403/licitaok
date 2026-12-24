'use strict';
// Formatação para as telas (pt-BR, horário de Brasília).
const TZ = 'America/Sao_Paulo';
const dtf = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, dateStyle: 'short' });
const dtfh = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' });
const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

const data = (d) => (d ? dtf.format(new Date(d)) : '—');
const dataHora = (d) => (d ? dtfh.format(new Date(d)) : '—');
// Coluna DATE em texto (AAAA-MM-DD): sem passar por fuso, que mostrava o dia anterior.
const dataSimples = (s) => (s ? String(s).slice(0, 10).split('-').reverse().join('/') : '—');
const moeda = (v) => (v === null || v === undefined || v === '' ? 'Não informado' : brl.format(Number(v)));
const resumo = (s, n = 280) => { s = String(s || ''); return s.length > n ? `${s.slice(0, n).trim()}…` : s; };
function prazo(d) {
  if (!d) return null;
  const dias = Math.ceil((new Date(d) - Date.now()) / 86400000);
  if (dias < 0) return { txt: 'Encerrada', cls: 'muted' };
  if (dias === 0) return { txt: 'Encerra hoje', cls: 'danger' };
  if (dias <= 3) return { txt: `Encerra em ${dias} dia${dias > 1 ? 's' : ''}`, cls: 'danger' };
  if (dias <= 10) return { txt: `Encerra em ${dias} dias`, cls: 'warn' };
  return { txt: `Encerra em ${dias} dias`, cls: 'ok' };
}

module.exports = { data, dataSimples, dataHora, moeda, resumo, prazo };
