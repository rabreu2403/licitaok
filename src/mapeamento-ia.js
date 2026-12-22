'use strict';
/**
 * Mapeamento de plataformas via IA.
 *
 * Na tela Plataforma > Fontes aparecem as plataformas citadas nos avisos dos Diários Oficiais que nenhuma fonte
 * coleta ("não mapeada"). O administrador clica em "Solicitar mapeamento" e a IA (Claude, mesma chave do
 * assistente) descobre a melhor forma de coletar dessa plataforma: API pública, busca ou listagem de processos.
 * Ela consulta os endereços pelo próprio servidor (ferramenta buscar_url), testa a configuração com o conector
 * de verdade (testar_fonte) e, quando um teste traz editais, cria a fonte (concluir). Se não conseguir,
 * o pedido fica como "Falha no Mapeamento via AI", com o motivo.
 *
 * Andamento: solicitado -> mapeando -> mapeada | falha.
 *
 * Proteções:
 *  - a fonte criada fica marcada como "criada pela IA" (config.gerada_por_ia) e pode ser editada, testada,
 *    desativada ou excluída como qualquer outra;
 *  - uma fonte com problema não derruba a coleta das outras: o sync trata o erro de cada fonte separadamente e
 *    o conector 'api' tem limite de tempo e de páginas;
 *  - a IA só acessa endereços públicos (src/sources/url-segura.js) e nunca altera outras fontes.
 *  - Regra do Roberto: aviso de diário não vira licitação; a fonte criada coleta da plataforma original.
 */
const db = require('./db');
const assistente = require('./assistente');
const { CONECTORES } = require('./sources');
const { requisitar } = require('./sources/url-segura');
const { stripHtml, sem } = require('./sources/text');

const MAX_VOLTAS = 40;
const MAX_PASSOS = 60;
const ESFORCO = ['low', 'medium', 'high', 'xhigh', 'max'].includes(process.env.MAPEAMENTO_ESFORCO) ? process.env.MAPEAMENTO_ESFORCO : 'high';
const STATUS = { solicitado: 'solicitado', mapeando: 'mapeando com IA', mapeada: 'mapeada', falha: 'Falha no Mapeamento via AI' };

const slugify = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36);

const SISTEMA = `Você é um engenheiro de integração do LicitaOK, plataforma brasileira que coleta licitações públicas.
Sua tarefa: descobrir como coletar automaticamente os editais (processos de compra) publicados em UMA plataforma de licitações
(ex.: Portal de Compras Públicas, BLL Compras, Licitanet, BNC, BBMNET, ComprasBR) e deixar a fonte configurada.

Como trabalhar:
1. Use web_search para achar o site oficial da plataforma e, se existir, a documentação da API pública ou a página pública de busca
   de processos/editais (muitas têm "processos em andamento", "pesquisa de processos", "agenda").
2. Use buscar_url para abrir as páginas PELO SERVIDOR do LicitaOK (é de lá que a coleta vai rodar; se der 403/bloqueio ali, a fonte
   não vai funcionar). Em páginas de aplicativo (Angular/React), abra os arquivos .js e use "procurar" com termos como "api/",
   "processo", "licitacao", "pesquisa" para achar os endpoints JSON que a própria página usa.
3. Prefira, nesta ordem: (a) API JSON pública sem login (tipo "api"); (b) feed RSS ou página HTML com lista de editais (tipo "web");
   (c) se os editais da plataforma chegam ao PNCP com link para o domínio dela, o tipo "plataforma" com "dominios".
4. Teste com testar_fonte até a configuração trazer editais reais e recentes, com objeto, órgão e, se possível, UF, datas e link.
   Datas: "data_abertura" = início do recebimento de propostas (ou abertura da sessão, se só houver essa) e
   "data_encerramento" = fim do recebimento de propostas / início da disputa. Mapeie as duas sempre que o item tiver.
5. Chame concluir com a configuração que funcionou. Se, depois de tentar de verdade, não houver forma pública de coletar
   (exige login/captcha, bloqueia o servidor, só PDF), chame nao_foi_possivel com o motivo em uma ou duas frases simples.

Tipos de fonte e configuração:
- "api": {"url": "...{data_inicio}...{data_fim}...{pagina}...", "metodo": "GET"|"POST", "corpo": {...} (opcional),
  "cabecalhos": {...} (opcional), "formato_data": "AAAA-MM-DD"|"DD/MM/AAAA"|"AAAAMMDD"|"ISO", "pagina_inicial": 1, "max_paginas": 5,
  "itens": "caminho.ate.a.lista" ("" se a resposta já é a lista),
  "campos": {"id","objeto","numero","processo","orgao_nome","unidade_nome","orgao_cnpj","uf","municipio","modalidade","situacao",
             "valor_estimado","data_publicacao","data_abertura","data_encerramento","link","informacao_complementar"}
             (cada um é um caminho no item, ex.: "orgao.nome" ou "itens.0.x"; "itens.*.descricao" pega de todos os itens;
             pode ser lista de caminhos alternativos; em "informacao_complementar" a lista junta todos, use para
             descrição dos itens/famílias do edital, que ajudam a nota de aderência; "objeto" é obrigatório),
  "link": "https://site/processo/{id}" (opcional; modelo com campos do item entre chaves), "uf"/"esfera" (opcionais, fixos; esfera: "Federal", "Estadual", "Distrital" ou "Municipal")}.
  Marcadores: {data_inicio} {data_fim} {hoje} {pagina}. A coleta pede os últimos dias (data_inicio..data_fim).
- "web": {"url": "...", "palavras": ["pregão", "licitação", ...]} (feed RSS ou página com links para os editais).
- "plataforma": {"dominios": ["exemplo.com.br"]}.

Regras: não invente endereços nem resultados; não use contas, senhas ou chaves de API privadas; não tente contornar bloqueios,
captcha ou login. Seja objetivo e econômico nas chamadas. Escreva o resumo e o motivo em português simples, para um administrador
que não é técnico.`;

const DEFINICOES = [
  {
    name: 'buscar_url',
    description: 'Abre um endereço a partir do servidor do LicitaOK (onde a coleta roda) e devolve status, tipo e conteúdo. HTML vem resumido (título, texto, links, scripts e formulários). Use "procurar" para achar trechos em respostas grandes (ex.: endpoints dentro de um .js).',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Endereço http/https público.' },
        metodo: { type: 'string', enum: ['GET', 'POST'] },
        corpo: { description: 'Corpo do POST (objeto JSON ou texto).' },
        cabecalhos: { type: 'object', description: 'Cabeçalhos extras (ex.: Accept, Content-Type).' },
        procurar: { type: 'array', items: { type: 'string' }, description: 'Termos a procurar no conteúdo bruto; devolve os trechos ao redor.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'testar_fonte',
    description: 'Roda o conector de verdade com a configuração proposta (sem gravar nada) e mostra quantos editais vieram e os primeiros já normalizados.',
    input_schema: {
      type: 'object',
      properties: { tipo: { type: 'string', enum: ['api', 'web', 'plataforma'] }, config: { type: 'object' } },
      required: ['tipo', 'config'],
    },
  },
  {
    name: 'concluir',
    description: 'Cria a fonte com a configuração que funcionou no teste. O teste é refeito; se não trouxer editais, a fonte não é criada e você recebe o motivo.',
    input_schema: {
      type: 'object',
      properties: {
        tipo: { type: 'string', enum: ['api', 'web', 'plataforma'] },
        config: { type: 'object' },
        site: { type: 'string', description: 'Site oficial da plataforma.' },
        resumo: { type: 'string', description: 'Em 1 a 3 frases simples: de onde a fonte coleta e o que traz.' },
      },
      required: ['tipo', 'config', 'resumo'],
    },
  },
  {
    name: 'nao_foi_possivel',
    description: 'Encerra sem criar fonte, quando não há forma pública de coletar desta plataforma.',
    input_schema: { type: 'object', properties: { motivo: { type: 'string' } }, required: ['motivo'] },
  },
];

const BUSCA_WEB = { type: 'web_search_20260209', name: 'web_search', max_uses: 10 };
let semBuscaWeb = false;

// ---------------------------------------------------------------------------------------------
// Ferramentas
// ---------------------------------------------------------------------------------------------
function trechos(texto, termos, max = 30) {
  const out = [];
  const baixo = texto.toLowerCase();
  for (const t of termos || []) {
    const alvo = String(t || '').toLowerCase();
    if (!alvo) continue;
    let i = baixo.indexOf(alvo);
    let n = 0;
    while (i >= 0 && n < 12 && out.length < max) {
      out.push(`[${t}] …${texto.slice(Math.max(0, i - 200), i + alvo.length + 200)}…`);
      i = baixo.indexOf(alvo, i + alvo.length);
      n++;
    }
  }
  return out;
}

function resumirHtml(html, base) {
  const titulo = stripHtml((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const abs = (h) => { try { return new URL(h, base).toString(); } catch { return h; } };
  const links = [];
  const re = /<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && links.length < 120) links.push(`${stripHtml(m[2]).slice(0, 80)} -> ${abs(m[1])}`);
  const scripts = [...html.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map((x) => abs(x[1])).slice(0, 40);
  const forms = [...html.matchAll(/<form[^>]*action=["']([^"']*)["'][^>]*>/gi)].map((x) => abs(x[1])).slice(0, 20);
  return [`Título: ${titulo}`, `Texto: ${stripHtml(html).slice(0, 6000)}`, `Links:\n${links.join('\n')}`,
    `Scripts:\n${scripts.join('\n')}`, `Formulários: ${forms.join(', ')}`, `Início do HTML:\n${html.slice(0, 6000)}`].join('\n\n');
}

async function buscarUrl(input) {
  const metodo = String(input.metodo || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const r = await requisitar(String(input.url || ''), { metodo, corpo: input.corpo, cabecalhos: input.cabecalhos, timeoutMs: 30000 });
  const cab = `HTTP ${r.status} · ${r.tipo || 'sem tipo'} · ${r.texto.length} caracteres · ${r.url}`;
  if (input.procurar && input.procurar.length) {
    const t = trechos(r.texto, input.procurar);
    return `${cab}\n\n${t.length ? t.join('\n\n') : 'Nenhum dos termos foi encontrado.'}`;
  }
  const html = /html/.test(r.tipo) || /^\s*<(!doctype html|html)/i.test(r.texto);
  return `${cab}\n\n${html ? resumirHtml(r.texto, r.url) : r.texto.slice(0, 30000)}`;
}

/** Roda a configuração sem gravar. Devolve { itens, logs, erro?, total }. */
async function testar(tipo, config, nome) {
  const fonte = { slug: 'teste-ia', nome, tipo, config: { ...(config || {}) } };
  if (tipo === 'plataforma') {
    const dominios = (config && Array.isArray(config.dominios) ? config.dominios : []).map((d) => String(d).toLowerCase().trim()).filter(Boolean);
    if (!dominios.length) return { itens: [], logs: [], erro: 'informe "dominios"', total: 0 };
    const { rows } = await db.query(
      `SELECT objeto, orgao_nome, uf, link_origem AS link FROM licitacoes
        WHERE NOT oculta AND data_publicacao > now() - interval '60 days'
          AND lower(coalesce(link_origem, '')) LIKE ANY($1::text[]) ORDER BY data_publicacao DESC LIMIT 200`,
      [dominios.map((d) => `%${d}%`)]);
    return { itens: rows, logs: [`${rows.length} licitação(ões) dos últimos 60 dias com link para ${dominios.join(', ')}`], total: rows.length };
  }
  const conector = CONECTORES[tipo];
  if (!conector) return { itens: [], logs: [], erro: `tipo desconhecido: ${tipo}`, total: 0 };
  if (tipo === 'api') {
    const e = require('./sources/api').validar(config);
    if (e) return { itens: [], logs: [], erro: e, total: 0 };
  }
  if (tipo === 'web' && !/^https?:\/\//.test((config && config.url) || '')) return { itens: [], logs: [], erro: 'informe "url"', total: 0 };
  if (tipo === 'web') await require('./sources/url-segura').urlSegura(config.url);
  const logs = [];
  const itens = [];
  try {
    for await (const lote of conector.fetchAll({ fonte, daysBack: 7, maxPages: 1, testar: true, log: (m) => logs.push(String(m)) })) {
      itens.push(...lote);
      if (itens.length >= 50) break;
    }
  } catch (e) {
    return { itens, logs, erro: e.message, total: itens.length };
  }
  return { itens, logs, total: itens.length };
}

function descreverTeste(t) {
  const amostra = t.itens.slice(0, 3).map((i) => ({
    objeto: String(i.objeto || '').slice(0, 300), numero: i.numero, orgao: i.orgao_nome, uf: i.uf, municipio: i.municipio,
    modalidade: i.modalidade, data_publicacao: i.data_publicacao, data_abertura: i.data_abertura, data_encerramento: i.data_encerramento, valor: i.valor_estimado, link: i.link,
  }));
  return [t.erro ? `ERRO: ${t.erro}` : `${t.total} edital(is) encontrados.`, t.logs.slice(0, 10).join('\n'), `Amostra: ${JSON.stringify(amostra, null, 1)}`].join('\n');
}

const valido = (t) => !t.erro && t.itens.filter((i) => String(i.objeto || '').trim().length >= 10).length > 0;

async function criarFonte(m, { tipo, config, site, resumo }) {
  const cfg = { ...config, plataforma: m.plataforma, gerada_por_ia: true, mapeamento_id: m.id };
  const slug = `ia-${slugify(m.plataforma)}`;
  const { rows: [f] } = await db.query(
    `INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES ($1, $2, $3, $4, $5, true)
     ON CONFLICT (slug) DO UPDATE SET nome = EXCLUDED.nome, tipo = EXCLUDED.tipo, config = EXCLUDED.config, site = EXCLUDED.site, ativo = true
     RETURNING id`, [slug, m.plataforma, tipo, cfg, site && /^https?:\/\//.test(site) ? site : null]);
  return { fonteId: f.id, resumo: String(resumo || '').slice(0, 1000) };
}

// ---------------------------------------------------------------------------------------------
// Agente
// ---------------------------------------------------------------------------------------------
async function exemplos(plataforma) {
  const { rows } = await db.query(
    `SELECT left(objeto, 400) AS objeto, orgao_nome, uf, municipio, numero, data_publicacao, left(coalesce(raw->>'texto', raw->>'excerpt', ''), 900) AS texto
       FROM avisos_diario WHERE plataforma = $1 ORDER BY data_publicacao DESC NULLS LAST LIMIT 5`, [plataforma]);
  return rows;
}

async function chamar(messages) {
  const tools = semBuscaWeb ? DEFINICOES : [...DEFINICOES, BUSCA_WEB];
  try {
    return await assistente.criarMensagem({
      model: assistente.MODELO, max_tokens: 16000, system: SISTEMA, tools, messages,
      output_config: { effort: ESFORCO }, cache_control: { type: 'ephemeral' },
    }, { origem: 'mapeamento' });
  } catch (e) {
    const Anthropic = require('@anthropic-ai/sdk');
    if (!semBuscaWeb && e instanceof Anthropic.BadRequestError && /web_search/i.test(e.message)) {
      semBuscaWeb = true;
      console.warn('[mapeamento-ia] seguindo sem busca na web:', e.message);
      return chamar(messages);
    }
    throw e;
  }
}

/**
 * Roda o agente para um pedido. `registrar(texto)` anota cada passo (aparece na tela).
 * Devolve { ok: true, fonteId, resumo } ou { ok: false, erro }.
 */
async function mapear(m, registrar = () => {}) {
  const ex = await exemplos(m.plataforma);
  const pedido = `Plataforma a mapear: "${m.plataforma}".\nHoje: ${new Date().toISOString().slice(0, 10)}.\n` +
    `Avisos recentes de Diários Oficiais que citam essa plataforma e cujo edital ainda não coletamos (use para conferir se a fonte traz o mesmo tipo de edital):\n${JSON.stringify(ex, null, 1)}`;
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
      const txt = r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (r.stop_reason === 'max_tokens') return { ok: false, erro: 'A resposta da IA ficou grande demais.' };
      // Terminou sem decidir: pede a decisão uma vez.
      msgs.push({ role: 'user', content: [{ type: 'text', text: 'Decida agora: chame concluir com a configuração que funcionou ou nao_foi_possivel com o motivo.' }] });
      if (txt) registrar(txt.slice(0, 200));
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
          texto = await buscarUrl(input);
        } else if (u.name === 'testar_fonte') {
          const t = await testar(input.tipo, input.config, m.plataforma);
          registrar(`Testou uma configuração (${input.tipo}): ${t.erro ? `erro: ${t.erro.slice(0, 120)}` : `${t.total} edital(is)`}`);
          texto = descreverTeste(t);
        } else if (u.name === 'concluir') {
          const t = await testar(input.tipo, input.config, m.plataforma);
          if (!valido(t)) {
            texto = `A fonte NÃO foi criada: o teste não trouxe editais com objeto.\n${descreverTeste(t)}`;
            erro = true;
          } else {
            fim = { ok: true, ...(await criarFonte(m, input)), amostra: t.total };
            registrar(`Criou a fonte (${input.tipo}); o teste trouxe ${t.total} edital(is)`);
            texto = 'Fonte criada.';
          }
        } else if (u.name === 'nao_foi_possivel') {
          fim = { ok: false, erro: String(input.motivo || 'A IA não encontrou uma forma pública de coletar.').slice(0, 1000) };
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
    if (volta === MAX_VOLTAS - 3) {
      msgs[msgs.length - 1].content.push({ type: 'text', text: 'Limite de tentativas quase atingido: decida agora (concluir ou nao_foi_possivel).' });
    }
  }
  return { ok: false, erro: 'A IA fez muitas tentativas sem chegar a uma configuração que funcionasse.' };
}

// ---------------------------------------------------------------------------------------------
// Fila
// ---------------------------------------------------------------------------------------------
const configurado = () => assistente.configurado();

/** Pede o mapeamento de uma plataforma. Devolve { ok, erro? }. */
async function solicitar(plataforma, userId) {
  const nome = String(plataforma || '').trim().slice(0, 120);
  if (!nome) return { ok: false, erro: 'Plataforma não informada.' };
  if (!configurado()) return { ok: false, erro: 'A IA não está configurada (falta a chave ANTHROPIC_API_KEY nos Secrets).' };
  const { rows: [atual] } = await db.query('SELECT status FROM mapeamentos_ia WHERE plataforma = $1', [nome]);
  if (atual && ['solicitado', 'mapeando'].includes(atual.status)) return { ok: true, jaEmAndamento: true };
  await db.query(
    `INSERT INTO mapeamentos_ia (plataforma, status, solicitado_por) VALUES ($1, 'solicitado', $2)
     ON CONFLICT (plataforma) DO UPDATE SET status = 'solicitado', solicitado_por = $2, solicitado_em = now(),
       iniciado_em = NULL, concluido_em = NULL, erro = NULL, resumo = NULL, passos = '[]'`, [nome, userId || null]);
  processar();
  return { ok: true };
}

let rodando = false;
/** Processa os pedidos em segundo plano, um de cada vez. */
function processar() {
  if (rodando || !configurado()) return false;
  rodando = true;
  (async () => {
    try {
      for (;;) {
        const { rows: [m] } = await db.query(
          `UPDATE mapeamentos_ia SET status = 'mapeando', iniciado_em = now(), tentativas = tentativas + 1, passos = '[]'
            WHERE id = (SELECT id FROM mapeamentos_ia WHERE status = 'solicitado' ORDER BY solicitado_em LIMIT 1)
            RETURNING *`);
        if (!m) break;
        const passos = [];
        const registrar = (t) => {
          if (passos.length >= MAX_PASSOS) return;
          passos.push({ em: new Date().toISOString(), texto: String(t).slice(0, 240) });
          db.query('UPDATE mapeamentos_ia SET passos = $2 WHERE id = $1', [m.id, JSON.stringify(passos)]).catch(() => {});
        };
        let r;
        try {
          r = await mapear(m, registrar);
        } catch (e) {
          console.error('[mapeamento-ia]', m.plataforma, e.status || '', e.message);
          r = { ok: false, erro: assistente.mensagemDeErro(e) || `Erro ao falar com a IA: ${e.message}` };
        }
        await db.query(
          `UPDATE mapeamentos_ia SET status = $2, concluido_em = now(), fonte_id = coalesce($3, fonte_id), resumo = $4, erro = $5, passos = $6 WHERE id = $1`,
          [m.id, r.ok ? 'mapeada' : 'falha', r.ok ? r.fonteId : null, r.ok ? r.resumo : null, r.ok ? null : r.erro, JSON.stringify(passos)]);
        console.log(`[mapeamento-ia] ${m.plataforma}: ${r.ok ? 'mapeada' : `falha (${r.erro})`}`);
      }
    } catch (e) {
      console.error('[mapeamento-ia] fila:', e.message);
    } finally {
      rodando = false;
    }
  })();
  return true;
}

/** Ao subir o servidor: pedidos que estavam "mapeando" (servidor reiniciado) voltam para a fila. */
async function iniciar() {
  try {
    await db.query("UPDATE mapeamentos_ia SET status = 'solicitado' WHERE status = 'mapeando'");
    processar();
  } catch (e) { console.error('[mapeamento-ia]', e.message); }
}

/** Pedidos por plataforma (chave = nome sem acento/maiúsculas), com a fonte criada. */
async function porPlataforma() {
  const { rows } = await db.query(
    `SELECT m.*, f.nome AS fonte_nome, f.ativo AS fonte_ativa, f.slug AS fonte_slug FROM mapeamentos_ia m LEFT JOIN fontes f ON f.id = m.fonte_id`);
  return Object.fromEntries(rows.map((r) => [sem(r.plataforma), r]));
}

module.exports = {
  solicitar, processar, iniciar, porPlataforma, mapear, testar, valido, buscarUrl, trechos, resumirHtml, configurado,
  DEFINICOES, SISTEMA, STATUS, slugify,
};
