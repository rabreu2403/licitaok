'use strict';
/**
 * Chat com cada agente do Time de Licitação (pedido do Roberto, 2026-12-05), dentro do cartão do agente em /time.
 * - Cada pessoa tem a sua conversa com cada agente (agentes_chat).
 * - O agente responde com o Job description dele + um retrato do trabalho atual (números e itens recentes).
 * - Sobre um edital específico, consulta o parecer e o texto dos documentos (ver_edital e consultar_documentos, os mesmos da Sala do Time).
 * - Só conversa e sugere: não aprova, não envia e não muda nada no sistema.
 * - Economia de tokens: só as últimas mensagens vão para a IA (MANTER), cada uma cortada; modelo em ia-modelos ('chat_time').
 */
const db = require('./db');
const T = require('./time-licitacao');
const { modelo } = require('./ia-modelos');

const MANTER = 6;          // últimas mensagens (3 perguntas e 3 respostas) enviadas à IA
const CORTE = 2000;        // caracteres por mensagem antiga
const MAX_PERGUNTA = 2000; // tamanho máximo da pergunta
const LIMITE_DIA = 60;     // perguntas por pessoa por dia (todos os agentes)
const MAX_ACOMP = 40;      // editais acompanhados que vão para a IA (os citados na pergunta vêm primeiro)
const MAX_VOLTAS = 5;      // consultas às ferramentas por pergunta
const TZ = 'America/Sao_Paulo';
const SITUACOES = {
  em_analise: 'Em análise', vai_participar: 'Vai participar', proposta_enviada: 'Proposta enviada',
  ganhou: 'Ganhou', perdeu: 'Perdeu', descartada: 'Descartada',
};
const dataHoraBr = (d) => (d ? new Date(d).toLocaleString('pt-BR', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' }) : null);

function configurado() { return require('./assistente').configurado(); }

async function historico(companyId, codigo, userId, limite = 40) {
  const { rows } = await db.query(
    `SELECT papel, texto, criado_em FROM (
       SELECT id, papel, texto, criado_em FROM agentes_chat WHERE company_id = $1 AND codigo = $2 AND user_id = $3 ORDER BY id DESC LIMIT $4
     ) x ORDER BY id`, [companyId, codigo, userId, limite]);
  return rows;
}

async function limpar(companyId, codigo, userId) {
  await db.query("UPDATE agentes_chat SET user_id = NULL WHERE company_id = $1 AND codigo = $2 AND user_id = $3", [companyId, codigo, userId]);
}

// Campos que interessam ao agente em cada item das listas (o resto fica de fora para gastar menos).
const CAMPOS = ['licitacao_id', 'objeto', 'orgao_nome', 'uf', 'data_encerramento', 'status', 'veredito', 'motivo', 'revisao', 'tipo', 'titulo', 'risco', 'faltando', 'proximo', 'etapa', 'situacao', 'nome', 'validade'];
function enxuto(item) {
  const o = {};
  for (const k of CAMPOS) {
    let v = item[k];
    if (v === null || v === undefined || v === '') continue;
    if (v instanceof Date) v = dataHoraBr(v); // data e hora de Brasília (antes ia só o dia, em UTC)
    if (typeof v === 'string') v = v.slice(0, 200);
    if (typeof v === 'object' && !Array.isArray(v)) continue;
    o[k] = v;
  }
  return o;
}

// Palavras que não ajudam a achar o edital citado na pergunta.
const VAZIAS = new Set(('qual quais que quando onde como porque por para pra com sem uma uns umas dos das nos nas pelo pela '
  + 'edital editais licitacao licitacoes pregao horario hora horas data dia prazo abertura encerramento sessao disputa '
  + 'esse essa este esta isso aquele aquela sobre tem temos vai vamos ser sao foi era hoje amanha ontem voce voces '
  + 'meu minha nosso nossa empresa orgao acompanhado acompanhados acompanhamento falar diga sabe saber').split(' '));
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function termos(pergunta) {
  return [...new Set(norm(pergunta).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !VAZIAS.has(w)))].slice(0, 12);
}
// Quanto o edital tem a ver com a pergunta: apelido e sigla do órgão valem mais que o nome do órgão ou a cidade.
function pontos(r, ts) {
  if (!ts.length) return 0;
  const palavras = (s) => new Set(norm(s).split(/[^a-z0-9]+/).filter(Boolean));
  const forte = palavras(`${r.apelido || ''} ${r.sigla || ''}`);
  const fraco = palavras(`${r.orgao_nome || ''} ${r.unidade_nome || ''} ${r.municipio || ''} ${r.numero || ''}`);
  let n = 0;
  for (const t of ts) {
    if (forte.has(t) || [...forte].some((w) => w.length >= 4 && w.startsWith(t))) n += 3;
    else if (fraco.has(t)) n += 1;
  }
  return n;
}

/**
 * Editais acompanhados pela empresa (os que a pessoa pode ver), com apelido, sigla do órgão e data e hora de Brasília.
 * Todos os agentes recebem esta lista no chat, para responder "qual o horário da EMATER?" pelo apelido ou pela sigla.
 * Os citados na pergunta vêm primeiro; depois os em andamento, pelo prazo mais próximo.
 */
async function acompanhados(companyId, user, pergunta = '') {
  const v = [companyId];
  let filtro = '';
  if (user) { v.push(user.id); filtro = require('./usuarioCnpjs').filtroSql({ ...user, company_id: companyId }, 'f', v.length); }
  const { rows } = await db.query(
    `SELECT f.licitacao_id, f.apelido, f.status, o.sigla, l.orgao_nome, l.unidade_nome, l.uf, l.municipio, l.modalidade, l.numero,
            l.objeto, l.data_abertura, l.data_encerramento, ec.razao_social AS cnpj
       FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
       LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj
       LEFT JOIN empresa_cnpjs ec ON ec.id = f.cnpj_id
      WHERE f.company_id = $1 ${filtro}
      ORDER BY f.updated_at DESC LIMIT 400`, v);
  const ts = termos(pergunta);
  const agora = Date.now();
  const ativo = (r) => ['em_analise', 'vai_participar', 'proposta_enviada'].includes(r.status);
  const quando = (r) => (r.data_encerramento ? new Date(r.data_encerramento).getTime() : null);
  const lista = rows.map((r) => ({ r, p: pontos(r, ts) })).sort((a, b) => {
    if (a.p !== b.p) return b.p - a.p;
    if (ativo(a.r) !== ativo(b.r)) return ativo(a.r) ? -1 : 1;
    const qa = quando(a.r); const qb = quando(b.r);
    const fa = qa !== null && qa >= agora - 86400000; const fb = qb !== null && qb >= agora - 86400000; // ainda vem (ou foi ontem)
    if (fa !== fb) return fa ? -1 : 1;
    if (qa === null || qb === null) return qa === null ? 1 : -1;
    return fa ? qa - qb : qb - qa;
  });
  return lista.slice(0, MAX_ACOMP).map(({ r }) => {
    const o = {
      id: Number(r.licitacao_id), link: `/licitacoes/${r.licitacao_id}`, apelido: r.apelido || undefined, sigla_orgao: r.sigla || undefined,
      orgao: r.orgao_nome || undefined, local: [r.municipio, r.uf].filter(Boolean).join('/') || undefined,
      modalidade: r.modalidade || undefined, numero: r.numero || undefined, objeto: String(r.objeto || '').slice(0, 160) || undefined,
      situacao: SITUACOES[r.status] || r.status, cnpj: r.cnpj || undefined,
      abertura_propostas: dataHoraBr(r.data_abertura) || undefined,
      encerramento_propostas: dataHoraBr(r.data_encerramento) || undefined,
    };
    const q = quando(r);
    if (q !== null && q < agora) o.prazo = 'já encerrado';
    return o;
  });
}

/** Retrato do trabalho atual do agente, para ele responder sobre fatos e não inventar. */
async function retrato(companyId, codigo, user = null, pergunta = '') {
  const mod = {
    alana: './agente-alana', machado: './agente-machado', precificador: './agente-precificador',
    juridico: './agente-juridico', vinicius: './agente-vinicius', gerente: './agente-gerente',
  }[codigo];
  if (!mod) return '';
  const M = require(mod);
  const partes = [];
  try { partes.push(`Números de hoje: ${JSON.stringify(await M.numeros(companyId))}`); } catch { /* sem números */ }
  try {
    let itens = [];
    if (codigo === 'gerente') itens = await M.painel(companyId);
    else if (codigo === 'vinicius') itens = await M.editaisAcompanhados(companyId);
    else if (typeof M.listar === 'function') itens = await M.listar(companyId, 'aguardando');
    // Editais de CNPJ em que a pessoa não está habilitada ficam de fora (o agente não comenta sobre eles).
    if (user) itens = require('./usuarioCnpjs').semOcultos(itens, await require('./usuarioCnpjs').editaisOcultos({ ...user, company_id: companyId }));
    itens = (itens || []).slice(0, 12).map(enxuto).filter((x) => Object.keys(x).length);
    if (itens.length) partes.push(`Itens em andamento (até 12): ${JSON.stringify(itens)}`);
  } catch { /* sem itens */ }
  try {
    const ac = await acompanhados(companyId, user, pergunta);
    if (ac.length) {
      partes.push(`Editais acompanhados pela empresa (até ${MAX_ACOMP}; os citados na pergunta vêm primeiro; datas e horas de Brasília; `
        + `encerramento_propostas é o fim do envio de propostas, que no pregão eletrônico é também o início da sessão de disputa): ${JSON.stringify(ac)}`);
    }
  } catch { /* sem acompanhados */ }
  return partes.join('\n');
}

function sistema(ag, ctx, user) {
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  return [
    T.instrucao(ag),
    `Você está conversando com ${user.name} pelo chat do seu cartão no LicitaOK. Hoje é ${hoje}.`,
    'Responda em português do Brasil, curto e direto (no máximo uns 8 parágrafos curtos ou uma lista). Use só os dados abaixo, as ferramentas e o que a pessoa disser; se não souber, diga que não sabe e onde a pessoa pode ver no LicitaOK.',
    'A pessoa costuma chamar o edital pelo apelido (ex.: EMATER) ou pela sigla do órgão: procure nos campos apelido, sigla_orgao e orgao dos editais acompanhados, sem ligar para maiúsculas e acentos. Ao falar de horário, dê a data e a hora de Brasília e diga se o prazo já passou.',
    'Só fale dos editais que aparecem nos dados abaixo. Se a pessoa perguntar de outro edital acompanhado pela empresa, diga que não tem informação dele para ela (pode ser de uma empresa/CNPJ em que ela não está habilitada) e que o administrador libera o acesso em Usuários.',
    'Pergunta sobre o conteúdo de um edital (consórcio, atestado, garantia, prazos, multas...): use ver_edital (parecer e documentos guardados) e, se não responder com clareza, consultar_documentos, ANTES de dizer que não sabe. Diga o documento e a página. O que as ferramentas devolvem agora vale mais que as mensagens antigas da conversa. Documento que falta é enviado em /licitacoes/ID, "Documentos do edital", botão "Enviar arquivo".',
    'Neste chat você não aprova, não envia e não altera nada: para agir, indique a tela do LicitaOK (ex.: /time/alana/pareceres) ou a pessoa parceira.',
    ag.parceiro ? `Sua pessoa parceira: ${ag.parceiro.name}.` : 'Você está sem pessoa parceira definida.',
    `Você está ${ag.ativo ? 'ATIVO' : 'PAUSADO'} agora.`,
    ctx ? `DADOS ATUAIS DO SEU TRABALHO\n${ctx}` : 'Ainda não há dados do seu trabalho nesta empresa.',
  ].join('\n\n');
}

/** Monta as mensagens para a IA: só as últimas MANTER, as antigas cortadas. */
function mensagensEnxutas(hist, pergunta) {
  const ult = hist.slice(-MANTER).map((m) => ({ role: m.papel === 'agente' ? 'assistant' : 'user', content: String(m.texto).slice(0, CORTE) }));
  while (ult.length && ult[0].role !== 'user') ult.shift(); // a conversa enviada começa sempre pela pessoa
  const msgs = [];
  for (const m of ult) {
    if (msgs.length && msgs[msgs.length - 1].role === m.role) msgs[msgs.length - 1].content += `\n\n${m.content}`;
    else msgs.push({ ...m });
  }
  if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs[msgs.length - 1].content += `\n\n${pergunta}`;
  else msgs.push({ role: 'user', content: pergunta });
  return msgs;
}

// Só consultas: ver_edital e consultar_documentos (ações ficam na Sala do Time).
const FERRAMENTAS = () => require('./sala-time').FERRAMENTAS.filter((f) => ['ver_edital', 'consultar_documentos'].includes(f.name));
async function usarFerramenta(companyId, user, u) {
  let out;
  try {
    const f = { ver_edital: require('./sala-time').verEdital, consultar_documentos: require('./documentos-texto').consultar }[u.name];
    out = f ? await f(companyId, user, u.input || {}) : { texto: 'Ferramenta desconhecida.', erro: true };
  } catch (e) {
    console.error('[chat do agente]', u.name, e.message);
    out = { texto: 'A consulta falhou. Siga com o que tiver.', erro: true };
  }
  if (typeof out === 'string') out = { texto: out };
  return { type: 'tool_result', tool_use_id: u.id, content: out.texto.slice(0, 30000), ...(out.erro ? { is_error: true } : {}) };
}

async function conversar(companyId, codigo, user, texto) {
  const pergunta = String(texto || '').trim().slice(0, MAX_PERGUNTA);
  if (!pergunta) throw Object.assign(new Error('Escreva a sua pergunta.'), { publico: true });
  if (!configurado()) throw Object.assign(new Error('A IA está desligada: falta a chave ANTHROPIC_API_KEY nos Secrets.'), { publico: true });
  const { agente } = await T.obter(companyId, codigo);
  if (!agente) throw Object.assign(new Error('Agente não encontrado.'), { publico: true });
  // Contador próprio (src/ia-limite.js) que "Limpar conversa" não zera (antes a contagem era sobre as
  // mensagens, e limpar punha user_id = NULL, zerando o limite).
  if ((await require('./ia-limite').registrar(companyId, user.id, 'chat')) > LIMITE_DIA) {
    throw Object.assign(new Error(`Limite de ${LIMITE_DIA} perguntas por dia aos agentes. Tente amanhã.`), { publico: true });
  }

  const hist = await historico(companyId, codigo, user.id, MANTER);
  const ctx = await retrato(companyId, codigo, user, pergunta);
  const A = require('./assistente');
  const pedido = {
    model: modelo('chat_time'),
    max_tokens: 2000,
    system: sistema(agente, ctx, user),
    messages: mensagensEnxutas(hist, pergunta),
    tools: FERRAMENTAS(),
    output_config: { effort: 'low' },
    cache_control: { type: 'ephemeral' },
  };
  let textoIA = '';
  for (let volta = 0; volta < MAX_VOLTAS; volta++) {
    let r;
    try {
      r = await A.criarMensagem(pedido, { origem: `chat_${codigo}` });
    } catch (e) {
      throw Object.assign(new Error(A.mensagemDeErro(e) || 'Não consegui responder agora. Tente de novo em instantes.'), { publico: true });
    }
    textoIA = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    const usos = (r.content || []).filter((b) => b.type === 'tool_use');
    if (r.stop_reason !== 'tool_use' || !usos.length) break;
    const resultados = [];
    for (const u of usos) resultados.push(await usarFerramenta(companyId, user, u));
    if (volta === MAX_VOLTAS - 2) resultados.push({ type: 'text', text: 'Limite de consultas desta pergunta atingido: responda agora com o que já tem.' });
    pedido.messages = [...pedido.messages, { role: 'assistant', content: r.content }, { role: 'user', content: resultados }];
  }
  const resposta = textoIA
    || 'Não consegui responder agora. Tente perguntar de outro jeito.';
  await db.query(
    "INSERT INTO agentes_chat (company_id, codigo, user_id, papel, texto) VALUES ($1, $2, $3, 'pessoa', $4), ($1, $2, $3, 'agente', $5)",
    [companyId, codigo, user.id, pergunta, resposta]);
  return resposta;
}

module.exports = { configurado, historico, limpar, conversar, retrato, acompanhados, mensagensEnxutas, sistema, termos, pontos, MANTER, LIMITE_DIA };
