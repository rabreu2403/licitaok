'use strict';
// Empresa → Usuários: cada caixa de equipe (Análise Inicial, Jurídica, Gerente do bid) é salva ao clicar.
(function () {
  if (!window.fetch) return;
  document.querySelectorAll('form.equipes-form').forEach((form) => {
    const status = form.querySelector('.equipes-status');
    let timer;
    let fila = Promise.resolve();

    function mostrar(tipo, msg) {
      clearTimeout(timer);
      status.className = 'equipes-status ' + tipo;
      status.textContent = msg;
      if (tipo === 'ok') timer = setTimeout(() => { status.textContent = ''; }, 2000);
    }

    form.addEventListener('submit', (e) => e.preventDefault());
    form.addEventListener('change', (e) => {
      const caixa = e.target;
      if (caixa.type !== 'checkbox') return;
      // CNPJs (Usuários): "edita" exige ver o CNPJ; tirar o "ver" tira o "edita".
      if (form.classList.contains('cnpjs-nivel')) {
        const par = (nome) => form.querySelector(`input[name="${nome}"][value="${caixa.value}"]`);
        if (caixa.name === 'editar' && caixa.checked && par('cnpj')) par('cnpj').checked = true;
        if (caixa.name === 'cnpj' && !caixa.checked && par('editar')) par('editar').checked = false;
      }
      mostrar('salvando', 'Salvando…');
      const corpo = new URLSearchParams(new FormData(form));
      // Envia em ordem: cliques rápidos não se atropelam.
      fila = fila.then(async () => {
        try {
          const r = await fetch(form.action, {
            method: 'POST',
            headers: { 'X-Requested-With': 'fetch', Accept: 'application/json' },
            body: corpo,
            credentials: 'same-origin',
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) throw new Error(j.mensagem || 'Não foi possível salvar. Tente de novo.');
          mostrar('ok', '✓ Salvo');
        } catch (err) {
          caixa.checked = !caixa.checked; // volta ao estado anterior
          mostrar('erro', err.message);
        }
      });
    });
  });
})();
