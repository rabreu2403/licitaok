// Minha conta > Layout do app: as setas mudam a ordem dos itens do menu (a ordem na tela é a ordem enviada).
(function () {
  function acertar(lista) {
    Array.prototype.forEach.call(lista.children, function (li, i) {
      li.querySelector('[data-mover="-1"]').disabled = i === 0;
      li.querySelector('[data-mover="1"]').disabled = i === lista.children.length - 1;
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll('.layout-itens'), function (lista) {
    acertar(lista);
    lista.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-mover]');
      if (!b) return;
      var li = b.closest('li');
      if (b.getAttribute('data-mover') === '-1') { if (li.previousElementSibling) lista.insertBefore(li, li.previousElementSibling); }
      else if (li.nextElementSibling) lista.insertBefore(li.nextElementSibling, li);
      acertar(lista);
      // Mantém o foco para apertar de novo; no fim da lista, passa para a outra seta.
      (b.disabled ? li.querySelector('[data-mover]:not([disabled])') : b).focus();
    });
  });
})();
