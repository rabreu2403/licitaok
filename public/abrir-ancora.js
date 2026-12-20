// Link com âncora para um <details> fechado (ex.: #historico-status, #marcados): abre e rola até ele.
// Vale ao carregar a página e ao clicar num link da própria página.
(function () {
  function abrir() {
    var id = location.hash && decodeURIComponent(location.hash.slice(1));
    var el = id && document.getElementById(id);
    if (el && el.tagName === 'DETAILS') { el.open = true; el.scrollIntoView(); }
  }
  abrir();
  window.addEventListener('hashchange', abrir);
})();
