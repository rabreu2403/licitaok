'use strict';
/**
 * Alertas por WhatsApp: avisa cada usuário (com WhatsApp cadastrado e alertas ligados) sobre
 * NOVAS oportunidades com aderência >= nota mínima do usuário (padrão 4), ainda abertas,
 * com o link para abrir a oportunidade no aplicativo. Cada oportunidade é enviada uma única vez por usuário.
 */
const db = require('./db');
const config = require('./config');
const whatsapp = require('./whatsapp');
const { moeda, dataHora, resumo } = require('./format');
const { formatarCnpj } = require('./perfil');

const MAX_POR_USUARIO = 10; // por rodada; o excedente vai num resumo com link para a lista

const { appUrl, url: compartilharUrl } = require('./compartilhar');
const { modalidadesDoPerfilSql } = require('./busca');

function montarMensagem(o) {
  const link = `${appUrl()}/licitacoes/${o.id}`;
  const empresa = o.razao_social || formatarCnpj(o.cnpj);
  const local = [o.municipio, o.uf].filter(Boolean).join('/');
  const prazo = o.data_encerramento ? `Propostas até ${dataHora(o.data_encerramento)}` : '';
  const nota = o.especial ? '5+ ⭐' : `${o.nota}/5`;
  const texto = [
    `🔔 *LicitaOK* · Nova oportunidade · aderência *${nota}*`,
    `Para: ${empresa}`,
    '',
    resumo(o.objeto, 300),
    '',
    [o.orgao_nome, local].filter(Boolean).join(' · '),
    `Valor estimado: ${moeda(o.valor_estimado)}`,
    prazo,
    '',
    `Abrir no app: ${link}`,
    `Link para compartilhar: ${compartilharUrl(o)}`,
  ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
  return {
    texto,
    params: [nota, empresa, resumo(o.objeto, 300), [o.orgao_nome, local, prazo].filter(Boolean).join(' · '), link],
  };
}

async function enviarAlertas({ log = console.log } = {}) {
  // B1: sem WhatsApp conectado o canal é só "log" (escreve no console, não envia). Não iterar nem marcar nada:
  // senão cada alerta é gravado como 'enviado' e, por causa do NOT EXISTS, nunca mais é tentado quando o
  // WhatsApp voltar. Melhor não enviar nesta rodada e deixar a próxima (já conectado) cuidar.
  if (whatsapp.provedor() === 'log') { log('[alertas] WhatsApp não conectado; nenhum alerta enviado nesta rodada'); return 0; }
  let { rows: usuarios } = await db.query(
    `SELECT u.id, u.company_id, u.whatsapp, u.alerta_nota_minima, u.whatsapp_desde, c.plano FROM users u
       JOIN companies c ON c.id = u.company_id
      WHERE u.active AND u.alerta_whatsapp AND u.whatsapp IS NOT NULL AND u.whatsapp <> ''`);
  // O plano Grátis não tem alerta por WhatsApp.
  usuarios = usuarios.filter((u) => require('./planos').temAlertaWhatsapp(u.plano));
  let enviados = 0;
  for (const u of usuarios) {
    // Melhor nota da oportunidade entre os CNPJs da empresa; só editais que entraram depois que o usuário ligou o alerta.
    const { rows } = await db.query(
      `SELECT DISTINCT ON (l.id) l.id, l.objeto, l.orgao_nome, l.uf, l.municipio, l.valor_estimado, l.data_encerramento,
              a.nota, (cardinality(a.especiais) > 0 AND NOT a.verificar) AS especial, e.cnpj, e.razao_social
         FROM aderencias a
         JOIN licitacoes l ON l.id = a.licitacao_id
         JOIN empresa_cnpjs e ON e.id = a.cnpj_id
        WHERE a.company_id = $1 AND a.nota >= $2 AND NOT l.oculta AND ${modalidadesDoPerfilSql('$1')}
          AND l.created_at >= coalesce($3, now() - interval '1 day')
          AND (l.data_encerramento IS NULL OR l.data_encerramento > now())
          AND NOT EXISTS (SELECT 1 FROM notificacoes n WHERE n.user_id = $4 AND n.licitacao_id = l.id AND n.canal = 'whatsapp')
        ORDER BY l.id, (cardinality(a.especiais) > 0 AND NOT a.verificar) DESC, a.nota DESC`,
      [u.company_id, u.alerta_nota_minima || 4, u.whatsapp_desde, u.id]);
    rows.sort((a, b) => (b.especial - a.especial) || b.nota - a.nota || (a.data_encerramento || 0) - (b.data_encerramento || 0));
    const agora = rows.slice(0, MAX_POR_USUARIO);
    for (const o of agora) {
      let status = 'enviado';
      let erro = null;
      try { await whatsapp.enviar(u.whatsapp, montarMensagem(o)); enviados++; } catch (e) { status = 'erro'; erro = String(e.message).slice(0, 500); }
      await db.query(
        `INSERT INTO notificacoes (user_id, licitacao_id, nota, status, erro) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, licitacao_id, canal) DO NOTHING`, [u.id, o.id, o.nota, status, erro]);
    }
    const resto = rows.slice(MAX_POR_USUARIO);
    if (resto.length) {
      const texto = `🔔 *LicitaOK* · Mais ${resto.length} oportunidade(s) com aderência ${u.alerta_nota_minima}+ para sua empresa.\nVer todas: ${appUrl()}/licitacoes?compat=1&aderencia_min=${u.alerta_nota_minima}&abertas=1&ordem=aderencia`;
      const link = `${appUrl()}/licitacoes?compat=1&aderencia_min=${u.alerta_nota_minima}&abertas=1&ordem=aderencia`;
      try { await whatsapp.enviar(u.whatsapp, { texto, params: [`${u.alerta_nota_minima}+`, 'sua empresa', `Mais ${resto.length} oportunidade(s) compatíveis`, 'Veja a lista completa no app', link] }); } catch (e) { log(`[alertas] resumo falhou: ${e.message}`); }
      for (const o of resto) {
        await db.query(`INSERT INTO notificacoes (user_id, licitacao_id, nota, status) VALUES ($1, $2, $3, 'resumo')
                        ON CONFLICT (user_id, licitacao_id, canal) DO NOTHING`, [u.id, o.id, o.nota]);
      }
    }
  }
  log(`[alertas] ${enviados} alerta(s) enviados por WhatsApp (${whatsapp.provedor()})`);
  return enviados;
}

module.exports = { enviarAlertas, montarMensagem, appUrl };
