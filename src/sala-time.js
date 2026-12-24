'use strict';
/**
 * Sala do Time (pedido do Roberto, 2026-12-07): uma sala de chat onde a pessoa pergunta ao Time de Licitação
 * sobre os editais (acompanhados e da base) e pede ações.
 *
 * - Uma conversa por pessoa (sala_time). O Gerente do Bid recebe a pergunta e passa a palavra ao agente certo:
 *   cada trecho da resposta começa com [codigo] e vira uma bolha com o avatar desse agente.
 * - A IA consulta o banco por ferramentas (buscar_editais, ver_edital, consultar_documentos, painel). Nada de dados inventados.
 * - Ações (mudar a situação, acompanhar, pedir parecer, revisão, proposta, minuta, documentos) NUNCA rodam
 *   sozinhas: a ferramenta só cria um pedido em sala_time_acoes e a pessoa clica em Confirmar. A ação roda em
 *   nome de quem confirmou (histórico da situação grava a pessoa, com o detalhe "pela Sala do Time").
 * - Economia de tokens: só as últimas MANTER mensagens de texto vão para a IA; consultas de perguntas
 *   anteriores não são reenviadas. Modelo em ia-modelos ('sala_time', Sonnet, esforço baixo).
 * - Pausar um agente desliga só as rotinas automáticas dele; pedidos feitos aqui funcionam como os botões das telas.
 */
const db = require('./db');
const T = require('./time-licitacao');
const { modelo } = require('./ia-modelos');

const MANTER = 6;          // últimas mensagens (de texto) enviadas à IA
const CORTE = 1500;        // caracteres por mensagem antiga
const MAX_PERGUNTA = 2000;
const LIMITE_DIA = 80;     // perguntas por pessoa por dia na sala
const MAX_VOLTAS = 6;      // consultas às ferramentas por pergunta
const VALIDADE_H = 24;     // pedido de ação não confirmado expira

// Mesmas situações do Acompanhamento (src/routes/licitacoes.js).
const SITUACOES = {
  em_analise: 'Em análise', vai_participar: 'Vai participar', proposta_enviada: 'Proposta enviada',
  ganhou: 'Ganhou', perdeu: 'Perdeu', descartada: 'Descartada',
};

const configurado = () => require('./assistente').configurado();
const erroPublico = (m) => Object.assign(new Error(m), { publico: true });
const dataBr = (d) => (d ? new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }) : null);
const corta = (s, n) => (s ? (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s)) : null);

// ---------------------------------------------------------------------------------------------
// Ferramentas
// ---------------------------------------------------------------------------------------------
const ID = { type: 'integer', description: 'Número do edital no LicitaOK (o id que aparece em /licitacoes/ID).' };
const FERRAMENTAS = [
  {
    name: 'buscar_editais',
    description: 'Procura editais na base do LicitaOK ou só entre os acompanhados pela empresa. Use para achar o id de um edital pelo apelido, sigla do órgão, órgão, objeto ou número, ou para listar acompanhados por situação/prazo.',
    input_schema: {
      type: 'object', additionalProperties: false,
      properties: {
        texto: { type: 'string', description: 'Palavras do objeto, órgão, apelido ou número do edital. Vazio = todos (use com acompanhados).' },
        acompanhados: { type: 'boolean', description: 'true = só os editais acompanhados pela empresa.' },
        situacao: { type: 'string', enum: Object.keys(SITUACOES), description: 'Só acompanhados nesta situação.' },
        uf: { type: 'string', description: 'Sigla da UF, ex.: SP.' },
        abertos: { type: 'boolean', description: 'true = só com prazo de propostas ainda aberto.' },
        prazo_ate_dias: { type: 'integer', description: 'Só editais cujo prazo de propostas termina nos próximos N dias.' },
      },
    },
  },
  {
    name: 'ver_edital',
    description: 'Tudo o que o time sabe de um edital: dados, acompanhamento, parecer da Alana (condições, exigências, prazos, riscos), lista dos documentos guardados, revisão do Machado, proposta do Precificador, minutas do Jurídico, documentos do Vinicius e o próximo passo do Gerente.',
    input_schema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID } },
  },
  require('./documentos-texto').FERRAMENTA,
  {
    name: 'painel_gerente',
    description: 'Painel do Gerente do Bid: editais acompanhados em andamento, com prazo, alertas e próximo passo de cada um (ordem de prazo).',
    input_schema: { type: 'object', additionalProperties: false, properties: { so_meus: { type: 'boolean', description: 'true = só os editais em que a pessoa é Gestor do Bid.' } } },
  },
  {
    name: 'propor_acao',
    description: 'Prepara uma ação para a pessoa CONFIRMAR na tela (nada é feito antes do clique em Confirmar). Tipos: mudar_situacao (situacao, nota opcional); acompanhar (apelido opcional, cnpj_id se a pessoa tiver mais de um CNPJ); pedir_parecer (Alana); pedir_revisao (Machado; precisa de parecer pronto; ajuste opcional); pedir_proposta (Precificador; edital acompanhado; ajuste opcional); pedir_minuta (Jurídico; tipo_minuta e contexto); pedir_documentos (Vinicius, pede por e-mail os documentos que faltam).',
    input_schema: {
      type: 'object', additionalProperties: false, required: ['tipo', 'id'],
      properties: {
        tipo: { type: 'string', enum: ['mudar_situacao', 'acompanhar', 'pedir_parecer', 'pedir_revisao', 'pedir_proposta', 'pedir_minuta', 'pedir_documentos'] },
        id: ID,
        situacao: { type: 'string', enum: Object.keys(SITUACOES) },
        nota: { type: 'string', description: 'Observação para gravar no acompanhamento (opcional).' },
        apelido: { type: 'string', description: 'Apelido curto do edital, ex.: "CAESB – Dados" (opcional).' },
        cnpj_id: { type: 'integer' },
        ajuste: { type: 'string', description: 'O que a pessoa quer de diferente ao refazer (opcional).' },
        tipo_minuta: { type: 'string', enum: ['impugnacao', 'esclarecimento', 'defesa', 'contrarrazoes', 'recurso'] },
        contexto: { type: 'string', description: 'Fatos e argumentos que a pessoa deu para a minuta.' },
      },
    },
  },
];

const SEM_ACESSO_EDITAL = 'SEM ACESSO: este edital é acompanhado por uma empresa (CNPJ) em que a pessoa não está habilitada. Não comente nada sobre o processo (situação, parecer, prazos, preços, documentos, minutas); diga que ela não tem acesso e que o administrador libera em Usuários.';

// Edital sem acesso citado pelo número: o Time pode dizer só qual empresa (CNPJ) acompanha e quem é o Gestor do Bid
// (regra do Roberto, 2026-12-17). Nada de situação, parecer, prazos ou documentos.
async function semAcessoComQuem(companyId, lid) {
  const { rows: [f] } = await db.query(
    `SELECT ec.razao_social, ec.cnpj, g.name AS gestor FROM favoritos f
       LEFT JOIN empresa_cnpjs ec ON ec.id = f.cnpj_id LEFT JOIN users g ON g.id = f.gerente_id
      WHERE f.company_id = $1 AND f.licitacao_id = $2`, [companyId, lid]);
  if (!f) return SEM_ACESSO_EDITAL;
  const empresa = f.razao_social || (f.cnpj ? require('./perfil').formatarCnpj(f.cnpj) : 'empresa não identificada');
  return `${SEM_ACESSO_EDITAL} O que PODE dizer: o edital ${lid} é acompanhado pela empresa ${empresa}; Gestor do Bid: ${f.gestor || 'não definido'}.`;
}

async function buscarEditais(companyId, user, inp) {
  const v = [companyId];
  const add = (x) => { v.push(x); return `$${v.length}`; };
  const w = [];
  const acomp = !!(inp.acompanhados || inp.situacao);
  if (acomp) w.push('f.licitacao_id IS NOT NULL');
  else w.push('NOT l.oculta');
  // Acompanhados por CNPJ em que a pessoa não está habilitada não aparecem (src/usuarioCnpjs.js).
  v.push(user.id);
  w.push(`TRUE ${require('./usuarioCnpjs').filtroSql(user, 'f', v.length)}`);
  if (inp.situacao && SITUACOES[inp.situacao]) w.push(`f.status = ${add(inp.situacao)}`);
  if (inp.uf) w.push(`l.uf = ${add(String(inp.uf).toUpperCase().slice(0, 2))}`);
  if (inp.abertos) w.push('(l.data_encerramento IS NULL OR l.data_encerramento >= now())');
  if (Number(inp.prazo_ate_dias) > 0) w.push(`l.data_encerramento BETWEEN now() AND now() + ${add(Math.min(365, Number(inp.prazo_ate_dias)))} * interval '1 day'`);
  const texto = String(inp.texto || '').trim().slice(0, 200);
  if (texto) {
    const semCuringa = texto.replace(/[%_\\]/g, '');
    const a = add(texto); const like = add(`%${semCuringa}%`); const sigla = add(semCuringa);
    const idNum = /^\d+$/.test(texto) ? add(Number(texto)) : null;
    // P4: UNION de condições indexáveis em vez de um OR entre colunas de tabelas diferentes, que impedia o
    // índice de l.busca e varria a tabela inteira. O conjunto de editais encontrados é exatamente o mesmo.
    const ramos = [
      `SELECT id FROM licitacoes WHERE busca @@ websearch_to_tsquery('portuguese', ${a})`,
      `SELECT licitacao_id AS id FROM favoritos WHERE company_id = $1 AND apelido ILIKE ${like}`,
      `SELECT id FROM licitacoes WHERE numero ILIKE ${like}`,
      `SELECT id FROM licitacoes WHERE numero_controle_pncp = ${a}`,
      `SELECT l2.id FROM licitacoes l2 JOIN orgaos o2 ON o2.cnpj = l2.orgao_cnpj WHERE o2.sigla ILIKE ${sigla}`,
    ];
    if (idNum) ramos.push(`SELECT ${idNum}::bigint AS id`);
    w.push(`l.id IN (${ramos.join(' UNION ')})`);
  }
  const { rows } = await db.query(
    `SELECT l.id, l.objeto, l.orgao_nome, l.uf, l.modalidade, l.valor_estimado, l.data_abertura, l.data_encerramento, f.status AS situacao, f.apelido, o.sigla,
            (SELECT max(a.nota) FROM aderencias a WHERE a.licitacao_id = l.id AND a.company_id = $1) AS nota
       FROM licitacoes l LEFT JOIN favoritos f ON f.company_id = $1 AND f.licitacao_id = l.id
       LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj
      WHERE ${w.join(' AND ')}
      ORDER BY (f.licitacao_id IS NOT NULL) DESC, (l.data_encerramento >= now()) DESC NULLS LAST, l.data_encerramento ASC NULLS LAST, l.data_publicacao DESC NULLS LAST
      LIMIT 15`, v);
  if (!rows.length) return 'Nenhum edital encontrado com esses filtros.';
  return JSON.stringify(rows.map((r) => ({
    id: r.id, apelido: r.apelido || undefined, objeto: corta(r.objeto, 220), orgao: r.orgao_nome, sigla_orgao: r.sigla || undefined, uf: r.uf || undefined, modalidade: r.modalidade || undefined,
    valor: r.valor_estimado ? Number(r.valor_estimado) : undefined, abertura: dataBr(r.data_abertura) || undefined, prazo_propostas: dataBr(r.data_encerramento) || undefined,
    nota_aderencia: r.nota || undefined, acompanhamento: r.situacao ? SITUACOES[r.situacao] : 'não acompanhado',
  })));
}

async function verEdital(companyId, user, inp) {
  const lid = Number(inp.id) || 0;
  if (!(await require('./usuarioCnpjs').nivelEdital({ ...user, company_id: companyId }, lid))) return { texto: await semAcessoComQuem(companyId, lid), erro: true };
  const { rows: [l] } = await db.query(
    `SELECT l.id, l.numero, l.objeto, l.orgao_nome, l.unidade_nome, l.uf, l.municipio, l.modalidade, l.valor_estimado,
            l.data_publicacao, l.data_abertura, l.data_encerramento, l.link,
            f.status, f.apelido, f.notas, g.name AS gestor, ec.razao_social AS cnpj,
            (SELECT max(a.nota) FROM aderencias a WHERE a.licitacao_id = l.id AND a.company_id = $1) AS nota
       FROM licitacoes l LEFT JOIN favoritos f ON f.company_id = $1 AND f.licitacao_id = l.id
       LEFT JOIN users g ON g.id = f.gerente_id LEFT JOIN empresa_cnpjs ec ON ec.id = f.cnpj_id
      WHERE l.id = $2`, [companyId, lid]);
  if (!l) return { texto: `Edital ${lid} não existe.`, erro: true };
  const out = {
    id: l.id, link_licitaok: `/licitacoes/${l.id}`, numero: l.numero, objeto: corta(l.objeto, 600), orgao: l.orgao_nome, unidade: l.unidade_nome,
    local: [l.municipio, l.uf].filter(Boolean).join('/'), modalidade: l.modalidade, valor_estimado: l.valor_estimado ? Number(l.valor_estimado) : null,
    publicado: dataBr(l.data_publicacao), abertura: dataBr(l.data_abertura), prazo_propostas: dataBr(l.data_encerramento), nota_aderencia: l.nota,
    acompanhamento: l.status ? { situacao: SITUACOES[l.status], apelido: l.apelido, gestor_do_bid: l.gestor, cnpj: l.cnpj, notas: corta(l.notas, 500) } : 'não acompanhado',
  };
  const docs = await require('./documentos-texto').listar(companyId, lid);
  out.documentos_guardados = docs.length ? docs.map((d) => `${d.titulo}${d.enviado ? ` (enviado pela equipe em ${dataBr(d.em)})` : ''}`) : 'nenhum';
  const P = require('./parecer');
  const p = await P.obter(companyId, lid);
  if (p) {
    const c = p.conteudo || {};
    out.parecer_alana = { status: p.status, revisao: p.revisao, veredito: c.veredito, motivo: corta(c.motivo_veredito, 400), resumo: corta(c.resumo, 900),
      feito_em: dataBr(p.atualizado_em), base: corta(c.base, 400), arquivos_lidos: (p.arquivos || []).slice(0, 8).map((x) => corta(x, 120)),
      condicoes: (c.condicoes || []).slice(0, 12).map((x) => corta(`${x.item}: ${x.valor}`, 220)),
      exigencias: (c.exigencias || []).slice(0, 20).map((x) => corta(`${x.descricao}${x.onde ? ` (${x.onde})` : ''}`, 260)),
      prazos: (c.prazos || []).slice(0, 10).map((x) => corta(`${x.evento}: ${x.quando}`, 200)),
      pontos_atencao: (c.pontos_atencao || []).slice(0, 8).map((x) => corta(x, 220)),
      riscos: (c.riscos || []).slice(0, 5).map((x) => corta(typeof x === 'string' ? x : x.descricao || JSON.stringify(x), 200)),
      faltando: (p.faltando || []).length ? p.faltando : undefined, erro: p.status === 'erro' ? p.erro : undefined, tela: `/time/alana/parecer/${lid}` };
  }
  const { rows: [m] } = await db.query('SELECT status, revisao, conteudo, erro FROM revisoes_machado WHERE company_id = $1 AND licitacao_id = $2', [companyId, lid]);
  if (m) {
    const c = m.conteudo || {};
    out.revisao_machado = { status: m.status, revisao: m.revisao, risco_geral: c.risco_geral, resumo: corta(c.resumo, 700),
      estrategia_preco: c.estrategia_preco ? { recomendacao: corta(c.estrategia_preco.recomendacao, 300), faixa: c.estrategia_preco.faixa } : undefined,
      erro: m.status === 'erro' ? m.erro : undefined, tela: `/time/machado/revisao/${lid}` };
  }
  const { rows: [pr] } = await db.query('SELECT status, revisao, aplicado_em, erro FROM propostas_precificador WHERE company_id = $1 AND licitacao_id = $2', [companyId, lid]);
  if (pr) out.proposta_precificador = { status: pr.status, revisao: pr.revisao, levada_ao_fluxo: !!pr.aplicado_em, erro: pr.status === 'erro' ? pr.erro : undefined, tela: `/time/precificador/proposta/${lid}` };
  const Jur = require('./agente-juridico');
  const mins = await Jur.doEdital(companyId, lid);
  if (mins.length) out.minutas_juridico = mins.slice(0, 5).map((x) => ({ tipo: (Jur.TIPOS[x.tipo] || {}).nome || x.tipo, status: x.status, revisao: x.revisao, tela: `/time/juridico/minuta/${x.id}` }));
  if (l.status) {
    const Vin = require('./agente-vinicius');
    const ck = await Vin.checklistEdital(companyId, lid).catch(() => null);
    if (ck) out.documentos_vinicius = { cnpj: ck.cnpj ? ck.cnpj.cnpj : null, faltando: ck.itens.filter((i) => i.situacao !== 'ok').map((i) => `${i.nome || i.tipo}: ${i.situacao}`).slice(0, 12) };
    const [g] = await require('./agente-gerente').painel(companyId, { licitacaoId: lid }).catch(() => []);
    if (g) out.gerente = { proximo_passo: g.proximo.texto, quem: g.proximo.quem, tela: g.proximo.href, alertas: g.alertas.map((a) => a.texto) };
    const { rows: hist } = await db.query(
      `SELECT h.de, h.para, coalesce(u.name, h.user_nome) AS quem, h.criado_em FROM favoritos_status_historico h LEFT JOIN users u ON u.id = h.user_id
        WHERE h.company_id = $1 AND h.licitacao_id = $2 ORDER BY h.criado_em DESC LIMIT 5`, [companyId, lid]);
    if (hist.length) out.historico_situacao = hist.map((h) => `${dataBr(h.criado_em)}: ${SITUACOES[h.para] || h.para} (${h.quem || 'quem não registrado'})`);
  }
  return JSON.stringify(out);
}

async function painelGerente(companyId, user, inp) {
  const UC = require('./usuarioCnpjs');
  const lista = UC.semOcultos(await require('./agente-gerente').painel(companyId, { gerenteId: inp.so_meus ? user.id : null }), await UC.editaisOcultos({ ...user, company_id: companyId }));
  if (!lista.length) return 'Nenhum edital acompanhado em andamento.';
  return JSON.stringify(lista.slice(0, 25).map((r) => ({
    id: r.licitacao_id, apelido: r.apelido, objeto: corta(r.objeto, 120), situacao: SITUACOES[r.status], prazo_propostas: dataBr(r.data_encerramento),
    gestor: r.gerente, proximo_passo: r.proximo.texto, quem: r.proximo.quem, alertas: r.alertas.map((a) => a.texto),
  })));
}

// ---------------------------------------------------------------------------------------------
// Ações: proposta (pela IA) e execução (depois do clique em Confirmar)
// ---------------------------------------------------------------------------------------------
const AGENTE_DA_ACAO = { mudar_situacao: 'gerente', acompanhar: 'gerente', pedir_parecer: 'alana', pedir_revisao: 'machado', pedir_proposta: 'precificador', pedir_minuta: 'juridico', pedir_documentos: 'vinicius' };

async function nomeEdital(companyId, lid) {
  const { rows: [l] } = await db.query(
    'SELECT l.id, l.objeto, l.orgao_nome, f.apelido, f.status, f.cnpj_id FROM licitacoes l LEFT JOIN favoritos f ON f.company_id = $1 AND f.licitacao_id = l.id WHERE l.id = $2', [companyId, lid]);
  if (!l) return null;
  l.rotulo = l.apelido || `${corta(l.objeto, 70)} (${corta(l.orgao_nome, 40)})`;
  return l;
}

/** Valida o pedido e grava como pendente. Retorna o texto para a IA. */
async function proporAcao(companyId, user, inp, ctx) {
  const tipo = String(inp.tipo || '');
  if (!AGENTE_DA_ACAO[tipo]) return { texto: 'Tipo de ação desconhecido.', erro: true };
  const lid = Number(inp.id) || 0;
  const l = await nomeEdital(companyId, lid);
  if (!l) return { texto: `Edital ${lid} não existe. Use buscar_editais para achar o id.`, erro: true };
  const nivel = await require('./usuarioCnpjs').nivelEdital({ ...user, company_id: companyId }, lid);
  if (!nivel) return { texto: SEM_ACESSO_EDITAL, erro: true };
  if (nivel === 'ver') return { texto: 'A pessoa só tem acesso de leitura a este edital (CNPJ como "só vê"): não proponha ações nele; explique que o administrador pode liberar "edita" em Usuários.', erro: true };
  const par = {};
  let resumo;
  if (tipo === 'mudar_situacao') {
    if (!l.status) return { texto: 'Este edital não é acompanhado: proponha antes a ação "acompanhar".', erro: true };
    if (!SITUACOES[inp.situacao]) return { texto: 'Informe a situação nova.', erro: true };
    if (inp.situacao === l.status) return { texto: `O edital já está em "${SITUACOES[l.status]}".`, erro: true };
    par.situacao = inp.situacao;
    if (inp.nota) par.nota = String(inp.nota).slice(0, 1000);
    resumo = `Mudar a situação de "${l.rotulo}" de ${SITUACOES[l.status]} para ${SITUACOES[inp.situacao]}${par.nota ? `, com a nota: "${corta(par.nota, 200)}"` : ''}`;
  } else if (tipo === 'acompanhar') {
    if (l.status) return { texto: `O edital já é acompanhado (situação ${SITUACOES[l.status]}).`, erro: true };
    const cnpjs = await require('./usuarioCnpjs').habilitados(companyId, user.id);
    if (!cnpjs.length) return { texto: 'A pessoa não está habilitada em nenhum CNPJ (Minha conta). Ela precisa se habilitar antes de acompanhar.', erro: true };
    const escolhido = inp.cnpj_id ? cnpjs.find((c) => c.id === Number(inp.cnpj_id)) : (cnpjs.length === 1 ? cnpjs[0] : null);
    if (!escolhido) return { texto: `Pergunte por qual CNPJ acompanhar e passe cnpj_id. Opções: ${JSON.stringify(cnpjs.map((c) => ({ cnpj_id: c.id, cnpj: c.cnpj, razao_social: c.razao_social })))}`, erro: true };
    const Ap = require('./apelido');
    const { rows: [lc] } = await db.query('SELECT * FROM licitacoes WHERE id = $1', [lid]);
    par.cnpj_id = escolhido.id;
    par.apelido = Ap.limpar(inp.apelido) || Ap.limpar(Ap.sugerirLocal(lc)) || Ap.limpar(l.objeto);
    resumo = `Acompanhar "${corta(l.objeto, 90)}" com o apelido "${par.apelido}", pelo CNPJ ${escolhido.razao_social || escolhido.cnpj}`;
  } else if (tipo === 'pedir_parecer') {
    resumo = `Pedir à Alana o parecer de "${l.rotulo}"`;
  } else if (tipo === 'pedir_revisao') {
    if (inp.ajuste) par.ajuste = String(inp.ajuste).slice(0, 2000);
    resumo = `Pedir ao Machado a revisão de riscos e estratégia de "${l.rotulo}"${par.ajuste ? `, com o ajuste: "${corta(par.ajuste, 200)}"` : ''}`;
  } else if (tipo === 'pedir_proposta') {
    if (!l.status) return { texto: 'O Precificador trabalha só em editais acompanhados: proponha antes "acompanhar".', erro: true };
    if (inp.ajuste) par.ajuste = String(inp.ajuste).slice(0, 2000);
    resumo = `Pedir ao Precificador a planilha de preços e a proposta de "${l.rotulo}"${par.ajuste ? `, com o ajuste: "${corta(par.ajuste, 200)}"` : ''}`;
  } else if (tipo === 'pedir_minuta') {
    const Jur = require('./agente-juridico');
    if (!Jur.ehTipo(inp.tipo_minuta)) return { texto: 'Informe tipo_minuta.', erro: true };
    par.tipo_minuta = inp.tipo_minuta;
    if (inp.contexto) par.contexto = String(inp.contexto).slice(0, 4000);
    resumo = `Pedir ao Jurídico a minuta de ${Jur.TIPOS[inp.tipo_minuta].nome.toLowerCase()} de "${l.rotulo}"${par.contexto ? ` (com o contexto que você deu)` : ''}`;
  } else if (tipo === 'pedir_documentos') {
    if (!l.status) return { texto: 'O Vinicius confere documentos só de editais acompanhados.', erro: true };
    resumo = `Pedir ao Vinicius, por e-mail aos responsáveis, os documentos que faltam para "${l.rotulo}"`;
  }
  const { rows: [a] } = await db.query(
    `INSERT INTO sala_time_acoes (company_id, user_id, agente, tipo, licitacao_id, parametros, resumo)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [companyId, user.id, AGENTE_DA_ACAO[tipo], tipo, lid, JSON.stringify(par), resumo]);
  ctx.acoes.push(a.id);
  return { texto: `Pedido nº ${a.id} preparado: "${resumo}". Ele aparece para a pessoa com os botões Confirmar e Cancelar; NADA foi feito ainda. Diga em uma frase o que vai acontecer quando ela confirmar.` };
}

async function podeAlana(companyId, user) {
  if (user.role === 'admin') return true;
  const { agente } = await T.obter(companyId, 'alana');
  return !!(agente && agente.parceiro && agente.parceiro.id === user.id);
}

/** Executa a ação confirmada em nome de `user`. Retorna { ok, texto, link }. */
async function executar(companyId, user, a) {
  const lid = Number(a.licitacao_id);
  const par = a.parametros || {};
  const l = await nomeEdital(companyId, lid);
  if (!l) return { ok: false, texto: 'O edital não existe mais.' };
  if ((await require('./usuarioCnpjs').nivelEdital({ ...user, company_id: companyId }, lid)) !== 'editar') return { ok: false, texto: 'Você não tem permissão para alterar este edital (CNPJ do acompanhamento sem "edita" para você).' };
  const telaEdital = `/licitacoes/${lid}`;
  switch (a.tipo) {
    case 'mudar_situacao': {
      if (!SITUACOES[par.situacao]) return { ok: false, texto: 'Situação inválida.' };
      const nota = par.nota ? `\n[${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })} · ${user.name} pela Sala do Time] ${par.nota}` : '';
      const { rows: [ant] } = await db.query(
        `UPDATE favoritos f SET status = $3, notas = left(coalesce(f.notas, '') || $4, 5000), updated_at = now()
           FROM (SELECT status FROM favoritos WHERE company_id = $1 AND licitacao_id = $2 FOR UPDATE) a
          WHERE f.company_id = $1 AND f.licitacao_id = $2 RETURNING a.status AS antes`, [companyId, lid, par.situacao, nota]);
      if (!ant) return { ok: false, texto: 'O edital deixou de ser acompanhado.' };
      await require('./status-historico').registrar(db, companyId, lid, user, ant.antes, par.situacao, 'pela Sala do Time');
      if (par.situacao === 'ganhou') require('./agente-juridico').aoResultado(companyId, lid, 'ganhou').catch((e) => console.error('[juridico]', e.message));
      return { ok: true, texto: `Situação de "${l.rotulo}" mudou para ${SITUACOES[par.situacao]}.`, link: telaEdital };
    }
    case 'acompanhar': {
      if (!(await require('./usuarioCnpjs').pode(companyId, user.id, par.cnpj_id))) return { ok: false, texto: 'Você não está habilitado nesse CNPJ (Minha conta).' };
      const { rowCount } = await db.query(
        `INSERT INTO favoritos (company_id, licitacao_id, created_by, gerente_id, cnpj_id, apelido) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (company_id, licitacao_id) DO NOTHING`, [companyId, lid, user.id, user.gerente_bid ? user.id : null, par.cnpj_id, par.apelido]);
      if (!rowCount) return { ok: false, texto: 'O edital já estava sendo acompanhado.' };
      await require('./status-historico').registrar(db, companyId, lid, user, null, 'em_analise', 'começou a acompanhar pela Sala do Time');
      const P = require('./parecer');
      if (await P.aproveitar(companyId, lid).catch(() => false)) { /* parecer da Alana reaproveitado */ } else if (P.configurado()) P.iniciar(companyId, lid, user.id).catch((e) => console.error('[parecer]', e.message));
      else require('./arquivos-licitacao').guardar(lid, { forcar: true }).catch((e) => console.error('[arquivos]', e.message));
      return { ok: true, texto: `"${par.apelido}" agora é acompanhado (Em análise).`, link: telaEdital };
    }
    case 'pedir_parecer': {
      const P = require('./parecer');
      const origem = l.status ? 'manual' : 'alana';
      if (origem === 'alana' && !(await podeAlana(companyId, user))) return { ok: false, texto: 'Parecer de edital não acompanhado: só a pessoa parceira da Alana ou o administrador. Acompanhe o edital primeiro.' };
      const r = await P.iniciar(companyId, lid, user.id, { origem, seguirSemDocs: true });
      return r.ok ? { ok: true, texto: 'A Alana está lendo o edital. O parecer fica pronto em 1 a 3 minutos.', link: `/time/alana/parecer/${lid}` } : { ok: false, texto: r.erro };
    }
    case 'pedir_revisao': {
      const r = await require('./agente-machado').iniciar(companyId, lid, { pedidoAjuste: par.ajuste || null });
      return r.ok ? { ok: true, texto: 'O Machado começou a revisar. Fica pronto em 1 a 3 minutos.', link: `/time/machado/revisao/${lid}` } : { ok: false, texto: r.erro };
    }
    case 'pedir_proposta': {
      const r = await require('./agente-precificador').iniciar(companyId, lid, { pedidoAjuste: par.ajuste || null });
      return r.ok ? { ok: true, texto: 'O Precificador começou. Fica pronto em 1 a 3 minutos.', link: `/time/precificador/proposta/${lid}` } : { ok: false, texto: r.erro };
    }
    case 'pedir_minuta': {
      const r = await require('./agente-juridico').iniciar(companyId, lid, par.tipo_minuta, { contexto: par.contexto || null, user });
      return r.ok ? { ok: true, texto: 'O Jurídico começou a minuta. Fica pronta em 2 a 4 minutos.', link: `/time/juridico/minuta/${r.id}` } : { ok: false, texto: r.erro };
    }
    case 'pedir_documentos': {
      const Vin = require('./agente-vinicius');
      const ch = await Vin.checklistEdital(companyId, lid);
      if (!ch || !ch.cnpj) return { ok: false, texto: 'Vincule um CNPJ ao edital acompanhado antes de pedir os documentos.' };
      const itens = ch.itens.filter((i) => i.situacao !== 'ok').map((i) => ({ cnpjId: ch.cnpj.id, cnpj: ch.cnpj.cnpj, tipo: i.tipo, licitacaoId: ch.licitacao.id, edital: ch.licitacao.objeto, motivo: i.situacao }));
      const n = itens.length ? await Vin.pedir(companyId, itens, { user }) : 0;
      return { ok: true, texto: n ? `${n} documento(s) pedido(s) por e-mail.` : 'Nada a pedir: os documentos deste edital estão em dia.', link: `/time/vinicius/documentos#edital-${lid}` };
    }
    default: return { ok: false, texto: 'Ação desconhecida.' };
  }
}

/** Confirmar ou cancelar um pedido. Só quem pediu decide. Retorna a ação atualizada. */
async function decidir(companyId, user, acaoId, decisao) {
  if (!['confirmar', 'cancelar'].includes(decisao)) throw erroPublico('Decisão inválida.');
  // Trava o pedido para não rodar duas vezes (clique duplo).
  const { rows: [a] } = await db.query(
    `UPDATE sala_time_acoes SET status = CASE WHEN $4::text = 'cancelar' OR criado_em < now() - make_interval(hours => $5::int) THEN 'cancelada' ELSE 'feita' END,
            decidido_por = $3, decidido_em = now(),
            resultado = CASE WHEN $4::text = 'cancelar' THEN 'Cancelado.' WHEN criado_em < now() - make_interval(hours => $5::int) THEN 'Pedido expirado: peça de novo.' ELSE NULL END
      WHERE id = $1 AND company_id = $2 AND user_id = $3 AND status = 'pendente' RETURNING *`,
    [Number(acaoId) || 0, companyId, user.id, decisao, VALIDADE_H]);
  if (!a) throw erroPublico('Este pedido não existe ou já foi decidido.');
  if (a.status === 'feita') {
    let r;
    try { r = await executar(companyId, user, a); } catch (e) { console.error('[sala do time]', e.message); r = { ok: false, texto: 'Não consegui fazer agora. Tente de novo em instantes.' }; }
    const { rows: [b] } = await db.query('UPDATE sala_time_acoes SET status = $2, resultado = $3, link = $4 WHERE id = $1 RETURNING *', [a.id, r.ok ? 'feita' : 'erro', r.texto, r.link || null]);
    // Registro na conversa, para o time saber nas próximas perguntas o que já foi feito.
    await db.query("INSERT INTO sala_time (company_id, user_id, papel, agente, texto) VALUES ($1, $2, 'agente', $3, $4)",
      [companyId, user.id, a.agente, `${r.ok ? '✓ Feito' : '✗ Não deu certo'}: ${a.resumo}. ${r.texto}`]);
    return b;
  }
  return a;
}

// ---------------------------------------------------------------------------------------------
// Conversa
// ---------------------------------------------------------------------------------------------
async function historico(companyId, userId, limite = 60) {
  const { rows } = await db.query(
    `SELECT * FROM (SELECT id, papel, agente, texto, criado_em FROM sala_time WHERE company_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT $3) x ORDER BY id`,
    [companyId, userId, limite]);
  if (!rows.length) return rows;
  const { rows: acoes } = await db.query(
    'SELECT id, mensagem_id, agente, tipo, resumo, status, resultado, link, criado_em FROM sala_time_acoes WHERE company_id = $1 AND user_id = $2 AND mensagem_id = ANY($3::int[]) ORDER BY id',
    [companyId, userId, rows.map((r) => r.id)]);
  for (const r of rows) r.acoes = acoes.filter((a) => a.mensagem_id === r.id).map((a) => ({ ...a, expirada: a.status === 'pendente' && Date.now() - new Date(a.criado_em) > VALIDADE_H * 3600_000 }));
  return rows;
}

async function limpar(companyId, userId) {
  await db.query("UPDATE sala_time_acoes SET status = 'cancelada', resultado = 'Conversa limpa.', decidido_em = now() WHERE company_id = $1 AND user_id = $2 AND status = 'pendente'", [companyId, userId]);
  await db.query('UPDATE sala_time SET user_id = NULL WHERE company_id = $1 AND user_id = $2', [companyId, userId]);
}

function sistema(agentes, user) {
  const hoje = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'full', timeStyle: 'short' });
  const time = agentes.map((a) => `- [${a.codigo}] ${a.nome}, ${a.cargo} (${a.ativo ? 'ativo' : 'pausado'}${a.parceiro ? `; pessoa parceira: ${a.parceiro.name}` : ''}). ${corta(a.missao, 260)}`).join('\n');
  return [
    'Esta é a Sala do Time do LicitaOK, plataforma brasileira de licitações públicas. Você faz o papel de TODO o Time de Licitação da empresa, conversando com uma pessoa da equipe:',
    time,
    `Quem fala é ${user.name} (${user.role === 'admin' ? 'administrador' : 'usuário'}). Agora: ${hoje} (horário de Brasília).`,
    `COMO RESPONDER
- Cada trecho da resposta começa com o código do agente que fala, entre colchetes, no começo da linha: [gerente], [alana], [machado], [precificador], [juridico] ou [vinicius]. O Gerente do Bid recebe a pergunta; passe a palavra a quem entende do assunto (parecer = alana; riscos e estratégia = machado; preço e proposta = precificador; impugnação, recurso, defesa = juridico; documentos e certidões = vinicius; prazos, situação e próximo passo = gerente). Em geral fala um agente só; no máximo três trechos.
- Português do Brasil, curto e direto: frases simples, listas com "- ", sem tabelas nem títulos.
- Use SÓ dados das ferramentas e da conversa. Antes de falar de um edital, consulte (buscar_editais / ver_edital). Não invente números, prazos nem pareceres. Se não houver, diga que não há.
- Pergunta sobre o que o edital diz (consórcio, atestado, garantia, visita, prazo de entrega, multa...): veja o parecer em ver_edital e, se ele não responder com clareza, use consultar_documentos ANTES de dizer que não sabe. Ao responder, diga o documento e a página. Se o documento não falar do assunto, diga que procurou e não achou.
- Os dados mudam: arquivos podem ter sido enviados e pareceres refeitos depois das mensagens antigas desta conversa. Vale o que a ferramenta devolver agora, não o que foi dito antes.
- Para enviar edital, TR ou anexo que falta: página do edital (/licitacoes/ID), "Documentos do edital", botão "Enviar arquivo".
- Cite editais com link no formato [apelido ou objeto curto](/licitacoes/ID) e as telas com links do mesmo jeito (ex.: [parecer](/time/alana/parecer/ID)).
- Nota de aderência vai de 1 a 5 (5 = muito aderente ao perfil da empresa).
- ACESSO: a pessoa só pode saber dos editais acompanhados pelas empresas (CNPJs) em que está habilitada. As ferramentas já escondem os outros. Se ela citar um edital (pelo número ou id) que ver_edital disser que está SEM ACESSO, informe só qual empresa acompanha e quem é o Gestor do Bid (vêm na resposta da ferramenta) e mais nada do processo (nem situação, parecer, prazo, preço, documentos); diga que o administrador libera o acesso em Usuários.

AÇÕES
- Para fazer qualquer coisa (mudar situação, acompanhar, pedir parecer, revisão, proposta, minuta ou documentos), use propor_acao. A ação só roda quando a pessoa clicar em Confirmar no cartão que aparece abaixo da sua resposta. Nunca diga que já fez: diga o que vai acontecer ao confirmar.
- Se faltar dado para a ação (qual edital, qual situação, tipo de minuta), pergunte antes.
- Agente pausado só deixa de trabalhar sozinho; pedidos feitos aqui funcionam normalmente.
- Nada vai ao órgão sem aprovação humana: pareceres, propostas e minutas ficam como rascunho para a pessoa parceira aprovar.`,
  ].join('\n\n');
}

/** Últimas MANTER mensagens de texto, juntando as do mesmo papel (a API exige alternância). */
function mensagensEnxutas(hist, pergunta) {
  const ult = hist.slice(-MANTER).map((m) => ({
    role: m.papel === 'agente' ? 'assistant' : 'user',
    content: (m.papel === 'agente' && m.agente ? `[${m.agente}] ` : '') + String(m.texto).slice(0, CORTE),
  }));
  while (ult.length && ult[0].role !== 'user') ult.shift();
  const msgs = [];
  for (const m of ult) {
    if (msgs.length && msgs[msgs.length - 1].role === m.role) msgs[msgs.length - 1].content += `\n\n${m.content}`;
    else msgs.push({ ...m });
  }
  if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs[msgs.length - 1].content += `\n\n${pergunta}`;
  else msgs.push({ role: 'user', content: pergunta });
  return msgs;
}

/** Divide a resposta em trechos por agente: "[alana] texto" → { agente: 'alana', texto }. */
function separarFalas(texto, codigos = T.AGENTES.map((a) => a.codigo)) {
  const re = new RegExp(`^\\s*(?:\\*\\*)?\\[(${codigos.join('|')})\\](?:\\*\\*)?:?\\s*`, 'i');
  const falas = [];
  for (const linha of String(texto || '').split(/\r?\n/)) {
    const m = re.exec(linha);
    if (m) falas.push({ agente: m[1].toLowerCase(), linhas: [linha.slice(m[0].length)] });
    else if (falas.length) falas[falas.length - 1].linhas.push(linha);
    else falas.push({ agente: 'gerente', linhas: [linha] });
  }
  return falas.map((f) => ({ agente: f.agente, texto: f.linhas.join('\n').trim() })).filter((f) => f.texto);
}

const emAndamento = new Set();

async function conversar(companyId, user, texto) {
  const pergunta = String(texto || '').trim().slice(0, MAX_PERGUNTA);
  if (!pergunta) throw erroPublico('Escreva a sua pergunta.');
  if (!configurado()) throw erroPublico('A IA está desligada: falta a chave ANTHROPIC_API_KEY nos Secrets.');
  const chave = `${companyId}:${user.id}`;
  if (emAndamento.has(chave)) throw erroPublico('O time ainda está respondendo a pergunta anterior. Aguarde um instante.');
  // Contador próprio (src/ia-limite.js) que "Limpar conversa" não zera (o limite por mensagens era burlável).
  if ((await require('./ia-limite').registrar(companyId, user.id, 'sala')) > LIMITE_DIA) throw erroPublico(`Limite de ${LIMITE_DIA} perguntas por dia na Sala do Time. Tente amanhã.`);
  emAndamento.add(chave);
  try {
    const { agentes } = await T.listar(companyId);
    const hist = await historico(companyId, user.id, MANTER);
    const msgs = mensagensEnxutas(hist, pergunta);
    const A = require('./assistente');
    const ctx = { acoes: [] };
    const executores = { buscar_editais: buscarEditais, ver_edital: verEdital, consultar_documentos: require('./documentos-texto').consultar, painel_gerente: painelGerente, propor_acao: (c, u, i) => proporAcao(c, u, i, ctx) };
    let r; let final = '';
    for (let volta = 0; volta < MAX_VOLTAS; volta++) {
      try {
        r = await A.criarMensagem({
          model: modelo('sala_time'), max_tokens: 3000, system: sistema(agentes, user), tools: FERRAMENTAS, messages: msgs,
          output_config: { effort: 'low' }, cache_control: { type: 'ephemeral' },
        }, { origem: 'sala_time' });
      } catch (e) {
        throw erroPublico(A.mensagemDeErro(e) || 'Não consegui responder agora. Tente de novo em instantes.');
      }
      final = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim() || final;
      const usos = (r.content || []).filter((b) => b.type === 'tool_use');
      if (r.stop_reason !== 'tool_use' || !usos.length) break;
      msgs.push({ role: 'assistant', content: r.content });
      const resultados = [];
      for (const u of usos) {
        let out;
        try {
          const f = executores[u.name];
          out = f ? await f(companyId, user, u.input || {}) : { texto: 'Ferramenta desconhecida.', erro: true };
        } catch (e) {
          console.error('[sala do time]', u.name, e.message);
          out = { texto: 'A consulta falhou. Siga com o que tiver.', erro: true };
        }
        if (typeof out === 'string') out = { texto: out };
        resultados.push({ type: 'tool_result', tool_use_id: u.id, content: out.texto.slice(0, 30000), ...(out.erro ? { is_error: true } : {}) });
      }
      if (volta === MAX_VOLTAS - 2) resultados.push({ type: 'text', text: 'Limite de consultas desta pergunta atingido: responda agora com o que já tem.' });
      msgs.push({ role: 'user', content: resultados });
      final = '';
    }
    const falas = separarFalas(final || 'Não consegui responder agora. Tente perguntar de outro jeito.');
    await db.query("INSERT INTO sala_time (company_id, user_id, papel, texto) VALUES ($1, $2, 'pessoa', $3)", [companyId, user.id, pergunta]);
    const novas = [];
    for (const f of falas) {
      const { rows: [m] } = await db.query("INSERT INTO sala_time (company_id, user_id, papel, agente, texto) VALUES ($1, $2, 'agente', $3, $4) RETURNING id, papel, agente, texto, criado_em",
        [companyId, user.id, f.agente, f.texto]);
      novas.push(m);
    }
    const ultima = novas[novas.length - 1];
    if (ctx.acoes.length) await db.query('UPDATE sala_time_acoes SET mensagem_id = $2 WHERE id = ANY($1::int[])', [ctx.acoes, ultima.id]);
    const { rows: acoes } = ctx.acoes.length
      ? await db.query('SELECT id, mensagem_id, agente, tipo, resumo, status, resultado, link, criado_em FROM sala_time_acoes WHERE id = ANY($1::int[]) ORDER BY id', [ctx.acoes])
      : { rows: [] };
    for (const m of novas) m.acoes = m.id === ultima.id ? acoes : [];
    return novas;
  } finally {
    emAndamento.delete(chave);
  }
}

// Texto do agente para a tela: o markdown mínimo do assistente + links internos [texto](/caminho).
function formatar(texto) {
  const html = require('./assistente').formatar(texto);
  return html.replace(/\[([^\]<]{1,200})\]\((\/(?!\/)[A-Za-z0-9_\-/#?=;.&]*)\)/g, (_, t, href) => `<a href="${href}">${t}</a>`);
}

module.exports = {
  SITUACOES, FERRAMENTAS, LIMITE_DIA, MANTER, configurado, conversar, historico, limpar, decidir, executar, proporAcao,
  buscarEditais, verEdital, painelGerente, sistema, mensagensEnxutas, separarFalas, formatar,
};
