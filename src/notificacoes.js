'use strict';
// E-mails da plataforma: boas-vindas (senha temporária), pedido de Análise Inicial e lembrete de urgência.
const db = require('./db');
const email = require('./email');
const { appUrl } = require('./alertas');
const { moeda, dataHora, resumo } = require('./format');

const PRAZO_HORAS = 24; // prazo para o parecer da Análise Inicial
const { esc } = email;

async function boasVindas({ nome, email: para, senha, empresa, por, nova = false }) {
  const link = `${appUrl()}/login`;
  const assunto = nova ? 'LicitaOK: sua nova senha temporária' : `LicitaOK: seu acesso à ${empresa}`;
  const p = [
    `Olá, ${esc(nome)}!`,
    nova ? `${esc(por)} gerou uma nova senha temporária para você no LicitaOK.`
      : `${esc(por)} criou seu acesso ao LicitaOK, a plataforma de licitações da <strong>${esc(empresa)}</strong>.`,
    `Usuário: <strong>${esc(para)}</strong><br>Senha temporária: <strong style="font-family:monospace;font-size:16px">${esc(senha)}</strong>`,
    'Ela vale por 48 horas. No primeiro acesso você vai escolher uma senha nova.',
  ];
  return email.enviar({
    para, assunto, tipo: 'boas_vindas',
    html: email.html({ titulo: nova ? 'Nova senha temporária' : 'Bem-vindo ao LicitaOK', paragrafos: p, botao: { href: link, texto: 'Entrar no LicitaOK' },
      rodape: 'Se você não esperava este e-mail, ignore-o ou avise o administrador da sua empresa.' }),
    texto: `Olá, ${nome}!\nUsuário: ${para}\nSenha temporária: ${senha}\nEntre em ${link} e troque a senha no primeiro acesso (a temporária vale por 48 horas).`,
  });
}

async function dadosEdital(licitacaoId) {
  const { rows: [l] } = await db.query(
    `SELECT id, objeto, orgao_nome, municipio, uf, modalidade, valor_estimado, data_encerramento, data_abertura
       FROM licitacoes WHERE id = $1`, [licitacaoId]);
  return l;
}

function resumoEdital(l) {
  const local = [l.municipio, l.uf].filter(Boolean).join('/');
  return [
    `<strong>Objeto:</strong> ${esc(resumo(l.objeto, 500))}`,
    `<strong>Órgão:</strong> ${esc(l.orgao_nome || '—')}${local ? ` · ${esc(local)}` : ''}<br>` +
    `<strong>Modalidade:</strong> ${esc(l.modalidade || '—')} · <strong>Valor estimado:</strong> ${esc(moeda(l.valor_estimado))}<br>` +
    `<strong>Propostas até:</strong> ${esc(l.data_encerramento ? dataHora(l.data_encerramento) : '—')}`,
  ];
}

/** Convite (ou lembrete de urgência) para um membro da Análise Inicial registrar o parecer. */
async function pedidoAnalise({ analiseId, licitacaoId, para, nome, solicitante, observacao, urgente = false, criadaEm = null }) {
  const l = await dadosEdital(licitacaoId);
  if (!l) return { ok: false, status: 'erro' };
  const link = `${appUrl()}/processos/${licitacaoId}/analise#parecer`;
  const assunto = urgente
    ? `URGENTE: seu parecer da Análise Inicial está pendente (${resumo(l.objeto, 60)})`
    : `Análise Inicial: ${resumo(l.objeto, 80)}`;
  const p = [
    `Olá, ${esc(nome)}!`,
    urgente
      ? `<strong style="color:#b3261e">Seu parecer está pendente há mais de ${PRAZO_HORAS} horas.</strong> ${esc(solicitante || 'A equipe')} pediu a avaliação da Análise Inicial em ${esc(dataHora(criadaEm))} e aguarda a sua opinião para decidir se a empresa começa a trabalhar nesta oportunidade.`
      : `${esc(solicitante || 'Um colega')} pediu a avaliação da equipe de <strong>Análise Inicial</strong> para decidir se a empresa começa a trabalhar nesta oportunidade. Você tem <strong>${PRAZO_HORAS} horas</strong> para registrar sua opinião.`,
    ...(observacao ? [`<em>Observação de quem pediu:</em> ${esc(observacao)}`] : []),
    ...resumoEdital(l),
  ];
  return email.enviar({
    para, assunto, tipo: urgente ? 'analise_urgencia' : 'analise_convite',
    html: email.html({ titulo: urgente ? 'Parecer pendente: responda com urgência' : 'Pedido de Análise Inicial', paragrafos: p,
      botao: { href: link, texto: 'Abrir o edital e registrar minha opinião' },
      rodape: `Pedido nº ${analiseId}. Você recebeu este e-mail por fazer parte da equipe de Análise Inicial no LicitaOK.` }),
    texto: `${urgente ? 'URGENTE - parecer pendente há mais de 24h.\n' : ''}Pedido de Análise Inicial\nObjeto: ${resumo(l.objeto, 500)}\nÓrgão: ${l.orgao_nome || '-'}\nRegistre sua opinião: ${link}`,
  });
}

/** Envia o lembrete de urgência aos pareceres pendentes há mais de 24h (uma vez por pessoa). */
async function lembretesUrgencia({ log = () => {} } = {}) {
  const { rows } = await db.query(
    `SELECT p.id, p.analise_id, a.licitacao_id, a.criado_em, a.observacao, u.email, u.name, s.name AS solicitante
       FROM analise_pareceres p
       JOIN analises a ON a.id = p.analise_id
       JOIN users u ON u.id = p.user_id AND u.active
       LEFT JOIN users s ON s.id = a.solicitante_id
      WHERE p.respondido_em IS NULL AND p.urgencia_enviada_em IS NULL AND a.encerrada_em IS NULL
        AND coalesce(p.convite_enviado_em, a.criado_em) < now() - make_interval(hours => $1)
      LIMIT 200`, [PRAZO_HORAS]);
  for (const r of rows) {
    await pedidoAnalise({ analiseId: r.analise_id, licitacaoId: r.licitacao_id, para: r.email, nome: r.name,
      solicitante: r.solicitante, observacao: r.observacao, urgente: true, criadaEm: r.criado_em });
    await db.query('UPDATE analise_pareceres SET urgencia_enviada_em = now() WHERE id = $1', [r.id]);
  }
  if (rows.length) log(`[analise] ${rows.length} lembrete(s) de urgência enviado(s)`);
  return rows.length;
}

function iniciarLembretes() {
  const tick = () => lembretesUrgencia({ log: console.log }).catch((e) => console.error('[analise]', e.message));
  setTimeout(tick, 60_000);
  setInterval(tick, 15 * 60_000); // a cada 15 minutos
}

module.exports = { boasVindas, pedidoAnalise, lembretesUrgencia, iniciarLembretes, PRAZO_HORAS };
