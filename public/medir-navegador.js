// Desempenho no navegador (Plataforma > Desempenho): ao sair da tela, envia uma vez o tempo de carregamento, a maior
// travada causada por JavaScript e o arquivo/linha dos erros de script. Nenhum texto, campo ou dado da tela é enviado.
(function () {
  var trava = 0, erros = [], enviado = false;
  try {
    new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { trava = Math.max(trava, e.duration); }); }).observe({ type: 'longtask', buffered: true });
  } catch (e) { trava = -1; } // navegador sem essa medida (Safari, Firefox)
  function anotar(texto) {
    var m = /\/static\/([\w.-]+\.js)[^\s:)]*:(\d+)/.exec(texto || '');
    if (m && erros.length < 5) erros.push(m[1] + ':' + m[2]);
  }
  addEventListener('error', function (e) { if (e.filename) anotar(e.filename + ':' + e.lineno); });
  addEventListener('unhandledrejection', function (e) { anotar(e.reason && e.reason.stack); });
  function enviar() {
    var csrf = document.querySelector('input[name=_csrf]');
    var nav = performance.getEntriesByType('navigation')[0];
    if (enviado || !csrf || !navigator.sendBeacon) return;
    enviado = true;
    navigator.sendBeacon('/desempenho/navegador', new URLSearchParams({
      _csrf: csrf.value, tela: location.pathname, carga: Math.round(nav && nav.loadEventEnd || 0), trava: Math.round(trava), erros: erros.join(','),
    }));
  }
  addEventListener('pagehide', enviar);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') enviar(); });
})();
