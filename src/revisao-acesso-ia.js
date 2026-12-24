'use strict';
/**
 * Revisão do modelo de acesso de uma fonte pela IA.
 *
 * Pedido do Roberto (03/12/2026): quando uma fonte acumula 4 coletas seguidas com erro (ex.: Diário Oficial do Ceará
 * devolvendo HTTP 403 "The requested URL was rejected" do firewall do site), a IA revisa sozinha como o robô acessa
 * essa fonte. O aviso de fonte com problema mostra "Modelo de Acesso será revisado automaticamente pela AI" e a fonte
 * mostra "Modelo de Acesso revisado por AI pela Nª vez".
 *
 * O que a IA pode mudar (sempre na configuração da fonte, nunca no código):
 *  - "cabecalhos": cabeçalhos HTTP enviados em todos os pedidos da coleta (ex.: User-Agent de navegador, Referer,
 *    Accept-Language), aplicados pelo src/sources/http.js;
 *  - "site" e outras chaves que o adaptador da fonte já lê (o código do adaptador vai junto no pedido);
 *  - nas fontes "api" e "web", a configuração inteira (endereço, campos...).
 * Ela testa com o conector de verdade antes; só grava se o teste funcionar. A configuração anterior fica guardada.
 * Se não houver correção possível (bloqueio por IP/país, captcha, login), ela registra o diagnóstico em linguagem simples.
 *
 * Proteção contra revisões em loop: no máximo uma revisão automática por série de falhas (tabela revisoes_acesso_ia,
 * UNIQUE (fonte_id, serie_desde)). Uma nova série só começa depois de uma coleta que deu certo.
 *
 * Andamento: solicitado -> revisando -> corrigida | sem_correcao | falha (erro ao falar com a IA).
 */
const db = { query: (...a) => require('./db').query(...a) };

const FALHAS_PARA_REVISAR = Number(process.env.REVISAO_IA_FALHAS) > 0 ? Number(process.env.REVISAO_IA_FALHAS) : 4;
const MAX_VOLTAS = 30;
const MAX_PASSOS = 60;
const TEMPO_TESTE_MS = 5 * 60 * 1000;
const ESFORCO = ['low', 'medium', 'high', 'xhigh', 'max'].includes(process.env.MAPEAMENTO_ESFORCO) ? process.env.MAPEAMENTO_ESFORCO : 'high';
const STATUS = {
  solicitado: 'revisão pela AI na fila', revisando: 'AI revisando o modelo de acesso',
  corrigida: 'corrigido pela AI', sem_correcao: 'AI não achou correção', falha: 'falha na revisão pela AI',
};
const LINHA_AVISO = 'Modelo de Acesso será revisado automaticamente pela AI';

const ordinal = (n) => `${n}ª`;
const configurado = () => require('./assistente').configurado();

/**
 * Série de coletas seguidas com erro, a partir da mais nova (ignora as interrompidas e as em andamento).
 * `runs` vêm da mais nova para a mais antiga. Devolve { n, desde, mensagem }.
 */
function serieDeFalhas(runs) {
  const concluidas = (runs || []).filter((r) => r.status === 'ok' || r.status === 'erro');
  let n = 0;
  while (n < concluidas.length && concluidas[n].status === 'erro') n++;
  return { n, desde: n ? concluidas[n - 1].started_at : null, mensagem: n ? concluidas[0].mensagem : null };
}

// ---------------------------------------------------------------------------------------------
// Disparo automático
// ---------------------------------------------------------------------------------------------
/** Depois de cada coleta: com 4 falhas seguidas, pede a revisão desta série (uma vez só). */
async function aposColeta(fonte) {
  if (!fonte || !fonte.ativo || !configurado()) return false;
  const { rows } = await db.query(
    "SELECT status, started_at, mensagem FROM sync_runs WHERE fonte = $1 AND status IN ('ok', 'erro') ORDER BY id DESC LIMIT $2",
    [fonte.slug, FALHAS_PARA_REVISAR + 1]);
  const s = serieDeFalhas(rows);
  if (s.n < FALHAS_PARA_REVISAR) return false;
  // A série pode ser mais longa que as linhas lidas: o início dela é a coleta com erro logo depois do último sucesso.
  const { rows: [ini] } = await db.query(
    `SELECT min(started_at) AS desde FROM sync_runs WHERE fonte = $1 AND status = 'erro'
        AND started_at > coalesce((SELECT max(started_at) FROM sync_runs WHERE fonte = $1 AND status = 'ok'), '-infinity')`, [fonte.slug]);
  const desde = (ini && ini.desde) || s.desde;
  const { rows: novo } = await db.query(
    `INSERT INTO revisoes_acesso_ia (fonte_id, serie_desde, falhas, motivo) VALUES ($1, $2, $3, $4)
     ON CONFLICT (fonte_id, serie_desde) DO NOTHING RETURNING id`, [fonte.id, desde, s.n, String(s.mensagem || '').slice(0, 1000)]);
  if (!novo.length) return false;
  console.log(`[revisao-acesso-ia] ${fonte.nome}: ${s.n} falhas seguidas; revisão do modelo de acesso pedida`);
  require('./saude-fontes').limpar();
  processar();
  return true;
}

/** Pedido manual (botão "Revisar acesso com IA"). Devolve { ok, erro?, jaEmAndamento? }. */
async function solicitar(fonteId, userId) {
  if (!configurado()) return { ok: false, erro: 'A IA não está configurada (falta a chave ANTHROPIC_API_KEY nos Secrets).' };
  const { rows: [f] } = await db.query('SELECT id, slug, tipo FROM fontes WHERE id = $1', [fonteId]);
  if (!f) return { ok: false, erro: 'Fonte não encontrada.' };
  if (f.tipo === 'plataforma') return { ok: false, erro: 'Fontes do tipo "plataforma" não acessam site nenhum: não há o que revisar.' };
  const { rows: [aberta] } = await db.query("SELECT id FROM revisoes_acesso_ia WHERE fonte_id = $1 AND status IN ('solicitado', 'revisando')", [f.id]);
  if (aberta) return { ok: true, jaEmAndamento: true };
  const { rows: [ult] } = await db.query("SELECT mensagem FROM sync_runs WHERE fonte = $1 AND status IN ('ok', 'erro') ORDER BY id DESC LIMIT 1", [f.slug]);
  await db.query('INSERT INTO revisoes_acesso_ia (fonte_id, serie_desde, motivo, solicitado_por) VALUES ($1, NULL, $2, $3)',
    [f.id, String((ult && ult.mensagem) || 'pedido manual').slice(0, 1000), userId || null]);
  require('./saude-fontes').limpar();
  processar();
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Agente
// ---------------------------------------------------------------------------------------------
const SISTEMA = `Você é um engenheiro de integração do LicitaOK, plataforma brasileira que coleta licitações públicas e avisos dos
Diários Oficiais. Uma fonte que já funcionava passou a falhar em várias coletas seguidas. Sua tarefa: revisar o MODELO DE ACESSO
dessa fonte (como o robô pede as páginas/arquivos) e, se der, corrigir a configuração para a coleta voltar a funcionar.

Você recebe: os dados da fonte, a configuração atual, as últimas mensagens de erro e o código do adaptador (que mostra quais
chaves da configuração ele lê, por exemplo cfg.site).

Como trabalhar:
1. Entenda o erro. Exemplos: HTTP 403 "The requested URL was rejected" / "Access Denied" = firewall do site bloqueando o robô
   (muitas vezes pelo User-Agent "licitaok-sync"); 404 = endereço mudou; "nonce"/formato = a página mudou; tempo esgotado = lento/fora.
2. Use buscar_url (roda PELO SERVIDOR do LicitaOK, de onde a coleta sai) para reproduzir o problema e experimentar: outros
   cabeçalhos (User-Agent de navegador comum, Accept, Accept-Language, Referer do próprio site), outro endereço do mesmo diário,
   www/sem www, http/https. Use web_search se o site mudou de endereço ou de sistema.
3. Proponha a correção com testar_fonte: "alteracoes" são as chaves a trocar na configuração (o resto fica como está; null apaga
   uma chave). A chave "cabecalhos" ({"User-Agent": "...", ...}) vale para TODOS os pedidos do adaptador durante a coleta.
   Nas fontes dos tipos "api" e "web" você pode mudar qualquer chave (url, campos, itens...). Nos outros tipos, mude só o que o
   adaptador lê (veja o código) e "cabecalhos"; nunca troque "uf" nem "diario".
   A chave "proxy_br": true faz TODOS os pedidos da fonte saírem por um endereço no Brasil (VPN/proxy do LicitaOK). Use quando
   o bloqueio for por país/IP de fora do Brasil, e só se o pedido disser que a saída pelo Brasil está ligada.
4. Se um teste funcionar (sem erro e com edições lidas ou editais), chame aplicar com as mesmas alterações.
5. Se não houver correção possível pela configuração (bloqueio por IP ou país, captcha, exige login, o adaptador precisa ser
   reescrito, site fora do ar), chame nao_foi_possivel com o diagnóstico e o que o administrador pode fazer, em 2 ou 3 frases.

Regras: não invente endereços nem resultados; não use contas, senhas ou chaves privadas; não tente resolver captcha nem burlar
login. Trocar o User-Agent para o de um navegador comum é aceitável. Seja objetivo e econômico nas chamadas. Escreva o resumo em
português simples, para um administrador que não é técnico.`;

// buscar_url é a mesma ferramenta do mapeamento de plataformas (src/mapeamento-ia.js), carregada sob demanda.
const DEFINICOES = [
  {
    name: 'testar_fonte',
    description: 'Roda a coleta de verdade desta fonte com a configuração atual mais as alterações propostas (sem gravar nada) e mostra o resultado: erro, linhas do registro e os primeiros itens.',
    input_schema: {
      type: 'object',
      properties: { alteracoes: { type: 'object', description: 'Chaves da configuração a trocar (null apaga). Ex.: {"cabecalhos": {"User-Agent": "Mozilla/5.0 ..."}}' } },
      required: ['alteracoes'],
    },
  },
  {
    name: 'aplicar',
    description: 'Grava as alterações na configuração da fonte. O teste é refeito antes; se não funcionar, nada é gravado e você recebe o motivo.',
    input_schema: {
      type: 'object',
      properties: {
        alteracoes: { type: 'object' },
        resumo: { type: 'string', description: 'Em 1 a 3 frases simples: o que estava errado e o que mudou.' },
      },
      required: ['alteracoes', 'resumo'],
    },
  },
  {
    name: 'nao_foi_possivel',
    description: 'Encerra sem mudar a fonte, com o diagnóstico e o que o administrador pode fazer.',
    input_schema: { type: 'object', properties: { motivo: { type: 'string' } }, required: ['motivo'] },
  },
];
const definicoes = () => [require('./mapeamento-ia').DEFINICOES.find((d) => d.name === 'buscar_url'), ...DEFINICOES];
const BUSCA_WEB = { type: 'web_search_20260209', name: 'web_search', max_uses: 8 };
let semBuscaWeb = false;

const PROTEGIDAS = ['uf', 'diario', 'gerada_por_ia', 'mapeamento_id', 'plataforma'];
/** Junta as alterações na configuração. Nos tipos com adaptador próprio, "uf"/"diario" nunca mudam. */
function juntar(config, alteracoes, tipo) {
  const cfg = { ...(config || {}) };
  for (const [k, v] of Object.entries(alteracoes || {})) {
    if (!/^[a-z_][a-z0-9_]{0,40}$/i.test(k)) continue;
    if (!['api', 'web'].includes(tipo) && PROTEGIDAS.includes(k)) continue;
    if (['gerada_por_ia', 'mapeamento_id'].includes(k)) continue;
    if (v === null) delete cfg[k]; else cfg[k] = v;
  }
  if (cfg.proxy_br !== undefined) { if (cfg.proxy_br) cfg.proxy_br = true; else delete cfg.proxy_br; }
  if (cfg.cabecalhos !== undefined) {
    cfg.cabecalhos = require('./sources/http').cabecalhosValidos(cfg.cabecalhos);
    if (!Object.keys(cfg.cabecalhos).length) delete cfg.cabecalhos;
  }
  return cfg;
}

/** Situação da saída pelo Brasil, para a IA saber se "proxy_br" adianta. */
function saidaBrTexto() {
  const s = require('./sources/proxy-br').situacao();
  if (!s.configurada) return 'Saída pelo Brasil: NÃO configurada (o servidor sai pelos EUA; "proxy_br" não adianta). Se o bloqueio for por país, diga ao administrador para configurar WIREGUARD_BR_CONF ou PROXY_BR_URL nos Secrets.';
  if (!s.pronta) return `Saída pelo Brasil: configurada mas com problema (${s.erro || 'sem detalhe'}).`;
  return `Saída pelo Brasil: ligada. buscar_url já tenta pelo Brasil sozinho quando o site responde 403/451 ou derruba a conexão${s.aprendidos.length ? `; sites que só abriram por ela: ${s.aprendidos.map((a) => a.host).join(', ')}` : ''}.`;
}

/** Código do adaptador da fonte (para a IA ver quais chaves da configuração ele lê). */
function codigoAdaptador(fonte) {
  const fs = require('fs');
  const cfg = fonte.config || {};
  let alvo = null;
  try {
    if (fonte.tipo === 'doe') {
      const mod = require('./sources/doe').ESTADOS[cfg.diario || cfg.uf];
      const ent = Object.values(require.cache).find((m) => m.exports === mod);
      alvo = ent && ent.filename;
    } else if (require('./sources').CONECTORES[fonte.tipo]) {
      alvo = require.resolve(`./sources/${fonte.tipo}`);
    }
  } catch { /* sem código */ }
  if (!alvo) return '(código do adaptador não localizado)';
  try { return `// ${alvo.replace(/^.*\/src\//, 'src/')}\n${fs.readFileSync(alvo, 'utf8').slice(0, 15000)}`; } catch { return '(código do adaptador não localizado)'; }
}

/** Roda a coleta com a configuração dada, sem gravar. Devolve { itens, logs, erro?, total }. */
async function testar(fonte, config) {
  const { CONECTORES } = require('./sources');
  const conector = CONECTORES[fonte.tipo];
  if (!conector) return { itens: [], logs: [], erro: `tipo sem coleta: ${fonte.tipo}`, total: 0 };
  if (fonte.tipo === 'api') {
    const e = require('./sources/api').validar(config);
    if (e) return { itens: [], logs: [], erro: e, total: 0 };
  }
  const f = { ...fonte, config };
  const logs = [];
  const itens = [];
  let timer;
  const prazo = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`teste passou de ${TEMPO_TESTE_MS / 60000} min`)), TEMPO_TESTE_MS); });
  try {
    await Promise.race([prazo, require('./sources/http').comFonte(f, async () => {
      for await (const lote of conector.fetchAll({ fonte: f, daysBack: 2, maxPages: 1, testar: true, log: (m) => logs.push(String(m)) })) {
        itens.push(...lote);
        if (itens.length >= 30) break;
      }
    })]);
  } catch (e) {
    return { itens, logs, erro: e.message, total: itens.length };
  } finally { clearTimeout(timer); }
  return { itens, logs, total: itens.length };
}

/** O teste funcionou: sem erro e com itens, ou ao menos sem nenhuma falha registrada (ex.: diário de um dia sem avisos). */
function funcionou(t) {
  if (t.erro) return false;
  if (t.total > 0) return true;
  const { FALHA_LOG } = require('./saude-fontes');
  return t.logs.length > 0 && !t.logs.some((l) => FALHA_LOG.test(l));
}

function descreverTeste(t) {
  const amostra = t.itens.slice(0, 3).map((i) => ({ objeto: String(i.objeto || '').slice(0, 200), orgao: i.orgao_nome, uf: i.uf, data: i.data_publicacao, link: i.link }));
  return [t.erro ? `ERRO: ${t.erro}` : `${t.total} item(ns).`, `Registro:\n${t.logs.slice(0, 15).join('\n')}`, `Amostra: ${JSON.stringify(amostra, null, 1)}`].join('\n');
}

async function chamar(messages) {
  const assistente = require('./assistente');
  const tools = semBuscaWeb ? definicoes() : [...definicoes(), BUSCA_WEB];
  try {
    return await assistente.criarMensagem({
      model: assistente.MODELO, max_tokens: 16000, system: SISTEMA, tools, messages,
      output_config: { effort: ESFORCO }, cache_control: { type: 'ephemeral' },
    }, { origem: 'revisao_acesso' });
  } catch (e) {
    const Anthropic = require('@anthropic-ai/sdk');
    if (!semBuscaWeb && e instanceof Anthropic.BadRequestError && /web_search/i.test(e.message)) {
      semBuscaWeb = true;
      return chamar(messages);
    }
    throw e;
  }
}

/**
 * Roda o agente para uma revisão. `registrar(texto)` anota cada passo (aparece na tela).
 * Devolve { ok: true, config, resumo } (corrigida), { ok: false, semCorrecao: true, erro } ou { ok: false, erro }.
 */
async function revisar(fonte, rev, registrar = () => {}) {
  const { rows: runs } = await db.query(
    "SELECT status, started_at, left(mensagem, 600) AS mensagem FROM sync_runs WHERE fonte = $1 AND status IN ('ok', 'erro') ORDER BY id DESC LIMIT 8", [fonte.slug]);
  const pedido = [
    `Fonte: ${fonte.nome} (identificador ${fonte.slug}, tipo "${fonte.tipo}")${fonte.site ? `, site ${fonte.site}` : ''}.`,
    `Hoje: ${new Date().toISOString().slice(0, 10)}.`,
    `Configuração atual: ${JSON.stringify(fonte.config || {})}`,
    saidaBrTexto(),
    `Por que a revisão: ${rev.serie_desde ? `${rev.falhas} coletas seguidas com erro` : 'pedido manual do administrador'}. Erro que disparou: ${rev.motivo || '(sem mensagem)'}`,
    `Últimas coletas (mais nova primeiro): ${JSON.stringify(runs)}`,
    `Código do adaptador:\n${codigoAdaptador(fonte)}`,
  ].join('\n\n');
  const msgs = [{ role: 'user', content: [{ type: 'text', text: pedido }] }];
  for (let volta = 0; volta < MAX_VOLTAS; volta++) {
    const r = await chamar(msgs);
    if (r.stop_reason === 'refusal') return { ok: false, erro: 'A IA recusou o pedido.' };
    msgs.push({ role: 'assistant', content: r.content });
    for (const b of r.content) {
      if (b.type === 'server_tool_use' && b.name === 'web_search') registrar(`Pesquisou na web: ${String((b.input || {}).query || '').slice(0, 120)}`);
    }
    if (r.stop_reason === 'pause_turn') continue;
    const usos = r.content.filter((b) => b.type === 'tool_use');
    if (!usos.length) {
      if (r.stop_reason === 'max_tokens') return { ok: false, erro: 'A resposta da IA ficou grande demais.' };
      const txt = r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (txt) registrar(txt.slice(0, 200));
      msgs.push({ role: 'user', content: [{ type: 'text', text: 'Decida agora: chame aplicar com a correção que funcionou ou nao_foi_possivel com o diagnóstico.' }] });
      continue;
    }
    const resultados = [];
    let fim = null;
    for (const u of usos) {
      const input = u.input || {};
      let texto;
      let erro = false;
      try {
        if (u.name === 'buscar_url') {
          registrar(`Consultou ${String(input.url || '').slice(0, 160)}`);
          texto = await require('./mapeamento-ia').buscarUrl(input);
        } else if (u.name === 'testar_fonte') {
          const t = await testar(fonte, juntar(fonte.config, input.alteracoes, fonte.tipo));
          registrar(`Testou ${JSON.stringify(input.alteracoes || {}).slice(0, 140)}: ${t.erro ? `erro: ${t.erro.slice(0, 100)}` : `${t.total} item(ns)`}`);
          texto = descreverTeste(t);
        } else if (u.name === 'aplicar') {
          const cfg = juntar(fonte.config, input.alteracoes, fonte.tipo);
          const t = await testar(fonte, cfg);
          if (!funcionou(t)) {
            texto = `NADA foi gravado: o teste não funcionou.\n${descreverTeste(t)}`;
            erro = true;
          } else {
            await db.query('UPDATE fontes SET config = $2 WHERE id = $1', [fonte.id, cfg]);
            registrar(`Gravou a nova configuração; o teste trouxe ${t.total} item(ns)`);
            fim = { ok: true, config: cfg, resumo: String(input.resumo || '').slice(0, 1000) };
            texto = 'Configuração gravada.';
          }
        } else if (u.name === 'nao_foi_possivel') {
          fim = { ok: false, semCorrecao: true, erro: String(input.motivo || 'A IA não achou uma correção pela configuração.').slice(0, 1000) };
          texto = 'Registrado.';
        } else {
          texto = `Ferramenta desconhecida: ${u.name}`;
          erro = true;
        }
      } catch (e) {
        texto = `Erro: ${e.message}`;
        erro = true;
      }
      resultados.push({ type: 'tool_result', tool_use_id: u.id, content: String(texto).slice(0, 40000), ...(erro ? { is_error: true } : {}) });
    }
    if (fim) return fim;
    msgs.push({ role: 'user', content: resultados });
    if (volta === MAX_VOLTAS - 3) msgs[msgs.length - 1].content.push({ type: 'text', text: 'Limite de tentativas quase atingido: decida agora (aplicar ou nao_foi_possivel).' });
  }
  return { ok: false, semCorrecao: true, erro: 'A IA fez muitas tentativas sem achar uma configuração que funcionasse.' };
}

// ---------------------------------------------------------------------------------------------
// Fila (uma revisão por vez, em segundo plano)
// ---------------------------------------------------------------------------------------------
let rodando = false;
function processar() {
  if (rodando || !configurado()) return false;
  rodando = true;
  (async () => {
    try {
      for (;;) {
        const { rows: [rev] } = await db.query(
          `UPDATE revisoes_acesso_ia SET status = 'revisando', iniciado_em = now(), passos = '[]'
            WHERE id = (SELECT id FROM revisoes_acesso_ia WHERE status = 'solicitado' ORDER BY solicitado_em LIMIT 1) RETURNING *`);
        if (!rev) break;
        const { rows: [fonte] } = await db.query('SELECT * FROM fontes WHERE id = $1', [rev.fonte_id]);
        const passos = [];
        const registrar = (t) => {
          if (passos.length >= MAX_PASSOS) return;
          passos.push({ em: new Date().toISOString(), texto: String(t).slice(0, 240) });
          db.query('UPDATE revisoes_acesso_ia SET passos = $2 WHERE id = $1', [rev.id, JSON.stringify(passos)]).catch(() => {});
        };
        let r;
        try {
          r = fonte ? await revisar(fonte, rev, registrar) : { ok: false, erro: 'A fonte foi excluída.' };
        } catch (e) {
          console.error('[revisao-acesso-ia]', fonte && fonte.slug, e.status || '', e.message);
          r = { ok: false, erro: require('./assistente').mensagemDeErro(e) || `Erro ao falar com a IA: ${e.message}` };
        }
        const status = r.ok ? 'corrigida' : r.semCorrecao ? 'sem_correcao' : 'falha';
        await db.query(
          `UPDATE revisoes_acesso_ia SET status = $2, concluido_em = now(), config_anterior = $3, config_nova = $4, resumo = $5, erro = $6, passos = $7 WHERE id = $1`,
          [rev.id, status, fonte ? fonte.config : null, r.ok ? r.config : null, r.ok ? r.resumo : null, r.ok ? null : r.erro, JSON.stringify(passos)]);
        console.log(`[revisao-acesso-ia] ${fonte ? fonte.nome : rev.fonte_id}: ${status}${r.ok ? '' : ` (${r.erro})`}`);
        require('./saude-fontes').limpar();
        // Corrigida: coleta a fonte já, para o aviso sumir sem esperar a próxima sincronização.
        if (r.ok && fonte) require('./sync').runSync({ sources: [fonte.slug], semPos: true }).catch((e) => console.warn('[revisao-acesso-ia] coleta:', e.message));
      }
    } catch (e) {
      console.error('[revisao-acesso-ia] fila:', e.message);
    } finally {
      rodando = false;
    }
  })();
  return true;
}

/** Ao subir o servidor: revisões que estavam "revisando" (servidor reiniciado) voltam para a fila. */
async function iniciar() {
  try {
    await db.query("UPDATE revisoes_acesso_ia SET status = 'solicitado' WHERE status = 'revisando'");
    processar();
  } catch (e) { console.error('[revisao-acesso-ia]', e.message); }
}

/**
 * Situação das revisões por fonte: { [fonte_id]: { vezes, ultima, aberta } }. `vezes` conta as revisões concluídas
 * (corrigida ou sem correção); `aberta` é a que está na fila ou rodando.
 */
async function porFonte() {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (fonte_id) fonte_id, id, status, serie_desde, solicitado_em, iniciado_em, concluido_em, resumo, erro, passos, config_anterior, config_nova,
            count(*) FILTER (WHERE status IN ('corrigida', 'sem_correcao')) OVER (PARTITION BY fonte_id) AS vezes
       FROM revisoes_acesso_ia ORDER BY fonte_id, id DESC`);
  const r = {};
  for (const x of rows) r[x.fonte_id] = { vezes: Number(x.vezes), ultima: x, aberta: ['solicitado', 'revisando'].includes(x.status) ? x : null };
  return r;
}

/**
 * Linha do aviso de fonte com problema. `falhas` = coletas seguidas com erro; `rev` = porFonte()[id];
 * `ultimoOk` = início da última coleta que deu certo (a revisão vale para a série de falhas depois dela).
 * Devolve { texto, estado } ou null.
 */
function linhaAviso(falhas, rev, { ligada = configurado(), ultimoOk = null } = {}) {
  if (rev && rev.aberta) {
    return { estado: rev.aberta.status, texto: rev.aberta.status === 'revisando' ? `${LINHA_AVISO} (revisando agora).` : `${LINHA_AVISO}.` };
  }
  const ult = rev && rev.ultima;
  const daSerie = ult && (!ultimoOk || new Date(ult.solicitado_em).getTime() > new Date(ultimoOk).getTime());
  if (daSerie) {
    const n = rev.vezes;
    if (ult.status === 'corrigida') return { estado: 'corrigida', texto: `Modelo de Acesso revisado por AI pela ${ordinal(n)} vez: ${ult.resumo || 'configuração ajustada'} A próxima coleta confirma.` };
    if (ult.status === 'sem_correcao') return { estado: 'sem_correcao', texto: `Modelo de Acesso revisado por AI pela ${ordinal(n)} vez, sem correção possível: ${ult.erro || ''}` };
    if (ult.status === 'falha') return { estado: 'falha', texto: `A revisão do Modelo de Acesso pela AI não terminou: ${ult.erro || ''}` };
  }
  if (falhas >= FALHAS_PARA_REVISAR) {
    if (!ligada) return { estado: 'desligada', texto: 'O Modelo de Acesso não pode ser revisado pela AI: falta a chave ANTHROPIC_API_KEY nos Secrets.' };
    return { estado: 'pendente', texto: `${LINHA_AVISO}.` };
  }
  return null;
}

module.exports = {
  FALHAS_PARA_REVISAR, LINHA_AVISO, STATUS, serieDeFalhas, aposColeta, solicitar, processar, iniciar, porFonte, linhaAviso,
  revisar, testar, funcionou, juntar, codigoAdaptador, ordinal, SISTEMA, DEFINICOES,
};
