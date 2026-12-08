// Tema claro/escuro. Carregado no <head> sem defer, para a página já abrir no tema certo (sem piscar).
// Sem escolha da pessoa, segue o tema do aparelho; a escolha fica neste navegador (localStorage).
(function () {
  var CHAVE = 'licitaok-tema';
  var raiz = document.documentElement;
  var midia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function escolha() { try { return localStorage.getItem(CHAVE); } catch (e) { return null; } }
  function doAparelho() { return midia && midia.matches ? 'escuro' : 'claro'; }
  function aplicar() {
    var e = escolha();
    var tema = e === 'claro' || e === 'escuro' ? e : doAparelho();
    raiz.setAttribute('data-tema', tema);
    var cor = document.querySelector('meta[name="theme-color"]');
    if (cor) cor.setAttribute('content', tema === 'escuro' ? '#0c1a16' : '#0e3b32');
  }
  aplicar();
  if (midia) {
    if (midia.addEventListener) midia.addEventListener('change', aplicar); else if (midia.addListener) midia.addListener(aplicar);
  }
  document.addEventListener('DOMContentLoaded', aplicar);
  document.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-tema-trocar]');
    if (!b) return;
    var novo = raiz.getAttribute('data-tema') === 'escuro' ? 'claro' : 'escuro';
    // Voltando ao tema do aparelho, apaga a escolha: a página volta a acompanhar o aparelho.
    try { if (novo === doAparelho()) localStorage.removeItem(CHAVE); else localStorage.setItem(CHAVE, novo); } catch (e) { /* navegação privada */ }
    aplicar();
  });
})();
