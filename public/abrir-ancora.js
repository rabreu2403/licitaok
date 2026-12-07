// Link com âncora para um <details> fechado (ex.: #historico-status): abre e rola até ele.
(function () {
  var id = location.hash && decodeURIComponent(location.hash.slice(1));
  var el = id && document.getElementById(id);
  if (el && el.tagName === 'DETAILS') { el.open = true; el.scrollIntoView(); }
})();
