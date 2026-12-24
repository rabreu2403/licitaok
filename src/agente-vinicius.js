'use strict';
/**
 * Agente Vinicius (Time de Licitação): cuida da documentação padrão de edital da empresa.
 *
 * - Cofre por CNPJ (documentos_empresa): contrato social, cartão CNPJ, certidões (federal, FGTS, trabalhista,
 *   estadual, municipal, falência), balanço, atestados, registro em conselho, SICAF. Cada documento tem validade;
 *   uma versão nova arquiva a anterior (nada é apagado).
 * - Para cada edital acompanhado, cruza as exigências do parecer de IA com o cofre e mostra o que falta,
 *   vence antes da sessão ou está vencido.
 * - Rotina diária (a partir das 8h de Brasília, com o agente ativo): pede por e-mail, a quem cuida de cada
 *   tipo de documento, o que está vencido, vence em até 15 dias ou falta em edital acompanhado. O mesmo
 *   pedido não se repete por 7 dias.
 */
const db = require('./db');
const T = require('./time-licitacao');
const { sem } = require('./sources/text');

const TIPOS = [
  { tipo: 'contrato_social', nome: 'Contrato social ou estatuto (consolidado)', validade: false, grupo: 'juridica', re: /contrato social|estatuto social|ato constitutivo|requerimento de empresario|inscricao do ato constitutivo/ },
  { tipo: 'cartao_cnpj', nome: 'Cartão CNPJ', validade: false, grupo: 'fiscal', re: /cartao (do )?cnpj|inscricao no cnpj|cadastro nacional (de|da) pessoa/ },
  { tipo: 'cnd_federal', nome: 'Certidão conjunta federal (Receita e PGFN)', validade: true, grupo: 'fiscal', re: /fazenda nacional|receita federal|divida ativa da uniao|tributos federais|pgfn|regularidade (fiscal )?federal/ },
  { tipo: 'fgts', nome: 'Certificado de regularidade do FGTS (CRF)', validade: true, grupo: 'fiscal', re: /fgts|\bcrf\b|fundo de garantia/ },
  { tipo: 'cndt', nome: 'Certidão negativa de débitos trabalhistas (CNDT)', validade: true, grupo: 'fiscal', re: /trabalhist|\bcndt\b|justica do trabalho/ },
  { tipo: 'estadual', nome: 'Certidão da Fazenda Estadual', validade: true, grupo: 'fiscal', re: /fazenda estadual|fazenda do estado|tributos estaduais|regularidade (fiscal )?estadual|\bicms\b/ },
  { tipo: 'municipal', nome: 'Certidão da Fazenda Municipal', validade: true, grupo: 'fiscal', re: /fazenda municipal|tributos municipais|regularidade (fiscal )?municipal|\biss\b|\bissqn\b/ },
  { tipo: 'falencia', nome: 'Certidão negativa de falência e recuperação judicial', validade: true, grupo: 'economico_financeira', re: /falencia|recuperacao judicial|concordata|insolvencia/ },
  // Certidões fora da lista padrão (menu Documentos). Opcional: não aparece como "falta" quando não há nenhuma.
  { tipo: 'outra_certidao', nome: 'Outras certidões', validade: true, grupo: 'outros', varios: true, opcional: true, re: /(?!)/ },
  { tipo: 'balanco', nome: 'Balanço patrimonial e demonstrações contábeis', validade: true, grupo: 'economico_financeira', re: /balanco|demonstracoes contabeis|demonstracao contabil|indices? (de liquidez|contabe|de solvencia|de endividamento)|liquidez (geral|corrente)|patrimonio liquido|capital social minimo/ },
  { tipo: 'atestados', nome: 'Atestados de capacidade técnica', validade: false, grupo: 'tecnica', varios: true, re: /atestado|capacidade tecnica|acervo tecnico|certidao de acervo|\bcat\b/ },
  { tipo: 'registro_conselho', nome: 'Registro no conselho profissional (CREA, CRA, CRC...)', validade: true, grupo: 'tecnica', re: /\bcrea\b|\bcau\b|\bcra\b|\bcrc\b|conselho regional|conselho profissional|entidade profissional competente/ },
  { tipo: 'sicaf', nome: 'Cadastro no SICAF', validade: true, grupo: 'outros', re: /\bsicaf\b/ },
];
const POR_TIPO = new Map(TIPOS.map((t) => [t.tipo, t]));
const ehTipo = (t) => POR_TIPO.has(String(t));
const VENCENDO_DIAS = 30;
const PEDIR_VENCENDO_DIAS = 15;

const hoje = () => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })); d.setHours(0, 0, 0, 0); return d; };
const dias = (validade, ref = hoje()) => (validade ? Math.round((new Date(`${String(validade instanceof Date ? validade.toISOString() : validade).slice(0, 10)}T00:00:00`) - ref) / 86400000) : null);

/** Situação de um documento: ok | vencendo | vencido | sem_validade. */
function situacao(doc, { ate = null } = {}) {
  const t = POR_TIPO.get(doc.tipo);
  if (!t || !t.validade) return 'ok';
  if (!doc.validade) return 'sem_validade';
  const d = dias(doc.validade);
  if (d < 0) return 'vencido';
  // Vence antes da data da sessão do edital?
  if (ate && new Date(`${String(doc.validade instanceof Date ? doc.validade.toISOString() : doc.validade).slice(0, 10)}T23:59:59-03:00`) < new Date(ate)) return 'vence_antes';
  return d <= VENCENDO_DIAS ? 'vencendo' : 'ok';
}

/** Quais tipos do cofre uma lista de exigências (do parecer de IA) pede. */
function tiposExigidos(exigencias) {
  const achados = new Map();
  for (const e of exigencias || []) {
    const texto = sem(String(e.descricao || e || '').toLowerCase());
    for (const t of TIPOS) {
      if (t.re.test(texto) && !achados.has(t.tipo)) achados.set(t.tipo, { tipo: t.tipo, exigencia: String(e.descricao || e).slice(0, 300), onde: e.onde || null });
    }
  }
  return [...achados.values()];
}

async function cnpjsDaEmpresa(companyId) {
  const { rows } = await db.query('SELECT id, cnpj, razao_social FROM empresa_cnpjs WHERE company_id = $1 ORDER BY id', [companyId]);
  return rows;
}

/** Documentos ativos (sem o conteúdo) da empresa, agrupados por CNPJ e tipo. */
async function cofre(companyId) {
  const [cnpjs, { rows: docs }, { rows: resp }] = await Promise.all([
    cnpjsDaEmpresa(companyId),
    db.query(`SELECT d.id, d.cnpj_id, d.tipo, d.titulo, d.validade::text AS validade, d.emissao_automatica, d.nome_arquivo, d.tamanho, d.criado_em, u.name AS autor
                FROM documentos_empresa d LEFT JOIN users u ON u.id = d.enviado_por
               WHERE d.company_id = $1 AND d.ativo ORDER BY d.criado_em DESC`, [companyId]),
    db.query('SELECT r.tipo, r.user_id, u.name FROM documentos_responsaveis r LEFT JOIN users u ON u.id = r.user_id WHERE r.company_id = $1', [companyId]),
  ]);
  const responsaveis = new Map(resp.map((r) => [r.tipo, r]));
  const porCnpj = cnpjs.map((c) => ({
    ...c,
    tipos: TIPOS.map((t) => {
      const lista = docs.filter((d) => d.cnpj_id === c.id && d.tipo === t.tipo).map((d) => ({ ...d, situacao: situacao(d), dias: dias(d.validade) }));
      let sit = t.opcional ? 'nenhum' : 'faltando';
      if (lista.length) {
        const ordem = ['ok', 'sem_validade', 'vencendo', 'vencido'];
        const piorPrimeiro = t.opcional ? -1 : 1; // "outras" são documentos diferentes entre si: vale o pior
        sit = lista.map((d) => d.situacao).sort((a, b) => piorPrimeiro * (ordem.indexOf(a) - ordem.indexOf(b)))[0];
      }
      return { ...t, docs: lista, situacao: sit, responsavel: responsaveis.get(t.tipo) || null };
    }),
  }));
  return { cnpjs: porCnpj, responsaveis };
}

/**
 * Guarda um documento. `semArquivo`: aceita cadastro sem o arquivo (menu Documentos). `substitui`: id que a versão nova arquiva
 * (tipos que podem ter vários). Certidão nova sem descrição/emissão automática informadas herda as da anterior.
 */
async function guardar(companyId, { cnpjId, tipo, titulo, validade, arquivo, semArquivo = false, substitui = null, descricao, automatica, cliente = null, objeto = null, emitidoEm = null, termos = [] }, user) {
  if (!ehTipo(tipo)) throw Object.assign(new Error('Tipo de documento inválido.'), { publico: true });
  const { rows: [c] } = await db.query('SELECT id FROM empresa_cnpjs WHERE id = $1 AND company_id = $2', [Number(cnpjId) || 0, companyId]);
  if (!c) throw Object.assign(new Error('Escolha um CNPJ da empresa.'), { publico: true });
  const t = POR_TIPO.get(tipo);
  const val = /^\d{4}-\d{2}-\d{2}$/.test(String(validade || '')) ? validade : null;
  if (t.validade && !val) throw Object.assign(new Error('Informe a validade do documento.'), { publico: true });
  if (!arquivo && !semArquivo) throw Object.assign(new Error('Selecione o arquivo do documento.'), { publico: true });
  return db.tx(async (q) => {
    const { rows: [ant] } = t.varios ? { rows: [] } : await q.query(
      'SELECT titulo, descricao, emissao_automatica FROM documentos_empresa WHERE company_id = $1 AND cnpj_id = $2 AND tipo = $3 AND ativo ORDER BY id DESC LIMIT 1', [companyId, c.id, tipo]);
    // Tipos de um documento só (certidões, contrato...): a versão nova arquiva a anterior.
    if (!t.varios) await q.query('UPDATE documentos_empresa SET ativo = false WHERE company_id = $1 AND cnpj_id = $2 AND tipo = $3 AND ativo', [companyId, c.id, tipo]);
    else if (substitui) await q.query('UPDATE documentos_empresa SET ativo = false WHERE id = $4 AND company_id = $1 AND cnpj_id = $2 AND tipo = $3', [companyId, c.id, tipo, substitui]);
    const { rows: [d] } = await q.query(
      `INSERT INTO documentos_empresa (company_id, cnpj_id, tipo, titulo, validade, nome_arquivo, mime, tamanho, conteudo, enviado_por,
         descricao, emissao_automatica, cliente, objeto, emitido_em, termos)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [companyId, c.id, tipo, titulo ? String(titulo).slice(0, 200) : (descricao === undefined && ant ? ant.titulo : null), val,
        arquivo ? String(arquivo.nome).slice(0, 250) : '', arquivo ? arquivo.mime || null : null,
        arquivo ? arquivo.buffer.length : 0, arquivo ? arquivo.buffer : Buffer.alloc(0), user ? user.id : null,
        descricao === undefined ? (ant ? ant.descricao : null) : descricao, automatica === undefined ? !!(ant && ant.emissao_automatica) : automatica,
        cliente, objeto, emitidoEm, termos]);
    return d.id;
  });
}

async function arquivar(companyId, docId) {
  const { rowCount } = await db.query('UPDATE documentos_empresa SET ativo = false WHERE id = $1 AND company_id = $2 AND ativo', [docId, companyId]);
  return rowCount > 0;
}

async function conteudo(companyId, docId) {
  const { rows: [d] } = await db.query('SELECT nome_arquivo, mime, conteudo FROM documentos_empresa WHERE id = $1 AND company_id = $2 AND tamanho > 0', [docId, companyId]);
  return d || null;
}

async function definirResponsavel(companyId, tipo, userId) {
  if (!ehTipo(tipo)) throw new Error('Tipo de documento inválido.');
  let uid = null;
  if (userId) {
    const { rows: [u] } = await db.query('SELECT id FROM users WHERE id = $1 AND company_id = $2 AND active', [Number(userId) || 0, companyId]);
    if (!u) throw Object.assign(new Error('Escolha uma pessoa da empresa.'), { publico: true });
    uid = u.id;
  }
  await db.query(`INSERT INTO documentos_responsaveis (company_id, tipo, user_id) VALUES ($1,$2,$3)
                  ON CONFLICT (company_id, tipo) DO UPDATE SET user_id = EXCLUDED.user_id`, [companyId, tipo, uid]);
}

/** Checklist de documentos de um edital acompanhado: o que o edital pede x o que está no cofre. */
async function checklistEdital(companyId, licitacaoId, cofreJa = null) {
  const { rows: [f] } = await db.query(
    `SELECT f.cnpj_id, l.id, l.objeto, l.orgao_nome, l.numero, l.data_abertura, l.data_encerramento, p.conteudo, p.status AS parecer_status
       FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
       LEFT JOIN pareceres_ia p ON p.company_id = f.company_id AND p.licitacao_id = f.licitacao_id
      WHERE f.company_id = $1 AND f.licitacao_id = $2`, [companyId, licitacaoId]);
  if (!f) return null;
  const sessao = f.data_abertura || f.data_encerramento;
  const cofre0 = cofreJa || await cofre(companyId);
  const { cnpj, itens } = itensDoChecklist(f, cofre0, sessao);
  return { licitacao: f, cnpj, itens, semParecer: !f.conteudo, sessao };
}

// Monta os itens do checklist a partir de dados JÁ carregados (cnpj_id + conteudo do parecer) e do cofre, sem
// ir ao banco. P6: o painel do Gerente usa isto com os dados da própria consulta, em vez de uma por edital.
function itensDoChecklist({ cnpj_id, conteudo }, cofre, sessao) {
  const exigidos = conteudo ? tiposExigidos(conteudo.exigencias) : [];
  const cnpj = (cofre && cofre.cnpjs || []).find((c) => c.id === cnpj_id) || null;
  const itens = exigidos.map((e) => {
    const t = POR_TIPO.get(e.tipo);
    // Cadastro sem arquivo (tamanho 0) não serve para habilitação: continua faltando.
    const docs = cnpj ? cnpj.tipos.find((x) => x.tipo === e.tipo).docs.filter((d) => d.tamanho !== 0) : [];
    let sit = 'faltando';
    if (docs.length) {
      const s = docs.map((d) => situacao(d, { ate: sessao }));
      sit = s.includes('ok') || s.includes('vencendo') ? 'ok' : s.includes('sem_validade') ? 'sem_validade' : s.includes('vence_antes') ? 'vence_antes' : 'vencido';
    }
    return { ...e, nome: t.nome, docs, situacao: sit };
  });
  return { cnpj, itens };
}

/** Números do card do Vinicius. */
async function numeros(companyId) {
  const cof = await cofre(companyId);
  const { cnpjs } = cof;
  let vencendo = 0; let vencidos = 0; let faltando = 0;
  for (const c of cnpjs) for (const t of c.tipos) { if (t.situacao === 'vencendo') vencendo += 1; if (t.situacao === 'vencido') vencidos += 1; }
  for (const l of await editaisAcompanhados(companyId)) {
    const ch = await checklistEdital(companyId, l.licitacao_id, cof);
    if (ch) faltando += ch.itens.filter((i) => i.situacao !== 'ok').length;
  }
  return { vencendo, vencidos, faltando };
}

async function editaisAcompanhados(companyId) {
  const { rows } = await db.query(
    `SELECT f.licitacao_id FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
      WHERE f.company_id = $1 AND f.status NOT IN ('ganhou', 'perdeu', 'descartada') AND (l.data_encerramento IS NULL OR l.data_encerramento >= now())
      ORDER BY l.data_encerramento ASC NULLS LAST LIMIT 100`, [companyId]);
  return rows;
}

/** Para quem vai o pedido de um tipo: responsável do tipo, senão pessoa parceira do Vinicius, senão o administrador. */
async function destinatario(companyId, tipo) {
  const { rows: [r] } = await db.query(
    'SELECT u.id, u.name, u.email FROM documentos_responsaveis d JOIN users u ON u.id = d.user_id WHERE d.company_id = $1 AND d.tipo = $2 AND u.active', [companyId, tipo]);
  if (r) return r;
  const { agente } = await T.obter(companyId, 'vinicius');
  if (agente && agente.parceiro) return agente.parceiro;
  const { rows: [adm] } = await db.query("SELECT id, name, email FROM users WHERE company_id = $1 AND role = 'admin' AND active", [companyId]);
  return adm || null;
}

const MOTIVOS = { faltando: 'falta', vencido: 'está vencido', vencendo: 'vence em breve', vence_antes: 'vence antes da sessão', sem_validade: 'está sem validade informada' };

/**
 * Envia os pedidos (um e-mail por pessoa). `itens`: [{ cnpjId, cnpj, tipo, licitacaoId?, edital?, motivo, detalhe? }].
 * `automatico`: pula o que já foi pedido nos últimos 7 dias. Retorna quantos itens foram pedidos.
 */
async function pedir(companyId, itens, { user = null, automatico = false } = {}) {
  const email = require('./email');
  const { appUrl } = require('./compartilhar');
  const { esc } = email;
  const porPessoa = new Map();
  for (const it of itens) {
    if (!ehTipo(it.tipo)) continue;
    if (automatico) {
      const { rows: [ja] } = await db.query(
        `SELECT 1 FROM documentos_pedidos WHERE company_id = $1 AND tipo = $2 AND cnpj_id IS NOT DISTINCT FROM $3 AND licitacao_id IS NOT DISTINCT FROM $4
            AND motivo = $5 AND criado_em > now() - interval '7 days'`, [companyId, it.tipo, it.cnpjId || null, it.licitacaoId || null, it.motivo]);
      if (ja) continue;
    }
    const para = await destinatario(companyId, it.tipo);
    if (!para) continue;
    if (!porPessoa.has(para.id)) porPessoa.set(para.id, { para, itens: [] });
    porPessoa.get(para.id).itens.push(it);
  }
  const { rows: [emp] } = await db.query('SELECT name FROM companies WHERE id = $1', [companyId]);
  const { formatarCnpj } = require('./perfil');
  let n = 0;
  for (const { para, itens: lista } of porPessoa.values()) {
    for (const it of lista) {
      await db.query(`INSERT INTO documentos_pedidos (company_id, cnpj_id, tipo, licitacao_id, motivo, para_id, pedido_por) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [companyId, it.cnpjId || null, it.tipo, it.licitacaoId || null, it.motivo, para.id, user ? user.id : null]);
    }
    n += lista.length;
    await email.enviar({
      para: para.email,
      assunto: `LicitaOK: ${lista.length} documento(s) da ${emp ? emp.name : 'empresa'} para providenciar`,
      tipo: 'vinicius_pedido',
      html: email.html({
        titulo: 'Documentos para providenciar',
        paragrafos: [
          `Olá, ${esc(para.name)}!`,
          `${user ? `${esc(user.name)} pediu, pelo Agente Vinicius,` : 'O Agente Vinicius, que cuida da documentação de edital, pede'} estes documentos:`,
          `<ul style="padding-left:18px;margin:0">${lista.map((it) => `<li style="margin-bottom:6px"><b>${esc(POR_TIPO.get(it.tipo).nome)}</b> ${esc(MOTIVOS[it.motivo] || '')}${it.cnpj ? ` · CNPJ ${esc(formatarCnpj(it.cnpj))}` : ''}${it.edital ? ` · edital: ${esc(String(it.edital).slice(0, 120))}` : ''}${it.detalhe ? ` <span style="color:#66706a">(${esc(it.detalhe)})</span>` : ''}</li>`).join('')}</ul>`,
          'Quando tiver o documento, envie pelo LicitaOK, no cofre de documentos do Time de Licitação, com a validade.',
        ],
        botao: { texto: 'Abrir o cofre de documentos', href: `${appUrl()}/time/vinicius/documentos` },
      }),
    });
  }
  return n;
}

/** Rotina diária do Vinicius para uma empresa. */
async function rotinaEmpresa(companyId, { agora = new Date() } = {}) {
  const hora = Number(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23' }).format(agora));
  if (hora < 8) return { pedidos: 0, motivo: 'antes das 8h' };
  const { agente } = await T.obter(companyId, 'vinicius');
  if (!agente || !agente.ativo) return { pedidos: 0, motivo: 'pausado' };
  const { rows: [a] } = await db.query("SELECT rotina_em FROM agentes_time WHERE company_id = $1 AND codigo = 'vinicius'", [companyId]);
  if (a && a.rotina_em && agora - new Date(a.rotina_em) < 20 * 3600_000) return { pedidos: 0, motivo: 'já rodou hoje' };
  await db.query(`INSERT INTO agentes_time (company_id, codigo, rotina_em) VALUES ($1, 'vinicius', now())
                  ON CONFLICT (company_id, codigo) DO UPDATE SET rotina_em = now()`, [companyId]);
  const itens = [];
  if (agente.gatilhos.includes('documento_vencendo')) {
    const { cnpjs } = await cofre(companyId);
    // Certidões: com uma pessoa responsável configurada (menu Documentos), quem pede a renovação é src/certidoes.js.
    const Cert = require('./certidoes');
    const temResponsavel = !!((await Cert.config(companyId)) || {}).email;
    for (const c of cnpjs) {
      for (const t of c.tipos) {
        const ehCertidao = Cert.CODIGOS.includes(t.tipo);
        if (ehCertidao && temResponsavel) continue;
        for (const d of t.docs) {
          if (ehCertidao && d.emissao_automatica) continue;
          if (d.situacao === 'vencido') itens.push({ cnpjId: c.id, cnpj: c.cnpj, tipo: t.tipo, motivo: 'vencido' });
          else if (d.situacao === 'vencendo' && d.dias <= PEDIR_VENCENDO_DIAS) itens.push({ cnpjId: c.id, cnpj: c.cnpj, tipo: t.tipo, motivo: 'vencendo', detalhe: `vence em ${d.dias} dia(s)` });
        }
      }
    }
  }
  if (agente.gatilhos.includes('acompanhamento')) {
    const cof = await cofre(companyId);
    for (const l of await editaisAcompanhados(companyId)) {
      const ch = await checklistEdital(companyId, l.licitacao_id, cof);
      if (!ch || !ch.cnpj) continue;
      for (const i of ch.itens) {
        if (i.situacao === 'ok') continue;
        // Vencido e vencendo do cofre já entram acima; aqui o que é específico do edital.
        if (i.situacao === 'vencido' && agente.gatilhos.includes('documento_vencendo')) continue;
        if (i.situacao === 'vence_antes' && i.docs.some((d) => d.emissao_automatica)) continue; // renova sozinha
        itens.push({ cnpjId: ch.cnpj.id, cnpj: ch.cnpj.cnpj, tipo: i.tipo, licitacaoId: l.licitacao_id, edital: ch.licitacao.objeto, motivo: i.situacao });
      }
    }
  }
  const pedidos = itens.length ? await pedir(companyId, itens, { automatico: true }) : 0;
  return { pedidos };
}

async function rodada() {
  const { rows } = await db.query(
    `SELECT c.id FROM companies c WHERE EXISTS (SELECT 1 FROM empresa_cnpjs e WHERE e.company_id = c.id)
        AND EXISTS (SELECT 1 FROM agentes_time a WHERE a.company_id = c.id AND a.codigo = 'vinicius' AND a.ativo)`);
  for (const { id } of rows) {
    try {
      const r = await rotinaEmpresa(id);
      if (r.pedidos) console.log(`[vinicius] empresa ${id}: ${r.pedidos} documento(s) pedido(s)`);
    } catch (e) { console.error(`[vinicius] empresa ${id}:`, e.message); }
  }
}

function iniciar() {
  const min = (() => { const n = parseInt(process.env.VINICIUS_INTERVALO_MIN, 10); return Number.isNaN(n) ? 60 : n; })();
  if (!min) return;
  setInterval(() => { rodada().catch((e) => console.error('[vinicius]', e.message)); }, min * 60_000).unref();
}

async function pedidosRecentes(companyId, limite = 30) {
  const { rows } = await db.query(
    `SELECT p.*, u.name AS para_nome, q.name AS pedido_nome, e.cnpj, l.objeto
       FROM documentos_pedidos p LEFT JOIN users u ON u.id = p.para_id LEFT JOIN users q ON q.id = p.pedido_por
       LEFT JOIN empresa_cnpjs e ON e.id = p.cnpj_id LEFT JOIN licitacoes l ON l.id = p.licitacao_id
      WHERE p.company_id = $1 ORDER BY p.criado_em DESC LIMIT $2`, [companyId, limite]);
  return rows;
}

module.exports = { TIPOS, POR_TIPO, MOTIVOS, ehTipo, situacao, tiposExigidos, cofre, guardar, arquivar, conteudo, definirResponsavel, checklistEdital, itensDoChecklist, numeros, editaisAcompanhados, pedir, rotinaEmpresa, rodada, iniciar, pedidosRecentes, dias };
