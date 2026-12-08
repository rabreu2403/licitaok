// Sala do Time: conversa com todos os agentes; ações aparecem como cartões com Confirmar / Cancelar.
(function () {
  var sala = document.querySelector('.sala');
  if (!sala) return;
  var csrf = sala.dataset.csrf;
  var caixa = sala.querySelector('.sala-msgs');
  var limpar = sala.querySelector('.sala-limpar');
  var form = sala.querySelector('.sala-form');
  var sugestoes = sala.querySelector('.sala-sugestoes');
  var ROTULO = { pendente: 'Aguardando você', feita: 'Feito', cancelada: 'Cancelado', erro: 'Não deu certo', expirada: 'Expirado' };

  function post(url, dados) {
    dados._csrf = csrf;
    return fetch(url, { method: 'POST', body: new URLSearchParams(dados), credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); });
  }
  function rolar() { caixa.scrollTop = caixa.scrollHeight; }

  function avatar(codigo) {
    var t = document.getElementById('av-' + codigo) || document.getElementById('av-gerente');
    var d = document.createElement('div');
    d.className = 'sala-av';
    if (t) d.appendChild(t.content.cloneNode(true));
    return { el: d, nome: t ? t.dataset.nome : 'Time' };
  }

  function cartao(a) {
    var c = document.createElement('div');
    c.className = 'sala-acao ' + a.status;
    var r = document.createElement('p'); r.className = 'sala-acao-resumo'; r.textContent = a.resumo; c.appendChild(r);
    var s = document.createElement('p'); s.className = 'sala-acao-status';
    var tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = ROTULO[a.status] || a.status; s.appendChild(tag);
    if (a.resultado) s.appendChild(document.createTextNode(' ' + a.resultado));
    if (a.link) { var l = document.createElement('a'); l.href = a.link; l.textContent = ' Abrir'; s.appendChild(document.createTextNode(' ')); s.appendChild(l); }
    c.appendChild(s);
    if (a.status === 'pendente') {
      var bt = document.createElement('div'); bt.className = 'sala-acao-botoes';
      [['confirmar', 'Confirmar', 'btn'], ['cancelar', 'Cancelar', 'btn sec']].forEach(function (b) {
        var x = document.createElement('button'); x.type = 'button'; x.className = b[2] + ' mini'; x.textContent = b[1];
        x.addEventListener('click', function () {
          bt.querySelectorAll('button').forEach(function (y) { y.disabled = true; });
          tag.textContent = b[0] === 'confirmar' ? 'Fazendo…' : 'Cancelando…';
          post('/time/sala/acao/' + a.id, { decisao: b[0] }).then(function (j) {
            if (j.ok) c.replaceWith(cartao(j.acao));
            else { tag.textContent = j.erro || 'Não deu certo'; bt.querySelectorAll('button').forEach(function (y) { y.disabled = false; }); }
          }).catch(function () { tag.textContent = 'Sem conexão. Tente de novo.'; bt.querySelectorAll('button').forEach(function (y) { y.disabled = false; }); });
        });
        bt.appendChild(x);
      });
      c.appendChild(bt);
    }
    return c;
  }

  function mensagem(m) {
    var linha = document.createElement('div');
    if (m.papel === 'pessoa') {
      linha.className = 'sala-linha pessoa';
      var b = document.createElement('div'); b.className = 'sala-bolha'; b.textContent = m.texto; linha.appendChild(b);
    } else {
      linha.className = 'sala-linha agente';
      var av = avatar(m.agente);
      linha.appendChild(av.el);
      var corpo = document.createElement('div'); corpo.className = 'sala-corpo';
      var nome = document.createElement('div'); nome.className = 'sala-nome'; nome.textContent = av.nome; corpo.appendChild(nome);
      var bolha = document.createElement('div'); bolha.className = 'sala-bolha'; bolha.innerHTML = m.html || ''; corpo.appendChild(bolha); // html já escapado no servidor
      (m.acoes || []).forEach(function (a) { corpo.appendChild(cartao(a)); });
      linha.appendChild(corpo);
    }
    caixa.appendChild(linha);
    rolar();
    return linha;
  }
  function aviso(classe, texto) {
    var d = document.createElement('div'); d.className = 'sala-aviso ' + classe; d.textContent = texto; caixa.appendChild(d); rolar(); return d;
  }

  fetch('/time/sala/mensagens', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      (j.mensagens || []).forEach(mensagem);
      if (!(j.mensagens || []).length) mensagem({ papel: 'agente', agente: 'gerente', html: '<p>Oi! Sou o Gerente do Bid. Pergunte sobre qualquer edital ou peça uma ação, que eu chamo quem cuida do assunto.</p>' });
      else limpar.hidden = false;
    }).catch(function () {});

  limpar.addEventListener('click', function () {
    post('/time/sala/limpar', {}).then(function () { caixa.innerHTML = ''; limpar.hidden = true; aviso('', 'Conversa limpa.'); });
  });

  if (!form) return;
  var campo = form.querySelector('textarea');
  if (campo.value) { campo.focus(); campo.setSelectionRange(campo.value.length, campo.value.length); }
  campo.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  if (sugestoes) sugestoes.querySelectorAll('.chip').forEach(function (c) {
    c.addEventListener('click', function () { campo.value = c.textContent; form.requestSubmit(); });
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var texto = campo.value.trim();
    if (!texto) return;
    var botao = form.querySelector('button');
    botao.disabled = true; campo.value = '';
    mensagem({ papel: 'pessoa', texto: texto });
    var espera = aviso('esperando', 'O time está consultando os editais…');
    post('/time/sala/mensagens', { texto: texto })
      .then(function (j) {
        espera.remove();
        if (j.ok) { j.mensagens.forEach(mensagem); limpar.hidden = false; } else aviso('erro', j.erro || 'Não consegui responder agora.');
      })
      .catch(function () { espera.remove(); aviso('erro', 'Sem conexão. Tente de novo.'); })
      .finally(function () { botao.disabled = false; campo.focus(); });
  });
})();
