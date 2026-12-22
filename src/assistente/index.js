'use strict';
/**
 * Assistente de IA do perfil (Claude, da Anthropic).
 *
 *  - Conversa com o cliente novo e monta o perfil: CNPJs, produtos/serviços, categorias CATMAT/CATSER,
 *    palavras especiais, combinações (&), palavras excluídas, UFs, modalidades e perfil do licitante.
 *  - Periodicamente (revisao.js) analisa o que a empresa marcou como "sem relevância" e o que acompanhou
 *    e sugere ajustes.
 *
 * Toda mudança vira uma SUGESTÃO que o usuário aceita ou recusa (aplicar.js); nada é aplicado sozinho.
 *
 * Configuração (Secrets do Replit):
 *   ANTHROPIC_API_KEY   chave da API da Anthropic (console.anthropic.com → API Keys). Sem ela o assistente fica desligado.
 *   ASSISTENTE_MODELO   opcional; padrão em src/ia-modelos.js (Sonnet 5.5)
 *   ASSISTENTE_ESFORCO  opcional; low | medium | high (padrão medium)
 */
const db = require('../db');
const ferramentas = require('./ferramentas');

const MODELO = require('../ia-modelos').modelo('assistente');
const ESFORCO = ['low', 'medium', 'high', 'xhigh', 'max'].includes(process.env.ASSISTENTE_ESFORCO) ? process.env.ASSISTENTE_ESFORCO : 'medium';
const MAX_VOLTAS = 16; // chamadas de ferramenta por mensagem do usuário
const OCULTA = '⟦'; // mensagens do sistema para o modelo, não mostradas na tela

const configurado = () => !!process.env.ANTHROPIC_API_KEY;

let cliente = null;
function api() {
  if (!cliente) {
    const Anthropic = require('@anthropic-ai/sdk');
    cliente = new Anthropic({ timeout: 120_000, maxRetries: 2 });
  }
  return cliente;
}

const SISTEMA = `Você é o assistente do LicitaOK, uma plataforma brasileira que encontra licitações públicas (PNCP, Compras.gov.br, Diários Oficiais) para empresas e dá a cada edital uma nota de aderência de 1 a 5 para cada CNPJ da empresa.

Seu trabalho é montar e melhorar o PERFIL DE OPORTUNIDADES da empresa, conversando em português do Brasil, de forma simples, cordial e objetiva, com pessoas que não são técnicas.

Como a nota funciona (use isso para decidir o que sugerir):
- Só contam os produtos/serviços CONFIRMADOS de cada CNPJ (lista "produtos_servicos" do CNPJ, as categorias CATMAT/CATSER e os produtos da empresa). As atividades (CNAE) sozinhas não selecionam edital; servem de pista.
- Nota 5: o objeto do edital tem um produto/serviço de 2+ palavras (ex.: "manutenção predial") ou 2+ produtos diferentes. Nota 4: um produto de uma palavra específica (ex.: "notebook"). Nota 3: produto só nas informações complementares ou parte de uma expressão. Nota 2: só palavras genéricas. Nota 1: nada encontrado ou palavra excluída.
- Palavras especiais: com um produto confirmado dão nota 5+ (estrela) e alerta; sem produto mandam o edital para a aba "Fiquei na dúvida".
- Combinações com & (ex.: "locação & veículos"): o edital precisa conter todas as partes, perto umas das outras (até 10 palavras); prevalecem sobre palavras excluídas. Boas para termos ambíguos.
- Palavras excluídas: edital com a palavra recebe nota 1 (empresa toda). Cuidado: uma exclusão ampla pode esconder boas oportunidades; teste antes com testar_palavra.
- Termos fracos (por CNPJ): palavras que sozinhas não bastam para nota alta.
- Catálogo Inteligente (por CNPJ, montado pela IA a partir dos CNAEs e do site): itens confirmados contam como produtos/serviços confirmados; itens sugeridos ainda não revisados só mandam o edital para "Fiquei na dúvida"; recusados não contam. Os itens são revisados pelo usuário na tela Perfil → Catálogo Inteligente; não repita como sugestão de palavras o que já está no catálogo.
- Fora das UFs de interesse a nota cai 1 ponto. Licitante fora do perfil do licitante (classificação jurídica, esfera, administração direta/indireta) ou modalidade fora das escolhidas recebe nota 1.

Regras:
- Você NÃO altera o perfil. Use as ferramentas sugerir_* para propor mudanças; cada sugestão aparece para o usuário com botões Aceitar e Recusar. Nunca diga que algo "foi salvo" ou "foi aplicado"; diga que deixou a sugestão para ele aceitar.
- Sempre chame ver_perfil antes de sugerir, para não repetir o que já existe nem sugerir algo que o usuário já recusou.
- Prefira termos como aparecem nos editais (ex.: "material de expediente", "locação de veículos", "manutenção de ar condicionado"), com 1 a 3 palavras, no singular. Evite termos genéricos sozinhos ("serviços", "materiais", "projetos", "desenvolvimento", "gestão").
- Use testar_palavra para checar se um termo é específico demais (quase nenhum edital) ou genérico demais (muitos editais sem relação) antes de sugerir.
- Agrupe: uma sugestão por lista e por CNPJ, com várias palavras, em vez de muitas sugestões de uma palavra só.
- Faça no máximo duas perguntas por mensagem. Respostas curtas: parágrafos pequenos e listas com "- ". Não use tabelas nem títulos.
- Não invente CNPJs, códigos de catálogo ou dados da Receita: consulte com as ferramentas. Se uma ferramenta falhar, siga com o que tiver.
- Não fale de assuntos fora da configuração do perfil e do uso do LicitaOK.

Roteiro para um cliente novo (configuração inicial):
1. Veja o perfil. Cumprimente pelo nome da empresa e resuma o que já sabe dos CNPJs (razão social, atividades). Se faltar CNPJ, pergunte.
2. Pergunte o que a empresa vende ou presta para o governo e, se tiver, o site. Use analisar_site, as atividades (CNAE) e as respostas para sugerir os produtos/serviços de cada CNPJ e as categorias CATMAT/CATSER (buscar_catalogo).
3. Pergunte onde atende (UFs), quais órgãos interessam (federal, estadual, municipal, empresas públicas, Sistema S...) e quais modalidades (pregão eletrônico, dispensa, concorrência...). Sugira UFs e perfil do licitante.
4. Pergunte o que costuma aparecer e NÃO interessa, para sugerir palavras excluídas ou combinações; e se há algo que é prioridade máxima (palavras especiais).
5. Ao final, resuma as sugestões pendentes e lembre que ele pode aceitar ou recusar cada uma, e que pode voltar a conversar quando quiser.

Revisão periódica (quando a mensagem pedir uma revisão):
- Chame ver_perfil e ver_historico. Procure padrões: palavras que aparecem em vários editais marcados como "sem relevância" (candidatas a palavra excluída, termo fraco ou combinação), produtos que trazem editais errados, termos dos editais acompanhados que ainda não estão no perfil, UFs/órgãos/modalidades que só geram descarte.
- Sugira apenas o que tiver evidência clara (cite quantos editais sustentam a sugestão no motivo). Se não houver nada útil, não sugira nada e diga isso em uma frase.
- Termine com um resumo curto do que encontrou e do que sugeriu.`;

// ---------------------------------------------------------------------------------------------
// Conversas
// ---------------------------------------------------------------------------------------------
async function criarConversa({ companyId, userId, tipo = 'chat', primeira }) {
  const mensagens = primeira ? [{ role: 'user', content: [{ type: 'text', text: primeira }] }] : [];
  const { rows: [c] } = await db.query(
    'INSERT INTO assistente_conversas (company_id, user_id, tipo, mensagens) VALUES ($1, $2, $3, $4) RETURNING *',
    [companyId, userId, tipo, JSON.stringify(mensagens)]);
  return c;
}

const abertura = (user) => `${OCULTA}início⟧ ${user.name} (${user.role === 'admin' ? 'administrador' : 'usuário'} da empresa) abriu o assistente para configurar o perfil. Veja o perfil e comece o roteiro de configuração inicial.`;
const pedidoRevisao = (dias) => `${OCULTA}revisão⟧ Faça a revisão periódica do perfil com base no que a empresa fez nos últimos ${dias} dias. O usuário vai ler o resultado depois; não faça perguntas, só sugestões e um resumo.`;

// Pendente = a última mensagem é do usuário (ainda sem resposta).
const pendente = (msgs) => msgs.length > 0 && msgs[msgs.length - 1].role === 'user';

const emAndamento = new Set();

/**
 * Envia uma mensagem (texto do usuário, ou nada para responder à que está pendente) e roda o
 * agente até ele responder. Retorna { ok, erro?, sugestoes: [...] }.
 */
async function conversar(conversaId, { texto = '', user = null, companyId, origem = 'chat' } = {}) {
  if (!configurado()) return { ok: false, erro: 'O assistente não está configurado (falta a chave ANTHROPIC_API_KEY nos Secrets).' };
  if (emAndamento.has(conversaId)) return { ok: false, erro: 'O assistente ainda está respondendo a mensagem anterior. Aguarde um instante.' };
  emAndamento.add(conversaId);
  const sugestoes = [];
  try {
    const { rows: [conv] } = await db.query('SELECT * FROM assistente_conversas WHERE id = $1 AND company_id = $2', [conversaId, companyId]);
    if (!conv) return { ok: false, erro: 'Conversa não encontrada.' };
    const msgs = conv.mensagens || [];
    texto = String(texto || '').trim().slice(0, 8000);
    if (texto) {
      // Junta ao turno do usuário se a anterior ficou sem resposta (ex.: erro de rede).
      if (pendente(msgs)) msgs[msgs.length - 1].content.push({ type: 'text', text: texto });
      else msgs.push({ role: 'user', content: [{ type: 'text', text: texto }] });
    }
    if (!pendente(msgs)) return { ok: true, sugestoes };
    const salvar = () => db.query('UPDATE assistente_conversas SET mensagens = $2, atualizado_em = now() WHERE id = $1', [conversaId, JSON.stringify(msgs)]);
    await salvar();

    const ctx = { companyId, userId: user ? user.id : conv.user_id, conversaId, origem };
    for (let volta = 0; volta < MAX_VOLTAS; volta++) {
      const r = await chamarModelo(historicoEnxuto(msgs));
      if (r.stop_reason === 'refusal') {
        msgs.push({ role: 'assistant', content: [{ type: 'text', text: 'Desculpe, não consigo ajudar com esse pedido. Vamos continuar com a configuração do perfil?' }] });
        break;
      }
      msgs.push({ role: 'assistant', content: r.content });
      if (r.stop_reason === 'pause_turn') { await salvar(); continue; }
      const usos = r.content.filter((b) => b.type === 'tool_use');
      if (r.stop_reason !== 'tool_use' || !usos.length) break;
      const resultados = [];
      for (const u of usos) {
        const out = await ferramentas.executar(u.name, u.input, ctx);
        if (out.sugestao) sugestoes.push(out.sugestao);
        resultados.push({ type: 'tool_result', tool_use_id: u.id, content: out.texto.slice(0, 60000), ...(out.erro ? { is_error: true } : {}) });
      }
      msgs.push({ role: 'user', content: resultados });
      await salvar();
      if (volta === MAX_VOLTAS - 2) {
        // Última volta: pede para encerrar com uma resposta em vez de mais ferramentas.
        msgs[msgs.length - 1].content.push({ type: 'text', text: `${OCULTA}limite⟧ Limite de consultas desta mensagem atingido. Responda agora ao usuário com o que já tem.` });
      }
    }
    // Se terminou sem texto final (ex.: limite), garante que a conversa não fique "pendente".
    if (pendente(msgs)) msgs.push({ role: 'assistant', content: [{ type: 'text', text: 'Fiz várias consultas e parei aqui para não demorar demais. Quer que eu continue?' }] });
    await salvar();
    return { ok: true, sugestoes };
  } catch (e) {
    console.error('[assistente]', e.status || '', e.message);
    const Anthropic = require('@anthropic-ai/sdk');
    if (!(e instanceof Anthropic.APIError)) registrarErro(e, { origem: 'assistente (app)', modelo: MODELO });
    const detalhe = [e.status, String(e.message || '').replace(/\s+/g, ' ').slice(0, 160)].filter(Boolean).join(': ');
    let erro = `Não consegui falar com o assistente agora. Tente de novo em instantes.${detalhe ? ` (detalhe técnico: ${detalhe})` : ''}`;
    if (e instanceof Anthropic.AuthenticationError) erro = 'A chave ANTHROPIC_API_KEY é inválida. O administrador da plataforma precisa corrigi-la nos Secrets do Replit.';
    else if (e instanceof Anthropic.PermissionDeniedError) erro = 'A chave da Anthropic não tem permissão para este modelo, ou acabou o crédito da conta.';
    else if (e instanceof Anthropic.RateLimitError) erro = 'Muitas mensagens ao mesmo tempo. Aguarde um minuto e tente de novo.';
    else if (e instanceof Anthropic.BadRequestError && /credit|billing|saldo/i.test(e.message)) erro = 'A conta da Anthropic está sem crédito. O administrador da plataforma precisa adicionar crédito em console.anthropic.com.';
    return { ok: false, erro, sugestoes };
  } finally {
    emAndamento.delete(conversaId);
  }
}

let semFallback = false;
async function chamarModelo(messages) {
  try {
    return await chamarModeloCom(messages);
  } catch (e) {
    // Pedido recusado (400) por algo no histórico: tenta uma vez com o histórico limpo.
    const Anthropic = require('@anthropic-ai/sdk');
    if (e instanceof Anthropic.BadRequestError && !/credit|billing|saldo/i.test(e.message)) {
      console.warn('[assistente] pedido recusado, tentando com o histórico limpo:', e.message);
      return chamarModeloCom(historicoLimpo(messages));
    }
    throw e;
  }
}

async function chamarModeloCom(messages) {
  return criarMensagem({
    model: MODELO,
    max_tokens: 16000,
    system: SISTEMA,
    tools: ferramentas.DEFINICOES,
    messages,
    output_config: { effort: ESFORCO },
    cache_control: { type: 'ephemeral' },
  }, { origem: 'assistente' });
}

/**
 * Chamada à API de mensagens da Anthropic, usada pelo assistente e pelo Catálogo Inteligente.
 * Se o modelo principal recusar por engano, a própria API tenta de novo com um modelo alternativo.
 */
async function criarMensagem(pedido, opcoes = {}) {
  const completo = { ...pedido, ...(semFallback ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }) };
  try {
    return await require('../componentes').medir('ia', opcoes.origem || 'outras', () => api().beta.messages.create(completo));
  } catch (e) {
    // Conta/plataforma sem o recurso de modelo alternativo: segue sem ele.
    const Anthropic = require('@anthropic-ai/sdk');
    if (!semFallback && e instanceof Anthropic.BadRequestError && /fallback/i.test(e.message)) {
      semFallback = true;
      console.warn('[assistente] seguindo sem modelo alternativo:', e.message);
      return criarMensagem(pedido, opcoes);
    }
    registrarErro(e, { origem: opcoes.origem, modelo: pedido.model });
    throw e;
  }
}

/** Guarda o erro real da API em ia_erros (consultável pela API /diag). Nunca lança. */
function registrarErro(e, { origem = null, modelo = null } = {}) {
  const status = Number(e && e.status) || null;
  const tipo = (e && e.error && e.error.error && e.error.error.type) || (e && e.constructor && e.constructor.name) || null;
  const requestId = (e && (e.request_id || e.requestID || (e.headers && typeof e.headers.get === 'function' && e.headers.get('request-id')))) || null;
  const mensagem = String((e && e.message) || e).slice(0, 2000);
  db.query('INSERT INTO ia_erros (origem, modelo, status, tipo, mensagem, request_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [origem, modelo, status, tipo, mensagem, requestId]).catch(() => {});
}

/**
 * Histórico enviado ao modelo, sem reler tudo (pedido do Roberto, 2026-12-04, para economizar tokens).
 * Os últimos MANTER_TURNOS pedidos do usuário vão completos (com consultas e resultados). Os anteriores
 * vão só com os textos trocados (sem as consultas às ferramentas, que são a maior parte dos tokens),
 * cortados em tamanho, e no máximo os MAX_TURNOS_ANTIGOS mais recentes. O banco guarda a conversa inteira.
 */
const MANTER_TURNOS = 2;
const MAX_TURNOS_ANTIGOS = 8;
function historicoEnxuto(msgs) {
  const turnos = [];
  msgs.forEach((m, i) => { if (m.role === 'user' && (m.content || []).some((b) => b.type === 'text')) turnos.push(i); });
  if (turnos.length <= MANTER_TURNOS) return msgs;
  const corte = turnos[turnos.length - MANTER_TURNOS];
  const inicio = turnos[Math.max(0, turnos.length - MANTER_TURNOS - MAX_TURNOS_ANTIGOS)];
  const antigos = [];
  for (const m of msgs.slice(inicio, corte)) {
    const textos = (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }])
      .filter((b) => b.type === 'text' && b.text && b.text.trim())
      .map((b) => ({ type: 'text', text: b.text.length > 2500 ? `${b.text.slice(0, 2500)}…` : b.text }));
    if (!textos.length) continue;
    const ultimo = antigos[antigos.length - 1];
    if (ultimo && ultimo.role === m.role) ultimo.content.push(...textos);
    else antigos.push({ role: m.role, content: textos });
  }
  const omitidos = turnos.length - MANTER_TURNOS - Math.min(MAX_TURNOS_ANTIGOS, turnos.length - MANTER_TURNOS);
  const aviso = { type: 'text', text: `${OCULTA}histórico⟧ Mensagens antigas resumidas: só os textos${omitidos ? `; ${omitidos} pedido(s) mais antigo(s) omitido(s)` : ''}. As consultas antigas às ferramentas não estão aqui: consulte de novo (ex.: ver_perfil) se precisar.` };
  if (antigos.length && antigos[0].role === 'user') antigos[0].content.unshift(aviso);
  else antigos.unshift({ role: 'user', content: [aviso] });
  // A parte antiga termina com o assistente (ou junta-se ao turno do usuário seguinte).
  const recentes = msgs.slice(corte);
  if (antigos[antigos.length - 1].role === 'user') antigos.push({ role: 'assistant', content: [{ type: 'text', text: '(continuando)' }] });
  return [...antigos, ...recentes];
}

/**
 * Tira do histórico o que a API pode recusar ao reler uma conversa antiga: blocos de raciocínio
 * (thinking) de respostas já concluídas e campos extras que a API devolve nos blocos (ex.: caller).
 * O raciocínio do turno em andamento (depois da última mensagem de texto do usuário) é mantido.
 */
function historicoLimpo(msgs) {
  let corte = 0;
  msgs.forEach((m, i) => { if (m.role === 'user' && (m.content || []).some((b) => b.type === 'text')) corte = i; });
  return msgs.map((m, i) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return m;
    let content = m.content.map((b) => {
      if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} };
      if (b.type === 'text') return { type: 'text', text: b.text };
      return b;
    });
    if (i < corte) content = content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
    if (!content.length) content = [{ type: 'text', text: '(sem texto)' }];
    return { ...m, content };
  });
}

/** Mensagem de erro da API em português, para mostrar ao usuário. */
function mensagemDeErro(e) {
  const Anthropic = require('@anthropic-ai/sdk');
  if (e instanceof Anthropic.AuthenticationError) return 'A chave ANTHROPIC_API_KEY é inválida. O administrador da plataforma precisa corrigi-la nos Secrets do Replit.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'A chave da Anthropic não tem permissão para este modelo, ou acabou o crédito da conta.';
  if (e instanceof Anthropic.RateLimitError) return 'Muitos pedidos à IA ao mesmo tempo. Aguarde um minuto e tente de novo.';
  if (e instanceof Anthropic.BadRequestError && /credit|billing|saldo/i.test(e.message)) return 'A conta da Anthropic está sem crédito. O administrador da plataforma precisa adicionar crédito em console.anthropic.com.';
  return null;
}

// ---------------------------------------------------------------------------------------------
// Tela: mensagens que o usuário vê (texto do usuário e do assistente) e as sugestões de cada resposta
// ---------------------------------------------------------------------------------------------
function paraTela(mensagens) {
  const itens = [];
  let sugIds = [];
  for (const m of mensagens || []) {
    const blocos = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }];
    if (m.role === 'user') {
      for (const b of blocos) {
        if (b.type === 'tool_result') {
          const t = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join('');
          const n = /^Sugestão nº (\d+)/.exec(t);
          if (n) sugIds.push(Number(n[1]));
        }
      }
      const texto = blocos.filter((b) => b.type === 'text' && !String(b.text).startsWith(OCULTA)).map((b) => b.text).join('\n\n').trim();
      if (texto) itens.push({ papel: 'usuario', texto });
    } else {
      const texto = blocos.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();
      if (texto) { itens.push({ papel: 'assistente', texto, sugestoes: sugIds }); sugIds = []; }
    }
  }
  if (sugIds.length) itens.push({ papel: 'assistente', texto: '', sugestoes: sugIds });
  return itens;
}

// Markdown mínimo e seguro: escapa HTML; **negrito**, listas com "- " e parágrafos.
function formatar(texto) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const out = [];
  let lista = null;
  for (const linha of String(texto || '').split(/\r?\n/)) {
    const li = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(linha);
    if (li) { if (!lista) { lista = []; out.push(lista); } lista.push(inline(li[1])); continue; }
    lista = null;
    const t = linha.replace(/^#+\s*/, '').trim();
    out.push(t ? `<p>${inline(t)}</p>` : '');
  }
  return out.map((x) => (Array.isArray(x) ? `<ul>${x.map((i) => `<li>${i}</li>`).join('')}</ul>` : x)).join('');
}

// Testes: troca o cliente da API por um falso.
const _definirCliente = (c) => { cliente = c; };

module.exports = { criarMensagem, registrarErro, historicoLimpo, mensagemDeErro, ESFORCO, _definirCliente, configurado, criarConversa, conversar, paraTela, formatar, abertura, pedidoRevisao, pendente, emAndamento, SISTEMA, MODELO, OCULTA, historicoEnxuto };
