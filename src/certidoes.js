'use strict';
/**
 * Certidões da empresa (menu Documentos): nome, descrição, vencimento, CNPJ e emissão automática (sim/não).
 *
 * - Ficam em documentos_empresa, o mesmo cofre do Agente Vinicius: o que é cadastrado aqui vale no checklist dos editais.
 * - Emissão automática = "sim": a empresa já tem quem emita sozinho (contador, robô, serviço); o sistema não pede renovação.
 * - Emissão automática = "não": X dias antes do vencimento (configuração da empresa) a pessoa responsável recebe um e-mail
 *   pedindo a renovação, repetido a cada REPETIR_DIAS dias até a versão nova ser cadastrada. Não depende do Vinicius ativo.
 */
const db = require('./db');
const V = require('./agente-vinicius');

const CODIGOS = ['cnd_federal', 'fgts', 'cndt', 'estadual', 'municipal', 'falencia', 'outra_certidao'];
const TIPOS = CODIGOS.map((c) => V.POR_TIPO.get(c));
const REPETIR_DIAS = 7;
const MAX_DIAS_ANTES = 180;
const HOJE = "(now() AT TIME ZONE 'America/Sao_Paulo')::date";
const publico = (msg) => Object.assign(new Error(msg), { publico: true });
const txt = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;
const dataValida = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));
const nomeDe = (d) => d.titulo || V.POR_TIPO.get(d.tipo).nome;

async function config(companyId) {
  const { rows: [c] } = await db.query(
    `SELECT certidoes_dias_antes AS dias_antes, certidoes_responsavel_nome AS nome, certidoes_responsavel_email AS email
       FROM companies WHERE id = $1`, [companyId]);
  return c;
}

async function salvarConfig(companyId, { dias_antes: dias, nome, email }) {
  const n = Number(dias);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DIAS_ANTES) throw publico(`Informe de 1 a ${MAX_DIAS_ANTES} dias de antecedência.`);
  const nm = txt(nome, 120);
  const em = txt(email, 200);
  if (!nm !== !em) throw publico('Informe o nome e o e-mail da pessoa responsável (ou deixe os dois em branco).');
  if (em && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(em)) throw publico('E-mail inválido.');
  await db.query('UPDATE companies SET certidoes_dias_antes = $2, certidoes_responsavel_nome = $3, certidoes_responsavel_email = $4 WHERE id = $1',
    [companyId, n, nm, em]);
}

/** Certidões ativas, da que vence primeiro para a última. situacao: vencida | renovar | em_dia | sem_validade. */
async function listar(companyId) {
  const { rows } = await db.query(
    `SELECT d.id, d.cnpj_id, d.tipo, d.titulo, d.descricao, d.validade::text AS validade, d.validade - ${HOJE} AS dias, d.emissao_automatica,
            d.nome_arquivo, d.tamanho, d.renovacao_pedida_em, d.renovacao_pedida_para, d.criado_em, u.name AS autor,
            e.cnpj, e.razao_social, c.certidoes_dias_antes AS dias_antes
       FROM documentos_empresa d JOIN empresa_cnpjs e ON e.id = d.cnpj_id JOIN companies c ON c.id = d.company_id
       LEFT JOIN users u ON u.id = d.enviado_por
      WHERE d.company_id = $1 AND d.ativo AND d.tipo = ANY($2) ORDER BY d.validade NULLS FIRST, d.id`, [companyId, CODIGOS]);
  return rows.map((d) => ({ ...d, nome: nomeDe(d),
    situacao: d.dias === null ? 'sem_validade' : d.dias < 0 ? 'vencida' : d.dias <= d.dias_antes ? 'renovar' : 'em_dia' }));
}

async function obter(companyId, id) {
  const { rows: [d] } = await db.query(
    'SELECT id, cnpj_id, tipo, titulo, descricao, validade::text AS validade, emissao_automatica FROM documentos_empresa WHERE id = $1 AND company_id = $2 AND ativo AND tipo = ANY($3)',
    [Number(id) || 0, companyId, CODIGOS]);
  return d || null;
}

function conferir({ tipo, nome, validade }) {
  if (!CODIGOS.includes(tipo)) throw publico('Escolha o tipo da certidão.');
  if (tipo === 'outra_certidao' && !txt(nome, 200)) throw publico('Escreva o nome da certidão.');
  if (!dataValida(validade)) throw publico('Informe o vencimento da certidão.');
}

/** Cadastra uma certidão (o arquivo é opcional). Tipo padrão já cadastrado no CNPJ: a nova substitui a anterior, que fica arquivada. */
async function criar(companyId, dados, user) {
  conferir(dados);
  return V.guardar(companyId, { cnpjId: dados.cnpjId, tipo: dados.tipo, titulo: txt(dados.nome, 200), descricao: txt(dados.descricao, 1000),
    validade: dados.validade, automatica: !!dados.automatica, arquivo: dados.arquivo || null, semArquivo: true }, user);
}

async function editar(companyId, id, dados) {
  const d = await obter(companyId, id);
  if (!d) return false;
  conferir({ ...dados, tipo: d.tipo });
  // Vencimento novo zera o pedido já feito: a contagem recomeça para a nova data.
  await db.query(
    `UPDATE documentos_empresa SET titulo = $3, descricao = $4, emissao_automatica = $6,
            renovacao_pedida_em = CASE WHEN validade IS DISTINCT FROM $5::date THEN NULL ELSE renovacao_pedida_em END,
            renovacao_pedida_para = CASE WHEN validade IS DISTINCT FROM $5::date THEN NULL ELSE renovacao_pedida_para END,
            validade = $5::date
      WHERE id = $1 AND company_id = $2`, [d.id, companyId, txt(dados.nome, 200), txt(dados.descricao, 1000), dados.validade, !!dados.automatica]);
  return true;
}

/** Versão nova (vencimento e, se houver, arquivo); a anterior fica arquivada. */
async function renovar(companyId, id, { validade, arquivo }, user) {
  const d = await obter(companyId, id);
  if (!d) return null;
  conferir({ tipo: d.tipo, nome: d.titulo, validade });
  return V.guardar(companyId, { cnpjId: d.cnpj_id, tipo: d.tipo, titulo: d.titulo, descricao: d.descricao, validade,
    automatica: d.emissao_automatica, arquivo: arquivo || null, semArquivo: true, substitui: d.id }, user);
}

/**
 * Pede a renovação por e-mail à pessoa responsável. Sem `id`: tudo que não tem emissão automática, vence dentro do prazo (ou
 * já venceu) e não foi pedido nos últimos REPETIR_DIAS dias. Com `id`: só aquela certidão, pedida agora por alguém.
 * A marcação vem antes do envio (UPDATE ... RETURNING): duas rodadas ao mesmo tempo não mandam o mesmo pedido.
 */
async function pedirRenovacao(companyId, { id = null, user = null } = {}) {
  const conf = await config(companyId);
  if (!conf || !conf.email) return { pedidos: 0, motivo: 'sem_responsavel' };
  const { rows: antes } = id ? await db.query('SELECT renovacao_pedida_em, renovacao_pedida_para FROM documentos_empresa WHERE id = $1', [id]) : { rows: [] };
  const { rows } = await db.query(
    `UPDATE documentos_empresa d SET renovacao_pedida_em = now(), renovacao_pedida_para = $3
       FROM empresa_cnpjs e
      WHERE e.id = d.cnpj_id AND d.company_id = $1 AND d.ativo AND d.tipo = ANY($2)
        AND CASE WHEN $4::int IS NOT NULL THEN d.id = $4::int
                 ELSE NOT d.emissao_automatica AND d.validade - ${HOJE} <= $5::int
                      AND (d.renovacao_pedida_em IS NULL OR d.renovacao_pedida_em < now() - make_interval(days => ${REPETIR_DIAS})) END
      RETURNING d.id, d.tipo, d.titulo, d.descricao, d.validade::text AS validade, d.validade - ${HOJE} AS dias, e.cnpj, e.razao_social`,
    [companyId, CODIGOS, conf.email, id, conf.dias_antes]);
  if (!rows.length) return { pedidos: 0, motivo: 'nada' };
  rows.sort((a, b) => a.dias - b.dias);
  const r = await enviarPedido(companyId, conf, rows, user);
  if (r && r.ok) return { pedidos: rows.length, para: conf };
  // Não saiu: volta a marcação do pedido feito por alguém; na rotina, tenta de novo no dia seguinte.
  if (id) await db.query('UPDATE documentos_empresa SET renovacao_pedida_em = $2, renovacao_pedida_para = $3 WHERE id = $1', [id, antes[0].renovacao_pedida_em, antes[0].renovacao_pedida_para]);
  else await db.query(`UPDATE documentos_empresa SET renovacao_pedida_em = now() - make_interval(days => ${REPETIR_DIAS - 1}), renovacao_pedida_para = NULL WHERE id = ANY($1)`, [rows.map((x) => x.id)]);
  return { pedidos: 0, motivo: 'email', status: r && r.status };
}

const nDias = (n) => (n === 1 ? '1 dia' : `${n} dias`);
const quando = (dias) => (dias === null ? '' : dias < 0 ? `venceu há ${nDias(-dias)}` : dias === 0 ? 'vence hoje' : `vence em ${nDias(dias)}`);

async function enviarPedido(companyId, conf, lista, user) {
  const email = require('./email');
  const { esc } = email;
  const { formatarCnpj } = require('./perfil');
  const { dataSimples } = require('./format');
  const { rows: [emp] } = await db.query(
    `SELECT c.name, u.name AS adm_nome, u.email AS adm_email FROM companies c
       LEFT JOIN users u ON u.company_id = c.id AND u.role = 'admin' AND u.active WHERE c.id = $1 ORDER BY u.id LIMIT 1`, [companyId]);
  const contato = user && user.email ? { nome: user.name, email: user.email } : { nome: emp.adm_nome, email: emp.adm_email };
  const um = lista.length === 1;
  return email.enviar({
    para: conf.email,
    assunto: um ? `Renovar certidão: ${nomeDe(lista[0])} (${quando(lista[0].dias)})` : `${lista.length} certidões da ${emp.name} para renovar`,
    tipo: 'certidao_renovacao',
    html: email.html({
      titulo: um ? 'Certidão para renovar' : 'Certidões para renovar',
      paragrafos: [
        `Olá, ${esc(conf.nome)}!`,
        `Você é a pessoa responsável pela emissão das certidões da ${esc(emp.name)}. ${um ? 'Esta certidão precisa' : 'Estas certidões precisam'} de renovação:`,
        `<ul style="padding-left:18px;margin:0">${lista.map((d) => `<li style="margin-bottom:8px"><b>${esc(nomeDe(d))}</b> ${esc(quando(d.dias))}${d.validade ? ` (${dataSimples(d.validade)})` : ''}<br>CNPJ ${esc(formatarCnpj(d.cnpj))}${d.razao_social ? ` · ${esc(d.razao_social)}` : ''}${d.descricao ? `<br><span style="color:#66706a">${esc(d.descricao)}</span>` : ''}</li>`).join('')}</ul>`,
        `Depois de emitir, cadastre a versão nova no LicitaOK, em Documentos › Certidões.${contato.email ? ` Se você não usa o LicitaOK, envie a certidão para ${esc(contato.nome)} (${esc(contato.email)}).` : ''}`,
      ],
      botao: { texto: 'Abrir as certidões', href: `${require('./compartilhar').appUrl()}/documentos/certidoes` },
      rodape: `O pedido se repete a cada ${REPETIR_DIAS} dias até a renovação ser cadastrada.`,
    }),
  });
}

/** Rotina: roda de hora em hora e só envia a partir das 8h de Brasília. */
async function rodada({ agora = new Date() } = {}) {
  const hora = Number(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23' }).format(agora));
  if (hora < 8) return 0;
  const { rows } = await db.query('SELECT id FROM companies WHERE certidoes_responsavel_email IS NOT NULL');
  let n = 0;
  for (const { id } of rows) {
    try {
      const r = await pedirRenovacao(id);
      n += r.pedidos;
      if (r.pedidos) console.log(`[certidoes] empresa ${id}: renovação de ${r.pedidos} certidão(ões) pedida`);
    } catch (e) { console.error(`[certidoes] empresa ${id}:`, e.message); }
  }
  return n;
}

function iniciar() {
  setInterval(() => { rodada().catch((e) => console.error('[certidoes]', e.message)); }, 60 * 60_000).unref();
  setTimeout(() => { rodada().catch((e) => console.error('[certidoes]', e.message)); }, 3 * 60_000).unref();
}

module.exports = { TIPOS, CODIGOS, REPETIR_DIAS, MAX_DIAS_ANTES, config, salvarConfig, listar, obter, criar, editar, renovar, pedirRenovacao, rodada, iniciar, quando };
