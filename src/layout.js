'use strict';
/**
 * Layout do app escolhido por cada usuário (Minha conta > Layout do app), separado para computador e celular.
 * Fica em users.layout (JSONB): { desktop: {...}, celular: {...} }. NULL = padrão. O aparelho é decidido pela largura da
 * tela (public/layout.css, corte em 900 px); só a tela inicial, que é um redirecionamento, olha o navegador (User-Agent).
 */
const db = require('./db');

const APARELHOS = ['desktop', 'celular'];

// Itens do menu na ordem padrão. O link e os contadores ficam em views/partials/header.ejs.
const MENU = [
  { id: 'licitacoes', nome: 'Licitações' },
  { id: 'favoritos', nome: 'Acompanhamento' },
  { id: 'perfil', nome: 'Perfil' },
  { id: 'documentos', nome: 'Documentos' },
  { id: 'time', nome: 'Time de Licitação' },
  { id: 'usuarios', nome: 'Usuários', quando: (u) => u.role === 'admin' },
  { id: 'ajuda', nome: 'Ajuda' },
  { id: 'suporte', nome: 'Suporte', quando: (u, ehSuporte) => !!ehSuporte },
  { id: 'plataforma', nome: 'Plataforma', quando: (u) => !!u.is_platform_admin },
];
const IDS = MENU.map((m) => m.id);

const INICIO = {
  licitacoes: { nome: 'Licitações', url: '/licitacoes' },
  duvida: { nome: 'Fiquei na dúvida', url: '/a-verificar' },
  favoritos: { nome: 'Acompanhamento', url: '/favoritos' },
  documentos: { nome: 'Documentos', url: '/documentos/certidoes' },
  time: { nome: 'Time de Licitação', url: '/time' },
  perfil: { nome: 'Perfil', url: '/empresa/perfil' },
};

// Opções de cada aparelho: a primeira é o padrão.
const OPCOES = {
  desktop: {
    menu: [['topo', 'Menu no topo'], ['lateral', 'Menu lateral'], ['trilho', 'Barra estreita de ícones']],
    densidade: [['confortavel', 'Confortável'], ['compacta', 'Compacta']],
    texto: [['normal', 'Normal'], ['pequeno', 'Pequeno'], ['grande', 'Grande']],
    largura: [['centralizada', 'Centralizada'], ['inteira', 'Tela inteira']],
  },
  celular: {
    menu: [['topo', 'Menu no topo'], ['rodape', 'Barra no rodapé'], ['gaveta', 'Menu ☰'], ['blocos', 'Início em blocos']],
    densidade: [['confortavel', 'Confortável'], ['compacta', 'Compacta']],
    texto: [['normal', 'Normal'], ['pequeno', 'Pequeno'], ['grande', 'Grande']],
  },
};
const NO_RODAPE = 4; // itens que cabem na barra do rodapé; os seguintes vão para "Mais"

const lista = (v) => (v === undefined || v === null ? [] : [].concat(v)).map(String);
const unicos = (v) => [...new Set(lista(v).filter((x) => IDS.includes(x)))];

/** Preferências completas de um aparelho, a partir do que está gravado (ou de um formulário): o que faltar ou não existir vira padrão. */
function normalizar(aparelho, bruto) {
  const b = bruto && typeof bruto === 'object' ? bruto : {};
  const r = {};
  for (const [campo, ops] of Object.entries(OPCOES[aparelho])) r[campo] = ops.some(([v]) => v === b[campo]) ? b[campo] : ops[0][0];
  r.inicio = Object.hasOwn(INICIO, String(b.inicio)) ? b.inicio : 'licitacoes';
  const ordem = unicos(b.ordem);
  r.ordem = [...ordem, ...IDS.filter((id) => !ordem.includes(id))]; // item novo do app entra no fim, à vista
  r.ocultos = unicos(b.ocultos);
  return r;
}
const ler = (layout) => Object.fromEntries(APARELHOS.map((a) => [a, normalizar(a, layout && layout[a])]));

/** Lê o formulário: campos "<aparelho>_<campo>", a ordem dos itens e os marcados para aparecer no menu. */
function doForm(body) {
  const layout = {};
  for (const a of APARELHOS) {
    const campo = (c) => body[`${a}_${c}`];
    const mostrar = lista(campo('mostrar'));
    const ordem = unicos(campo('ordem'));
    const b = { ordem, ocultos: ordem.filter((id) => !mostrar.includes(id)), inicio: campo('inicio') };
    for (const c of Object.keys(OPCOES[a])) b[c] = campo(c);
    layout[a] = normalizar(a, b);
  }
  return layout;
}

/** Itens do menu que esta pessoa pode ver, na ordem escolhida para o aparelho. */
function itensDo(aparelho, prefs, user, ehSuporte) {
  const pode = new Map(MENU.filter((m) => !m.quando || m.quando(user, ehSuporte)).map((m) => [m.id, m]));
  return prefs[aparelho].ordem.filter((id) => pode.has(id)).map((id) => ({ ...pode.get(id), oculto: prefs[aparelho].ocultos.includes(id) }));
}

/** O que o cabeçalho precisa para montar a página: classes do <html>, posição de cada item e quais ficam em "Mais". */
function paraTela(user, ehSuporte) {
  const prefs = ler(user.layout);
  const classes = [];
  for (const [a, pre] of [['desktop', 'ld'], ['celular', 'lc']]) {
    for (const [campo, ops] of Object.entries(OPCOES[a])) if (prefs[a][campo] !== ops[0][0]) classes.push(`${pre}-${campo}-${prefs[a][campo]}`);
  }
  const itens = {};
  for (const a of APARELHOS) {
    let visiveis = 0;
    itensDo(a, prefs, user, ehSuporte).forEach((m, i) => {
      const mais = m.oculto || (a === 'celular' && prefs.celular.menu === 'rodape' && visiveis >= NO_RODAPE);
      if (!mais) visiveis++;
      (itens[m.id] = itens[m.id] || { id: m.id })[a] = { ordem: i, mais };
    });
  }
  return { classes: classes.join(' '), itens: Object.values(itens) };
}

const ehCelular = (req) => /Mobi|iPhone|iPod|Android.+Mobile/i.test((req.get && req.get('user-agent')) || '');
/** Endereço da tela inicial da pessoa no aparelho que fez o pedido. */
function telaInicial(user, req) {
  const p = ler(user && user.layout)[ehCelular(req) ? 'celular' : 'desktop'];
  return p.menu === 'blocos' ? '/inicio' : INICIO[p.inicio].url; // nos blocos, a própria tela inicial é o menu
}

const gravar = (userId, layout) => db.query('UPDATE users SET layout = $2 WHERE id = $1', [userId, layout ? JSON.stringify(layout) : null]);

module.exports = { APARELHOS, MENU, INICIO, OPCOES, NO_RODAPE, normalizar, ler, doForm, itensDo, paraTela, ehCelular, telaInicial, gravar };
