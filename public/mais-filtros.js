// Busca de licitações: os filtros começam recolhidos; "Mais filtros" abre e fecha o painel.
(function () {
  const botao = document.querySelector('.filtros .mais-filtros');
  const painel = document.getElementById('filtros-extra');
  if (!botao || !painel) return;
  botao.addEventListener('click', () => {
    const abrir = painel.hidden;
    painel.hidden = !abrir;
    botao.setAttribute('aria-expanded', String(abrir));
    botao.classList.toggle('on', abrir);
  });
})();
