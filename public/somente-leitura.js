'use strict';
// Acompanhamento em "só vê" (CNPJ sem "edita" para o usuário): desliga os formulários que alteram o acompanhamento.
// O servidor recusa as alterações de qualquer forma; aqui é só para não oferecer botões que não funcionam.
(function () {
  const altera = /^\/(processos|favoritos)\/|^\/licitacoes\/\d+\/(favorito|arquivos)/;
  document.querySelectorAll('form').forEach((f) => {
    if ((f.method || '').toLowerCase() !== 'post') return;
    let caminho = '';
    try { caminho = new URL(f.action, location.href).pathname; } catch (e) { return; }
    if (!altera.test(caminho)) return;
    f.querySelectorAll('input, select, textarea, button').forEach((c) => { c.disabled = true; });
    f.title = 'Somente leitura: você não edita os acompanhamentos deste CNPJ.';
    f.classList.add('so-leitura');
    f.addEventListener('submit', (e) => e.preventDefault());
  });
})();
