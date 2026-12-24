'use strict';
/**
 * Agente Gerente do Bid (Time de Licitação): coordena cada edital acompanhado.
 *
 * Junta, por edital, o prazo, a etapa do fluxo e o que cada agente já entregou (parecer da Alana, revisão do
 * Machado, documentos do Vinicius, proposta do Precificador, minutas do Jurídico) e aponta o próximo passo e
 * quem precisa agir. Uma vez por dia (depois das 8h) manda a cada Gestor do Bid o resumo dos editais dele.
 * São só regras sobre dados que já existem: não chama a IA e não gasta créditos.
 *
 *   GERENTE_INTERVALO_MIN  minutos entre conferências do e-mail diário (padrão 60; 0 desliga)
 */
const db = require('./db');
const T = require('./time-licitacao');

const URGENTE_DIAS = 3;
const DIA = 86_400_000;

/** Próximo passo e alertas de um edital (regras puras, sem banco). */
function situacao(r, agora = new Date()) {
  const id = r.licitacao_id;
  const prazo = r.data_encerramento ? new Date(r.data_encerramento) : null;
  const dias = prazo ? Math.ceil((prazo - agora) / DIA) : null;
  const encerrado = prazo && prazo < agora;
  const passo = (texto, quem, href) => ({ texto, quem, href });
  const alertas = [];
  if (encerrado) alertas.push({ nivel: 'danger', texto: 'Prazo de propostas encerrado: registre o resultado.' });
  else if (dias !== null && dias <= URGENTE_DIAS) alertas.push({ nivel: 'danger', texto: dias <= 0 ? 'Propostas encerram hoje.' : `Faltam ${dias} dia(s) para o fim das propostas.` });
  if (r.docs_faltando > 0) alertas.push({ nivel: 'warn', texto: `${r.docs_faltando} documento(s) de habilitação faltando ou vencido(s).` });
  if (r.parecer_veredito === 'nao') alertas.push({ nivel: 'warn', texto: 'O parecer recomenda não participar.' });
  if (r.mac_risco === 'alta') alertas.push({ nivel: 'warn', texto: 'O Machado viu risco alto.' });
  if (!r.gerente) alertas.push({ nivel: 'warn', texto: 'Sem Gestor do Bid definido.' });

  let proximo;
  if (encerrado) proximo = passo('Registrar o resultado do pregão (ganhou ou perdeu)', 'Gestor do Bid', `/licitacoes/${id}#acompanhar`);
  else if (!r.parecer_status || r.parecer_status === 'erro') proximo = passo('Gerar o parecer do edital', 'Agente Alana', `/processos/${id}#parecer`);
  else if (r.parecer_status === 'gerando') proximo = passo('Aguardar o parecer (1 a 3 minutos)', 'Agente Alana', `/processos/${id}#parecer`);
  else if (!r.mac_status || r.mac_status === 'erro') proximo = passo('Pedir a revisão de riscos e estratégia', 'Agente Machado', `/time/alana/parecer/${id}`);
  else if (r.mac_status === 'gerando') proximo = passo('Aguardar a revisão do Machado', 'Agente Machado', `/time/machado/revisao/${id}`);
  else if (r.mac_revisao !== 'aprovado') proximo = passo('Aprovar a revisão do Machado', r.parceiro_machado || 'parceiro do Machado', `/time/machado/revisao/${id}`);
  else if (!r.pre_status || r.pre_status === 'erro') proximo = passo('Pedir a planilha de preços e a proposta', 'Agente Precificador', `/time/machado/revisao/${id}`);
  else if (r.pre_status === 'gerando') proximo = passo('Aguardar a proposta do Precificador', 'Agente Precificador', `/time/precificador/proposta/${id}`);
  else if (r.pre_revisao !== 'aprovado') proximo = passo('Aprovar a proposta comercial', r.gerente || 'Gestor do Bid', `/time/precificador/proposta/${id}`);
  else if (!r.pre_aplicado) proximo = passo('Levar os preços para a etapa Precificação', r.gerente || 'Gestor do Bid', `/time/precificador/proposta/${id}`);
  else if (r.docs_faltando > 0) proximo = passo('Providenciar os documentos que faltam', 'Agente Vinicius', `/time/vinicius/documentos#edital-${id}`);
  else proximo = passo(prazo ? `Enviar a proposta no portal até ${prazo.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' })}` : 'Enviar a proposta no portal', r.gerente || 'Gestor do Bid', `/processos/${id}`);

  const etapas = [
    { ag: 'Alana', ok: r.parecer_status === 'pronto', texto: r.parecer_status === 'pronto' ? 'parecer pronto' : r.parecer_status === 'gerando' ? 'lendo' : 'sem parecer' },
    { ag: 'Machado', ok: r.mac_revisao === 'aprovado', texto: r.mac_revisao === 'aprovado' ? 'aprovada' : r.mac_status === 'pronto' ? 'aguardando' : r.mac_status === 'gerando' ? 'revisando' : 'sem revisão' },
    { ag: 'Vinicius', ok: r.docs_faltando === 0 && r.parecer_status === 'pronto', texto: r.parecer_status !== 'pronto' ? 'aguarda parecer' : r.docs_faltando ? `${r.docs_faltando} faltando` : 'documentos ok' },
    { ag: 'Precificador', ok: r.pre_revisao === 'aprovado', texto: r.pre_revisao === 'aprovado' ? (r.pre_aplicado ? 'no fluxo' : 'aprovada') : r.pre_status === 'pronto' ? 'aguardando' : r.pre_status === 'gerando' ? 'precificando' : 'sem proposta' },
    { ag: 'Jurídico', ok: r.n_minutas > 0, texto: r.n_minutas ? `${r.n_minutas} minuta(s)` : 'nada ainda' },
  ];
  return { proximo, alertas, etapas, dias, encerrado, urgente: !encerrado && dias !== null && dias <= URGENTE_DIAS };
}

/** Editais acompanhados em andamento, com o que cada agente entregou e o próximo passo. */
async function painel(companyId, { gerenteId = null, licitacaoId = null, agora = new Date() } = {}) {
  const valores = [companyId];
  if (gerenteId) valores.push(gerenteId);
  if (licitacaoId) valores.push(licitacaoId); // um edital só (Sala do Time), em qualquer situação
  const { rows } = await db.query(
    `SELECT f.licitacao_id, f.status, f.apelido, f.gerente_id, f.cnpj_id, g.name AS gerente, g.email AS gerente_email,
            l.objeto, l.orgao_nome, l.uf, l.data_abertura, l.data_encerramento, l.valor_estimado,
            p.status AS parecer_status, p.conteudo->>'veredito' AS parecer_veredito, p.conteudo AS parecer_conteudo,
            r.status AS mac_status, r.revisao AS mac_revisao, r.conteudo->>'risco_geral' AS mac_risco,
            pr.status AS pre_status, pr.revisao AS pre_revisao, pr.aplicado_em IS NOT NULL AS pre_aplicado,
            (SELECT count(*) FROM minutas_juridico m WHERE m.company_id = f.company_id AND m.licitacao_id = f.licitacao_id)::int AS n_minutas,
            (SELECT min(e.etapa) FILTER (WHERE e.status = 'andamento') FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id) AS etapa_andamento,
            (SELECT min(e.etapa) FILTER (WHERE e.status = 'pendente') FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id) AS etapa_pendente,
            (SELECT nullif(count(*) FILTER (WHERE e.status <> 'nao_aplica'), 0) FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id)::int AS total_etapas
       FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
       LEFT JOIN users g ON g.id = f.gerente_id
       LEFT JOIN pareceres_ia p ON p.company_id = f.company_id AND p.licitacao_id = f.licitacao_id
       LEFT JOIN revisoes_machado r ON r.company_id = f.company_id AND r.licitacao_id = f.licitacao_id
       LEFT JOIN propostas_precificador pr ON pr.company_id = f.company_id AND pr.licitacao_id = f.licitacao_id
      WHERE f.company_id = $1 AND ${licitacaoId ? `f.licitacao_id = $${valores.length}` : "f.status NOT IN ('ganhou', 'perdeu', 'descartada')"} ${gerenteId ? 'AND f.gerente_id = $2' : ''}
      ORDER BY l.data_encerramento ASC NULLS LAST LIMIT 200`, valores);
  if (!rows.length) return [];
  const Vin = require('./agente-vinicius');
  const { etapaAtual } = require('./processo');
  const { agente: mac } = await T.obter(companyId, 'machado');
  const cofre = await Vin.cofre(companyId);
  for (const r of rows) {
    // P6: usa os dados já trazidos na consulta acima (cnpj_id, parecer_conteudo) + o cofre, sem uma consulta por edital.
    const ck = r.parecer_status === 'pronto'
      ? Vin.itensDoChecklist({ cnpj_id: r.cnpj_id, conteudo: r.parecer_conteudo }, cofre, r.data_abertura || r.data_encerramento)
      : null;
    r.docs_faltando = ck ? ck.itens.filter((i) => i.situacao !== 'ok').length : 0;
    r.parceiro_machado = mac && mac.parceiro ? mac.parceiro.name : null;
    r.etapa = etapaAtual(r);
    Object.assign(r, situacao(r, agora));
  }
  return rows;
}

async function numeros(companyId) {
  const lista = await painel(companyId);
  return {
    andamento: lista.length,
    urgentes: lista.filter((r) => r.urgente || r.encerrado).length,
    sem_gerente: lista.filter((r) => !r.gerente_id).length,
  };
}

/** E-mail diário a cada Gestor do Bid (editais sem gestor vão ao administrador). */
async function rotinaEmpresa(companyId, { agora = new Date() } = {}) {
  const hora = Number(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23' }).format(agora));
  if (hora < 8) return { emails: 0, motivo: 'antes das 8h' };
  const { agente } = await T.obter(companyId, 'gerente');
  if (!agente || !agente.ativo) return { emails: 0, motivo: 'pausado' };
  const { rows: [a] } = await db.query("SELECT aviso_em FROM agentes_time WHERE company_id = $1 AND codigo = 'gerente'", [companyId]);
  if (a && a.aviso_em && agora - new Date(a.aviso_em) < 20 * 3600_000) return { emails: 0, motivo: 'já enviou hoje' };
  await db.query("UPDATE agentes_time SET aviso_em = now() WHERE company_id = $1 AND codigo = 'gerente'", [companyId]);
  const lista = await painel(companyId, { agora });
  const { rows: [adm] } = await db.query("SELECT id, name, email FROM users WHERE company_id = $1 AND role = 'admin' AND active ORDER BY id LIMIT 1", [companyId]);
  const porPessoa = new Map();
  for (const r of lista) {
    const para = r.gerente_id ? { id: r.gerente_id, name: r.gerente, email: r.gerente_email } : adm;
    if (!para || !para.email) continue;
    if (!porPessoa.has(para.email)) porPessoa.set(para.email, { para, itens: [] });
    porPessoa.get(para.email).itens.push(r);
  }
  const email = require('./email');
  const { appUrl } = require('./compartilhar');
  const { esc } = email;
  let emails = 0;
  for (const { para, itens } of porPessoa.values()) {
    const urg = itens.filter((r) => r.urgente || r.encerrado).length;
    await email.enviar({
      para: para.email,
      assunto: `LicitaOK: ${itens.length} edital(is) no seu bid${urg ? `, ${urg} perto do prazo` : ''}`,
      tipo: 'gerente_resumo',
      html: email.html({
        titulo: 'Resumo do Gerente do Bid',
        paragrafos: [
          `Olá, ${esc(para.name)}!`,
          'Este é o próximo passo de cada edital que você acompanha:',
          `<ul style="padding-left:18px;margin:0">${itens.slice(0, 25).map((r) => `<li style="margin-bottom:8px"><b>${esc(String(r.apelido || r.objeto || '').slice(0, 140))}</b> <span style="color:#66706a">(${esc(r.orgao_nome || '')})</span><br>${r.alertas.filter((x) => x.nivel === 'danger').map((x) => `<span style="color:#b42318">${esc(x.texto)}</span> `).join('')}Próximo passo: ${esc(r.proximo.texto)} <span style="color:#66706a">· ${esc(r.proximo.quem)}</span></li>`).join('')}</ul>`,
        ],
        botao: { texto: 'Abrir o painel do bid', href: `${appUrl()}/time/gerente/painel` },
      }),
    });
    emails += 1;
  }
  return { emails };
}

let rodando = false;
async function rodada() {
  if (rodando) return;
  rodando = true;
  try {
    const { rows } = await db.query("SELECT company_id AS id FROM agentes_time WHERE codigo = 'gerente' AND ativo");
    for (const { id } of rows) {
      try { await rotinaEmpresa(id); } catch (e) { console.error(`[gerente] empresa ${id}:`, e.message); }
    }
  } finally { rodando = false; }
}

function iniciar() {
  const min = (() => { const n = parseInt(process.env.GERENTE_INTERVALO_MIN, 10); return Number.isNaN(n) ? 60 : n; })();
  if (!min) return;
  setInterval(() => { rodada().catch((e) => console.error('[gerente]', e.message)); }, min * 60_000).unref();
}

module.exports = { situacao, painel, numeros, rotinaEmpresa, rodada, iniciar };
