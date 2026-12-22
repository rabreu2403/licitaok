// "Fiquei na dúvida": deslizar o cartão como no Tinder. Esquerda = desconsiderar, direita = mandar para "A avaliar".
// O cartão segue o dedo (ou o mouse), gira conforme se afasta e mostra o carimbo; soltando longe ou rápido ele voa para
// fora, soltando perto ele volta com um leve balanço. Os botões do cartão fazem o mesmo voo.
(function () {
  var lista = document.querySelector('[data-deslizar]');
  if (!lista || !window.PointerEvent || !window.fetch) return;
  var csrf = lista.dataset.csrf;
  var calmo = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.documentElement.classList.add('tem-deslizar'); // o cartão que voa não cria rolagem lateral
  var GIRO = 14;       // graus quando o cartão está a uma largura de distância
  var VELOCIDADE = 0.5; // px por ms: um "peteleco" curto também decide

  function num(sel, delta, valor) {
    document.querySelectorAll(sel).forEach(function (el) {
      var n = valor === undefined ? Number(el.textContent.replace(/\D/g, '')) + delta : valor;
      el.textContent = Math.max(0, n).toLocaleString('pt-BR');
    });
  }
  function restam() { return lista.querySelectorAll('.desliza:not(.saiu)').length; }
  function contar(avaliar) {
    num('[data-qtd-duvida]', 0, restam());
    if (avaliar) num('[data-qtd-avaliar]', avaliar);
    var v = document.querySelector('[data-duvida-vazia]');
    if (v) v.hidden = restam() > 0;
  }

  // ---- aviso com "Desfazer"
  var aviso = document.createElement('div');
  aviso.className = 'aviso-deslizar';
  aviso.setAttribute('role', 'status');
  aviso.hidden = true;
  var texto = document.createElement('span');
  var btnDesfazer = document.createElement('button');
  btnDesfazer.type = 'button';
  btnDesfazer.textContent = 'Desfazer';
  aviso.append(texto, btnDesfazer);
  document.body.appendChild(aviso);
  var ultimo = null; // última decisão que ainda pode ser desfeita
  var relogio;
  function avisar(msg, comDesfazer) {
    texto.textContent = msg;
    btnDesfazer.hidden = !comDesfazer;
    aviso.hidden = false;
    clearTimeout(relogio);
    relogio = setTimeout(function () { aviso.hidden = true; }, 9000);
  }

  // Um pedido de cada vez, na ordem em que os cartões saíram.
  var fila = Promise.resolve();
  function pedir(url, dados) {
    var p = fila.then(function () {
      return fetch(url, { method: 'POST', headers: { 'x-csrf-token': csrf }, body: new URLSearchParams(dados || {}) });
    }).then(function (r) {
      if (r.redirected || !/json/.test(r.headers.get('content-type') || '')) throw new Error('Sua sessão expirou. Recarregue a página.');
      return r.json().then(function (j) { if (!r.ok) throw new Error(j.erro); return j; });
    }, function () { throw new Error('Sem conexão. O edital voltou para a lista.'); });
    fila = p.catch(function () {});
    return p;
  }

  // ---- animação
  function mover(c, x, y, giro) {
    c.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) rotate(' + giro + 'deg)';
    var f = Math.min(1, Math.abs(x) / limite(c));
    c.style.setProperty('--nao', x < 0 ? f : 0);
    c.style.setProperty('--sim', x > 0 ? f : 0);
  }
  function limite(c) { return Math.min(130, c.offsetWidth * 0.3); }
  function voltar(c) {
    c.style.transition = calmo ? 'none' : 'transform .45s cubic-bezier(.175,.885,.32,1.275), --nao .2s, --sim .2s';
    mover(c, 0, 0, 0);
    setTimeout(function () { if (!c.classList.contains('arrastando')) c.style.transition = c.style.transform = ''; }, 460);
  }
  function fechar(caixa) { // o espaço do cartão some e os de baixo sobem
    caixa.classList.add('saiu');
    caixa.style.height = caixa.offsetHeight + 'px';
    caixa.offsetHeight; // aplica a altura antes de animar
    caixa.classList.add('fechando');
    caixa.style.height = '0px';
    setTimeout(function () { if (caixa.classList.contains('saiu')) caixa.hidden = true; }, calmo ? 0 : 280);
  }
  function abrir(caixa) {
    var c = caixa.firstElementChild;
    caixa.hidden = false;
    caixa.classList.remove('saiu', 'fechando');
    caixa.style.height = '';
    c.style.opacity = '';
    c.style.pointerEvents = '';
    c.offsetHeight;
    voltar(c);
  }
  function voar(caixa, sentido, y, giroBase) {
    var c = caixa.firstElementChild;
    caixa.classList.add('saiu');
    c.style.pointerEvents = 'none';
    if (calmo) { c.style.opacity = '0'; fechar(caixa); return; }
    c.style.transition = 'transform .38s ease-out, --nao .15s, --sim .15s';
    mover(c, sentido * (window.innerWidth + c.offsetWidth) * 0.75, y, sentido * giroBase * 30);
    setTimeout(function () { if (caixa.classList.contains('saiu')) fechar(caixa); }, 300);
  }

  // ---- decisão
  function decidir(caixa, sentido, y, giroBase) {
    var decisao = sentido < 0 ? 'desconsiderar' : 'avaliar';
    var aberta = caixa.dataset.aberta === '1';
    var d = { caixa: caixa, id: caixa.dataset.id, avaliar: decisao === 'avaliar' && aberta ? 1 : 0, sairam: [] };
    ultimo = d;
    voar(caixa, sentido, y, giroBase);
    contar(d.avaliar);
    avisar(decisao === 'avaliar'
      ? (aberta ? 'Enviado para A avaliar.' : 'Enviado para A avaliar. Como já encerrou, ele só aparece lá sem o filtro "Só abertas".')
      : 'Edital desconsiderado.', true);
    d.pedido = pedir('/a-verificar/' + d.id + '/decidir', { decisao: decisao, cnpjs: caixa.dataset.cnpjs }).then(function (r) {
      if (r.restantes) { // aprendeu: os parecidos que já perderam a nota saem da lista
        var ficam = new Set(r.restantes);
        lista.querySelectorAll('.desliza:not(.saiu)').forEach(function (x) {
          if (!ficam.has(x.dataset.id)) { d.sairam.push(x); fechar(x); }
        });
        contar(0);
      }
      if (ultimo !== d || decisao === 'avaliar') return;
      var nomes = r.aprendidos.map(function (k) { return k.nome; }).join(' e ');
      if (nomes) {
        avisar(r.lote + ' parecidos desconsiderados: a nota dos próximos editais como estes baixou em ' + nomes + '.'
          + (d.sairam.length ? ' Mais ' + d.sairam.length + (d.sairam.length > 1 ? ' saíram' : ' saiu') + ' da lista.' : ''), true);
      } else {
        var n = Math.max.apply(null, r.cnpjs.map(function (k) { return k.parecidos; }));
        avisar('Edital desconsiderado (' + n + ' de ' + r.lote + ' parecidos para ajustar a nota).', true);
      }
    }).catch(function (e) {
      d.falhou = true;
      abrir(caixa);
      contar(-d.avaliar);
      if (ultimo === d) ultimo = null;
      avisar(e.message || 'Não deu para salvar agora. Tente de novo.', false);
    });
  }

  btnDesfazer.addEventListener('click', function () {
    var d = ultimo;
    if (!d) return;
    ultimo = null;
    btnDesfazer.hidden = true;
    d.pedido.then(function () {
      if (d.falhou) return;
      return pedir('/a-verificar/' + d.id + '/desfazer').then(function (r) {
        [d.caixa].concat(d.sairam).forEach(abrir);
        contar(-d.avaliar);
        avisar(r.reaprender ? 'Desfeito. As notas estão sendo recalculadas.' : 'Desfeito. O edital voltou para a lista.', false);
      });
    }).catch(function (e) { avisar(e.message || 'Não deu para desfazer agora.', false); });
  });

  lista.addEventListener('click', function (e) {
    var b = e.target.closest('[data-decidir]');
    if (!b) return;
    var caixa = b.closest('.desliza');
    if (caixa.classList.contains('saiu')) return;
    var prox = caixa.nextElementSibling;
    while (prox && prox.classList.contains('saiu')) prox = prox.nextElementSibling;
    decidir(caixa, b.dataset.decidir === 'avaliar' ? 1 : -1, 0, 1);
    // Quem usa o teclado segue no próximo cartão.
    var alvo = prox && prox.querySelector('[data-decidir="' + b.dataset.decidir + '"]');
    if (alvo) alvo.focus({ preventScroll: true });
  });

  // ---- gesto
  var g = null;
  var engolirClique = false;
  lista.addEventListener('dragstart', function (e) { e.preventDefault(); }); // link não vira "arrastar endereço"
  lista.addEventListener('pointerdown', function (e) {
    engolirClique = false;
    var c = e.target.closest('.desliza:not(.saiu) > .item');
    if (g || !c || !e.isPrimary || e.button || e.target.closest('button')) return;
    var r = c.getBoundingClientRect();
    // Como no Tinder: segurando pela metade de baixo, o cartão gira ao contrário.
    g = { c: c, id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, base: e.clientY > r.top + r.height / 2 ? -1 : 1, pontos: [[e.timeStamp, e.clientX]] };
  });
  window.addEventListener('pointermove', function (e) {
    if (!g || e.pointerId !== g.id) return;
    g.dx = e.clientX - g.x0;
    g.dy = e.clientY - g.y0;
    if (!g.arrastando) {
      if (Math.abs(g.dy) > 10 && Math.abs(g.dy) > Math.abs(g.dx)) { g = null; return; } // está rolando a página
      if (Math.abs(g.dx) < 8) return;
      g.arrastando = true;
      g.c.classList.add('arrastando');
      g.c.style.transition = 'none';
      try { g.c.setPointerCapture(g.id); } catch (x) { /* o ponteiro já saiu */ }
      if (window.getSelection) getSelection().removeAllRanges();
    }
    g.pontos.push([e.timeStamp, e.clientX]);
    while (g.pontos.length > 2 && e.timeStamp - g.pontos[0][0] > 100) g.pontos.shift();
    mover(g.c, g.dx, g.dy, calmo ? 0 : g.base * GIRO * g.dx / g.c.offsetWidth);
  });
  function soltar(e) {
    if (!g || e.pointerId !== g.id) return;
    var x = g;
    g = null;
    if (!x.arrastando) return;
    x.c.classList.remove('arrastando');
    engolirClique = true;
    setTimeout(function () { engolirClique = false; }, 50);
    var a = x.pontos[0];
    var v = (e.clientX - a[1]) / Math.max(1, e.timeStamp - a[0]);
    var rapido = Math.abs(v) > VELOCIDADE && Math.abs(x.dx) > 30 && v * x.dx > 0;
    if (e.type === 'pointerup' && (Math.abs(x.dx) >= limite(x.c) || rapido)) decidir(x.c.parentNode, x.dx < 0 ? -1 : 1, x.dy * 1.5, x.base);
    else voltar(x.c);
  }
  window.addEventListener('pointerup', soltar);
  window.addEventListener('pointercancel', soltar);
  // Soltar em cima do título não abre o edital.
  lista.addEventListener('click', function (e) { if (engolirClique) { e.preventDefault(); e.stopPropagation(); engolirClique = false; } }, true);
})();
