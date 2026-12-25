// No celular o menu principal rola na horizontal. Ao abrir uma página nova,
// rola só o menu (não a página) para que o item ativo fique à vista.
(function () {
  var menu = document.querySelector('.topo .menu');
  if (!menu || menu.scrollWidth <= menu.clientWidth) return;
  var ativo = menu.querySelector('a.on');
  if (!ativo) return;
  var esq = ativo.getBoundingClientRect().left - menu.getBoundingClientRect().left + menu.scrollLeft;
  var dir = esq + ativo.offsetWidth;
  if (esq >= menu.scrollLeft && dir <= menu.scrollLeft + menu.clientWidth) return;
  menu.scrollLeft = Math.max(0, esq - (menu.clientWidth - ativo.offsetWidth) / 2);
})();
// "Mais" (itens que a pessoa tirou do menu em Minha conta > Layout do app): fecha ao clicar fora ou com Esc.
(function () {
  var mais = document.querySelector('.menu-mais');
  if (!mais) return;
  document.addEventListener('click', function (ev) { if (mais.open && !mais.contains(ev.target)) mais.open = false; });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && mais.open) { mais.open = false; mais.querySelector('summary').focus(); } });
})();
// Layout "Menu ☰" do celular: o botão abre o menu por cima da página; fecha ao tocar fora ou com Esc.
(function () {
  var botao = document.querySelector('.menu-abrir');
  var barra = document.getElementById('menu-barra');
  if (!botao || !barra) return;
  function abrir(sim) {
    document.documentElement.classList.toggle('menu-aberto', sim);
    botao.setAttribute('aria-expanded', String(sim));
    botao.setAttribute('aria-label', sim ? 'Fechar o menu' : 'Abrir o menu');
  }
  botao.addEventListener('click', function () { abrir(!document.documentElement.classList.contains('menu-aberto')); });
  document.addEventListener('click', function (ev) { if (!barra.contains(ev.target) && !botao.contains(ev.target)) abrir(false); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && document.documentElement.classList.contains('menu-aberto')) { abrir(false); botao.focus(); }
  });
})();
