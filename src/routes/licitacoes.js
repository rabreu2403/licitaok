'use strict';
const express = require('express');
const db = require('../db');
const { requireLogin, flash, ehPagina } = require('../middleware');
const { limparParams, montarWhere, modalidadesDoPerfilSql, ORDENS, ACOMPANHADO_SQL, JA_DECIDIDO_SQL, ordemComAcompanhados, toQuery } = require('../busca');
const { MODALIDADES_FILTRO: MODALIDADES, LISTA_FILTRO: LISTA_MODALIDADES, UFS, rotuloModalidadeSql, rotuloModalidade } = require('../sources/modalidades');
const plataformas = require('../plataformas');
const perfil = require('../perfil');
const aderencia = require('../aderencia');
const duvida = require('../duvida');
const usuarioCnpjs = require('../usuarioCnpjs');
const statusHistorico = require('../status-historico');

const router = express.Router();
const POR_PAGINA = 25;

const STATUS = {
  em_analise: 'Em análise', vai_participar: 'Vai participar', proposta_enviada: 'Proposta enviada',
  ganhou: 'Ganhou', perdeu: 'Perdeu', descartada: 'Descartada',
};
// Abas do Acompanhamento: o que ainda está sendo acompanhado x o que já saiu (ganhou, perdeu, descartada).
const ENCERRADOS = ['ganhou', 'perdeu', 'descartada'];
const ATIVOS = Object.keys(STATUS).filter((k) => !ENCERRADOS.includes(k));

async function temPerfil(companyId) {
  const { rows: [r] } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM empresa_cnpjs WHERE company_id=$1 AND cardinality(palavras_chave) > 0)
         OR EXISTS (SELECT 1 FROM companies WHERE id=$1 AND cardinality(palavras_chave) > 0) AS ok`, [companyId]);
  return r.ok;
}
// Fontes de licitação que o usuário vê (filtro "Fonte" e etiquetas do detalhe).
// Diários Oficiais (tipos em diarios.TIPOS: dou, doe...) ficam de fora: são avisos de edital,
// não viram licitação. Filtra pelo tipo, então diários novos já ficam de fora sozinhos.
async function listaFontes() {
  const { rows } = await db.query('SELECT slug, nome FROM fontes WHERE NOT (tipo = ANY($1::text[])) ORDER BY id', [require('../diarios').TIPOS]);
  return rows;
}

/**
 * WHERE completo: filtros da tela + (opcional) "compatíveis" = aderência mínima para algum CNPJ da empresa.
 * Também devolve o índice do parâmetro company_id (usado nos JOINs de nota e favoritos).
 *
 * `acompanhados`: a consulta tem o JOIN `favoritos f` da empresa. Aí os filtros automáticos (aderência mínima,
 * modalidades do perfil e licitação oculta de Diário Oficial) não tiram da lista um edital que a empresa
 * acompanha: o que está em análise aparece sempre na aba "Em análise". Os filtros escolhidos na tela
 * (texto, UF, modalidade, valor, data) continuam valendo para todos; "propostas abertas" não tira o acompanhado.
 */
function whereCompleto(p, companyId, values = [], { acompanhados = false } = {}) {
  // "Só propostas abertas" (ligado por padrão na tela) também não tira um edital acompanhado: com o prazo vencido ele
  // continua no Acompanhamento, então a aba "Acompanhando" tem de contar igual ao menu (2026-12-20).
  const abertasAuto = acompanhados && p.abertas;
  const { where, values: v } = montarWhere(abertasAuto ? { ...p, abertas: '' } : p, values, { semOculta: true });
  v.push(companyId);
  const ci = v.length;
  const conds = ['NOT l.oculta'];
  if (abertasAuto) conds.push(require('../situacao-edital').abertaSql('l'));
  let usaCi = false;
  // Sem modalidade escolhida na tela, só aparecem as modalidades marcadas no perfil do licitante,
  // em qualquer busca (não só nos "compatíveis"): Dispensa desmarcada no perfil = nenhuma Dispensa na lista.
  if (!p.modalidade) { conds.push(modalidadesDoPerfilSql(`$${ci}`)); usaCi = true; }
  if (p.compat) {
    const min = Math.min(5, Math.max(2, parseInt(p.aderencia_min, 10) || 3));
    v.push(min);
    // Edital que a empresa mandou de "Fiquei na dúvida" para "A avaliar" entra mesmo com nota baixa (não quando o
    // usuário pede só as notas mais altas, 4 ou 5).
    conds.push(`(EXISTS (SELECT 1 FROM aderencias a WHERE a.licitacao_id = l.id AND a.company_id = $${ci} AND a.nota >= $${v.length})${min <= 3 ? ` OR ${DA_DUVIDA_SQL(`$${ci}`)}` : ''})`);
    usaCi = true;
  }
  if (!usaCi) v.pop();
  const auto = conds.join(' AND ');
  let extra = acompanhados ? `(${ACOMPANHADO_SQL} OR (${auto}))` : auto;
  // "Compatíveis": só podem aparecer editais com nota da empresa (ou acompanhados por ela). Dizer isso com um IN
  // deixa o Postgres partir das poucas centenas de notas, pelo índice, em vez de ler os ~93 mil editais e testar
  // cada um (0,8 s por consulta; a tela padrão faz duas e o número do menu, uma — medido em 20/12/2026).
  // Não muda o resultado: as duas condições acima já exigem uma dessas linhas.
  if (p.compat) {
    const min = `$${v.length}`;
    const duv = v[v.length - 1] <= 3 ? ` UNION SELECT dc.licitacao_id FROM duvida_decisoes dc WHERE dc.company_id = $${ci} AND dc.decisao = 'avaliar'` : '';
    const fav = acompanhados ? ` UNION SELECT fc.licitacao_id FROM favoritos fc WHERE fc.company_id = $${ci} AND fc.status <> 'descartada'` : '';
    extra = `l.id IN (SELECT ac.licitacao_id FROM aderencias ac WHERE ac.company_id = $${ci} AND ac.nota >= ${min}${fav}${duv}) AND ${extra}`;
  }
  return { where: where ? `${where} AND ${extra}` : `WHERE ${extra}`, values: v };
}

// Mandado de "Fiquei na dúvida" para "A avaliar" (src/duvida.js). `companyParam` é o placeholder do id da empresa.
const DA_DUVIDA_SQL = (companyParam) => `EXISTS (SELECT 1 FROM duvida_decisoes dd WHERE dd.licitacao_id = l.id AND dd.company_id = ${companyParam} AND dd.decisao = 'avaliar')`;
const NOTA_SQL = (ci) => `(SELECT max(a.nota) FROM aderencias a WHERE a.licitacao_id = l.id AND a.company_id = $${ci})`;
const ESPECIAL_SQL = (ci) => `(SELECT bool_or(cardinality(a.especiais) > 0 AND NOT a.verificar) FROM aderencias a WHERE a.licitacao_id = l.id AND a.company_id = $${ci})`;

/**
 * WHERE das abas da tela Licitações ("A avaliar" e "Acompanhando"), com o índice da empresa e o filtro de
 * acompanhados dos CNPJs em que o usuário está habilitado (como o menu Acompanhamento).
 */
function consultaAbas(p, user) {
  const { where, values } = whereCompleto(p, user.company_id, [], { acompanhados: true });
  values.push(user.company_id);
  const ci = values.length;
  values.push(user.id);
  const ACOMP_MEU = `(${ACOMPANHADO_SQL} ${usuarioCnpjs.filtroSql(user, 'f', values.length)})`;
  return { where, values, ci, ACOMP_MEU };
}

// Números das três abas: "A avaliar", "Fiquei na dúvida" (ex-"A verificar", só abertas) e "Acompanhando".
async function contarAbas(where, values, ci, ACOMP_MEU, companyId) {
  const [{ rows: [cont] }, duvida] = await Promise.all([
    db.query(
      `SELECT count(*) FILTER (WHERE NOT ${JA_DECIDIDO_SQL})::int AS avaliar, count(*) FILTER (WHERE ${ACOMP_MEU})::int AS analise
         FROM licitacoes l LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = $${ci} ${where}`, values),
    contarDuvida(companyId),
  ]);
  return { ...cont, duvida };
}

// Parâmetros da tela padrão de Licitações (sem nada na URL): compatíveis com aderência 3+ quando há perfil, só abertas.
function paramsPadrao(perfilOk) {
  return perfilOk ? { abertas: '1', compat: '1', ordem: 'aderencia', aderencia_min: '3' } : { abertas: '1' };
}

router.get('/licitacoes', requireLogin, async (req, res, next) => {
  try {
    // Lembra a busca (com filtros e página) para voltar a ela depois de marcar um edital como sem relevância.
    if (req.originalUrl.length < 2000) req.session.ultimaBusca = req.originalUrl;
    const perfilOk = await temPerfil(req.user.company_id);
    const p = limparParams(req.query);
    // Por padrão mostra os editais compatíveis com o perfil (quando há perfil) e só os abertos.
    if (!Object.keys(req.query).length) {
      p.abertas = '1';
      if (perfilOk) { p.compat = '1'; p.ordem = 'aderencia'; }
    }
    if (p.compat && !p.aderencia_min) p.aderencia_min = '3';
    const pagina = Math.max(1, parseInt(req.query.pagina, 10) || 1);
    const ordem = ORDENS[p.ordem] ? p.ordem : 'recentes';

    // Duas abas sobre o mesmo resultado: "A avaliar" (ainda não acompanhados) e "Em análise" (já em acompanhamento).
    const lista = req.query.lista === 'analise' ? 'analise' : 'avaliar';
    const { where, values, ci, ACOMP_MEU } = consultaAbas(p, req.user);
    const [cont, { rows }, { rows: [{ t: ultimaSync }] }, { rows: [emp] }, fontes] = await Promise.all([
      contarAbas(where, values, ci, ACOMP_MEU, req.user.company_id),
      db.query(
      `SELECT * FROM (
         SELECT l.id, l.objeto, ${rotuloModalidadeSql('l')} AS modalidade, l.situacao, l.republicada_por, l.orgao_nome, l.unidade_nome, l.uf, l.municipio, l.valor_estimado,
                l.data_publicacao, l.data_abertura, l.data_encerramento, l.fontes, l.link, l.numero,
                coalesce(l.plataforma, '') AS plataforma, l.link_origem, l.informacao_complementar,
                f.status AS fav_status, f.apelido AS fav_apelido, ${ACOMP_MEU} AS acompanhado, ${JA_DECIDIDO_SQL} AS decidido, ${NOTA_SQL(ci)} AS nota, ${ESPECIAL_SQL(ci)} AS especial, ${DA_DUVIDA_SQL(`$${ci}`)} AS da_duvida,
                o.classificacao AS org_classificacao, coalesce(o.esfera, l.esfera) AS org_esfera, o.administracao AS org_administracao
           FROM licitacoes l
           LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = $${ci}
           LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj
           ${where}) l
        WHERE ${lista === 'analise' ? 'l.acompanhado' : 'NOT l.decidido'}
         ORDER BY ${lista === 'avaliar' && ordem === 'aderencia' ? 'l.da_duvida DESC, ' : ''}${ordemComAcompanhados(ordem)}
         LIMIT ${POR_PAGINA} OFFSET ${(pagina - 1) * POR_PAGINA}`,
      values,
    ),
      db.query("SELECT max(finished_at) AS t FROM sync_runs WHERE status='ok'"),
      db.query('SELECT ufs_interesse, licitante_esferas, licitante_classificacoes, licitante_administracoes, licitante_modalidades FROM companies WHERE id=$1', [req.user.company_id]),
      listaFontes(),
    ]);
    const total = cont[lista];
    // A tela padrão é exatamente a contagem do menu (número ao lado de "Licitações"): aproveita para atualizar o cache.
    if (!Object.keys(req.query).length) novas.guardar(req.user.company_id, perfilOk ? cont.avaliar : 0);
    // Os filtros mostram só as opções marcadas no perfil da empresa (perfil vazio = todas as opções).
    const doPerfil = {
      uf: emp?.ufs_interesse || [], modalidade: emp?.licitante_modalidades || [], esfera: emp?.licitante_esferas || [],
      classificacao: emp?.licitante_classificacoes || [], administracao: emp?.licitante_administracoes || [],
    };
    const limitar = (nome, opcoes) => {
      const perfil = doPerfil[nome] || [];
      if (!perfil.length) return opcoes;
      const marcadas = [].concat(p[nome] || []).map(String);
      return opcoes.filter((o) => perfil.includes(String(o.v)) || marcadas.includes(String(o.v)));
    };
    for (const r of rows) if (!r.plataforma) r.plataforma = plataformas.detectar(r);
    res.render('licitacoes', {
      limitar,
      itens: rows, total, contagem: cont, lista, pagina, paginas: Math.max(1, Math.ceil(total / POR_PAGINA)), p: { ...p, ordem },
      qs: (extra) => toQuery({ ...p, ordem, lista: lista === 'analise' ? 'analise' : '' }, extra), MODALIDADES, LISTA_MODALIDADES, UFS, fontes, ultimaSync, temPerfil: perfilOk, STATUS,
    });
  } catch (e) { next(e); }
});

router.get('/licitacoes/:id', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(404).render('erro', { titulo: 'Não encontrada', mensagem: 'Licitação não encontrada.' });
    const { rows: [l] } = await db.query('SELECT * FROM licitacoes WHERE id=$1', [id]);
    if (!l) return res.status(404).render('erro', { titulo: 'Não encontrada', mensagem: 'Licitação não encontrada.' });
    if (!l.plataforma) l.plataforma = plataformas.detectar(l); // licitações gravadas antes da coluna existir
    l.modalidade = rotuloModalidade(l); // "Dispensa Eletrônica" no lugar de "Dispensa" (src/sources/modalidades.js)
    const parecerIA = require('../parecer');
    // Consultas que não dependem uma da outra, todas ao mesmo tempo (em fila, a tela esperava a soma delas).
    const [diariosDoEdital, { rows: substituidos }, favs, meusCnpjs, { rows: notas }, semantica, fontes, { rows: [org] }, parecer] = await Promise.all([
      require('../diarios').daLicitacao(id), // avisos do mesmo edital nos Diários Oficiais
      // Editais mais antigos que este substitui (republicação: mesmo órgão, processo e objeto; src/situacao-edital.js).
      db.query('SELECT id, numero FROM licitacoes WHERE republicada_por = $1 ORDER BY data_publicacao', [id]),
      db.query(
      `SELECT f.*, u.name AS autor, e.cnpj AS cnpj_numero, e.razao_social AS cnpj_razao
         FROM favoritos f LEFT JOIN users u ON u.id = f.created_by LEFT JOIN empresa_cnpjs e ON e.id = f.cnpj_id
        WHERE f.company_id=$1 AND f.licitacao_id=$2`, [req.user.company_id, id]),
      // CNPJs em que o usuário edita: só por eles pode acompanhar (ou trocar o CNPJ do acompanhamento).
      usuarioCnpjs.habilitados(req.user.company_id, req.user.id, undefined, { editar: true }),
      // Nota de aderência para cada CNPJ da empresa (sem registro = nota 1).
      db.query(
      `SELECT e.id, e.cnpj, e.razao_social, coalesce(a.nota, 1) AS nota, coalesce(a.termos, '{}') AS termos, a.motivo,
              coalesce(a.especiais, '{}') AS especiais, coalesce(a.verificar, false) AS verificar, i.criado_em AS irrelevante_em,
              i.excluir AS irrelevante_excluir, i.comentario AS irrelevante_comentario, iu.name AS irrelevante_autor
         FROM empresa_cnpjs e LEFT JOIN aderencias a ON a.cnpj_id = e.id AND a.licitacao_id = $2
         LEFT JOIN irrelevantes i ON i.cnpj_id = e.id AND i.licitacao_id = $2
         LEFT JOIN users iu ON iu.id = i.user_id
        WHERE e.company_id = $1 ORDER BY nota DESC, e.id`, [req.user.company_id, id]),
      // Filtro por significado (src/semantica.js): sinal à parte, não muda a nota.
      require('../semantica').explicar(req.user.company_id, id).catch(() => new Map()),
      listaFontes(),
      db.query('SELECT * FROM orgaos WHERE cnpj = $1', [l.orgao_cnpj || '']),
      parecerIA.obter(req.user.company_id, id), // sem acompanhar, só existe se a Agente Alana analisou
    ]);
    l.diarios = diariosDoEdital;
    let [fav] = favs.rows;
    // Acompanhamento de um CNPJ em que o usuário não está habilitado: ele não vê os dados do acompanhamento
    // (só a licitação); "só vê": tudo aparece, mas sem editar.
    const acessoFav = fav ? await usuarioCnpjs.acesso(req.user, fav.cnpj_id) : null;
    // Sem acesso: só se informa qual empresa (CNPJ) acompanha e quem é o Gestor do Bid (regra do Roberto, 2026-12-17).
    let favOculto = null;
    if (fav && !acessoFav) {
      const { rows: [g] } = await db.query('SELECT name FROM users WHERE id = $1', [fav.gerente_id || 0]);
      favOculto = { empresa: fav.cnpj_razao || perfil.formatarCnpj(fav.cnpj_numero), gestor: g ? g.name : null };
      fav = null;
    }
    // A nota e o "por que esta nota" vêm do mesmo cálculo, feito agora com o perfil atual. Se a nota
    // gravada estiver diferente (antiga, ou o edital ficou fora do cálculo em lote), ela é corrigida.
    // CNPJs que marcaram o edital como "sem relevância" mantêm a nota gravada.
    const marcados = new Set(notas.filter((n) => n.irrelevante_em).map((n) => n.id));
    const ex = await aderencia.sincronizar(req.user.company_id, id, notas, marcados);
    for (const n of notas) {
      const r = ex.get(n.id);
      if (!r) continue;
      // Marcado como "sem relevância": nota 1 para este CNPJ, mesmo que haja nota antiga gravada.
      if (marcados.has(n.id)) { Object.assign(n, { nota: 1, termos: [], especiais: [], verificar: false, motivo: 'Marcada como sem relevância.' }); continue; }
      Object.assign(n, { nota: r.nota, termos: r.termos || [], motivo: r.motivo, especiais: r.especiais || [], verificar: !!r.verificar });
    }
    notas.sort((a, b) => b.nota - a.nota || a.id - b.id);
    for (const n of notas) n.semantica = semantica.get(n.id) || null;
    const nomes = Object.fromEntries(fontes.map((f) => [f.slug, f.nome]));
    l.fontes = (l.fontes || []).filter((f) => nomes[f]); // sem etiqueta de Diário Oficial (aparecem à parte em l.diarios)
    const orgao = org ? { ...org, esfera: org.esfera || l.esfera } : null;
    // Sugere o CNPJ habilitado com a maior nota de aderência.
    const notaDe = new Map(notas.map((n) => [n.id, n.nota]));
    const sugerido = [...meusCnpjs].sort((a, b) => (notaDe.get(b.id) || 1) - (notaDe.get(a.id) || 1))[0];
    const AL = require('../arquivos-licitacao');
    const [historicoStatus, arquivos, arqSit] = fav
      ? await Promise.all([statusHistorico.listar(req.user.company_id, id), AL.listar(id, req.user.company_id), AL.situacao(id)]) : [[], [], null];
    // Na licitação acompanhada, a aderência só aparece depois de "Verificar regra de Aderência".
    const mostrarAderencia = !fav || req.query.aderencia === '1';
    res.render('licitacao', { APELIDO_MAX, substituidos, apelidoSugerido: AP.sugerirLocal({ ...l, orgao_sigla: org && org.sigla }), apelidoIA: AP.configurado(), l, fav, STATUS, nomesFontes: nomes, notas, formatarCnpj: perfil.formatarCnpj, orgao, meusCnpjs, cnpjSugerido: sugerido ? sugerido.id : null, parecer: favOculto ? null : parecer, VEREDITOS: parecerIA.VEREDITOS, compartilhar: require('../compartilhar'), historicoStatus, arquivos, arqSit, mostrarAderencia, favOculto, somenteLeitura: acessoFav === 'ver' });
  } catch (e) { next(e); }
});

// Alterações no acompanhamento exigem "edita" no CNPJ dele (src/usuarioCnpjs.js). Responde e devolve false se não pode.
async function podeEditarAcomp(req, res, id, json = false) {
  const nivel = await usuarioCnpjs.acessoEdital(req.user, id);
  if (nivel === 'editar') return true;
  const msg = nivel === 'ver'
    ? 'Você só tem acesso de leitura a este acompanhamento (o CNPJ dele está como "só vê" para você).'
    : 'Este edital não está sendo acompanhado ou é acompanhado por um CNPJ em que você não está habilitado.';
  if (json) res.status(403).json({ erro: msg });
  else { flash(req, 'erro', msg); res.redirect(`/licitacoes/${id}`); }
  return false;
}

// ---------- Arquivos do edital guardados (Edital e Termo de Referência) ----------
router.get('/licitacoes/:id/arquivos/:aid', requireLogin, async (req, res, next) => {
  try {
    const idN = Number(req.params.id) || 0;
    const naoAchou = () => res.status(404).render('erro', { titulo: 'Arquivo não encontrado', mensagem: 'O arquivo não está guardado. Clique em "Baixar de novo" na licitação.' });
    // Permissão por CNPJ: não entrega o arquivo de um edital acompanhado por um CNPJ que o usuário não vê.
    if ((await usuarioCnpjs.editaisOcultos(req.user)).has(idN)) return naoAchou();
    const a = await require('../arquivos-licitacao').conteudo(idN, Number(req.params.aid) || 0, req.user.company_id);
    if (!a) return naoAchou();
    const nome = /\.pdf$/i.test(a.titulo) ? a.titulo : `${a.titulo}.pdf`;
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(nome.replace(/[\r\n"]/g, ''))}`);
    res.send(a.conteudo);
  } catch (e) { next(e); }
});

router.post('/licitacoes/:id/arquivos/baixar', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id) || 0;
    const { rows } = await db.query('SELECT 1 FROM favoritos WHERE company_id=$1 AND licitacao_id=$2', [req.user.company_id, id]);
    if (!rows.length) { flash(req, 'aviso', 'Acompanhe a licitação para baixar e guardar os documentos.'); return res.redirect(`/licitacoes/${id}`); }
    if (!(await podeEditarAcomp(req, res, id))) return;
    require('../arquivos-licitacao').guardar(id, { forcar: true }).catch((e) => console.error('[arquivos]', e.message));
    flash(req, 'ok', 'Baixando o Edital e o Termo de Referência do PNCP. Atualize a página em alguns segundos.');
    voltarDocs(req, res, id);
  } catch (e) { next(e); }
});

// Envio manual (ex.: Termo de Referência das Licitações CAIXA, cujo portal barra robôs). Só para quem acompanha.
const uploadArq = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: require('../arquivos-licitacao').MAX_ENVIO, files: 1 } });
// Volta para a tela de onde o pedido saiu: o fluxo manda ?de=fluxo (o navegador não envia o referer).
const voltarDocs = (req, res, id) => res.redirect(`/${req.query.de === 'fluxo' ? 'processos' : 'licitacoes'}/${id}#documentos-edital`);
// Confere a permissão antes de receber o arquivo (até 30 MB na memória do servidor).
async function podeEnviarArquivo(req, res, next) {
  try {
    const id = Number(req.params.id) || 0;
    const { rows } = await db.query('SELECT 1 FROM favoritos WHERE company_id=$1 AND licitacao_id=$2', [req.user.company_id, id]);
    if (!rows.length) { flash(req, 'aviso', 'Acompanhe a licitação para enviar documentos.'); return res.redirect(`/licitacoes/${id}`); }
    if (await podeEditarAcomp(req, res, id)) next();
  } catch (e) { next(e); }
}
router.post('/licitacoes/:id/arquivos/enviar', requireLogin, podeEnviarArquivo, (req, res, next) => {
  uploadArq.single('arquivo')(req, res, async (err) => {
    const id = Number(req.params.id) || 0;
    try {
      if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? 'Arquivo maior que 30 MB.' : `Falha no envio: ${err.message}`); return voltarDocs(req, res, id); }
      if (!req.file) { flash(req, 'erro', 'Selecione o arquivo (PDF ou ZIP).'); return voltarDocs(req, res, id); }
      const nome = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const r = await require('../arquivos-licitacao').enviar(id, { nome, buf: req.file.buffer, tipo: req.body.tipo, usuarioId: req.user.id, companyId: req.user.company_id })
        .catch((e) => ({ erro: e.message }));
      if (r.erro) flash(req, 'erro', `Arquivo não guardado: ${r.erro}.`);
      else flash(req, 'ok', `${r.guardados === 1 ? 'Arquivo guardado' : `${r.guardados} PDFs guardados`} na licitação.${r.ignorados.length ? ` Ignorados: ${r.ignorados.join('; ')}.` : ''} Para a IA considerar, clique em "Gerar de novo" no parecer.`);
      voltarDocs(req, res, id);
    } catch (e) { next(e); }
  });
});

router.post('/licitacoes/:id/arquivos/:aid/excluir', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id) || 0;
    const { rows } = await db.query('SELECT 1 FROM favoritos WHERE company_id=$1 AND licitacao_id=$2', [req.user.company_id, id]);
    if (rows.length && !(await podeEditarAcomp(req, res, id))) return;
    if (rows.length && await require('../arquivos-licitacao').removerEnviado(id, Number(req.params.aid) || 0, req.user.company_id)) flash(req, 'ok', 'Arquivo removido.');
    voltarDocs(req, res, id);
  } catch (e) { next(e); }
});

// ---------- Favoritos (acompanhamento da empresa) ----------
// Apelido curto do edital acompanhado (src/apelido.js): uma linha, até APELIDO_MAX caracteres.
const AP = require('../apelido');
const APELIDO_MAX = AP.MAX;
const limparApelido = AP.limpar;

// Sugestão de apelido da IA ("como o órgão é conhecido no mercado – assunto"); a página já vem com a sugestão simples.
router.get('/licitacoes/:id/apelido-sugerido', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(404).json({});
    const { rows: [l] } = await db.query(`SELECT l.id, l.orgao_nome, l.orgao_cnpj, l.unidade_nome, l.municipio, l.uf, l.objeto, o.sigla AS orgao_sigla
         FROM licitacoes l LEFT JOIN orgaos o ON o.cnpj = l.orgao_cnpj WHERE l.id = $1`, [id]);
    if (!l) return res.status(404).json({});
    const ia = await AP.sugerirIA(l);
    res.json({ apelido: ia || AP.sugerirLocal(l), origem: ia ? 'ia' : 'regra' });
  } catch (e) { next(e); }
});

// Acompanhar exige escolher um dos CNPJs em que o usuário está habilitado; "Deixar de acompanhar" manda acao=deixar.
router.post('/licitacoes/:id/favorito', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(404).end();
    const back = req.get('referer');
    const voltar = () => res.redirect(back && new URL(back, 'http://x').pathname.startsWith('/') ? back : `/licitacoes/${id}`);
    if (req.body.acao === 'deixar') {
      if (!(await podeEditarAcomp(req, res, id))) return;
      const { rows: [saiu] } = await db.query('DELETE FROM favoritos WHERE company_id=$1 AND licitacao_id=$2 RETURNING status', [req.user.company_id, id]);
      if (saiu) await statusHistorico.registrar(db, req.user.company_id, id, req.user, saiu.status, 'deixou_de_acompanhar');
      return voltar();
    }
    if (!(await usuarioCnpjs.pode(req.user.company_id, req.user.id, req.body.cnpj_id))) {
      flash(req, 'erro', 'Escolha por qual CNPJ a empresa vai acompanhar este edital. Só aparecem os CNPJs em que você está habilitado (Minha conta).');
      return res.redirect(`/licitacoes/${id}`);
    }
    const apelido = limparApelido(req.body.apelido);
    if (!apelido) {
      flash(req, 'erro', 'Dê um apelido curto ao edital (ex.: "Notebooks UFMG") para a equipe se referir a ele.');
      return res.redirect(`/licitacoes/${id}`);
    }
    // Quem começa a acompanhar e é "Gerente do bid" já fica como gerente (pode delegar depois).
    const { rowCount } = await db.query(
      `INSERT INTO favoritos (company_id, licitacao_id, created_by, gerente_id, cnpj_id, apelido) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (company_id, licitacao_id) DO NOTHING`,
      [req.user.company_id, id, req.user.id, req.user.gerente_bid ? req.user.id : null, Number(req.body.cnpj_id), apelido]);
    if (rowCount) await statusHistorico.registrar(db, req.user.company_id, id, req.user, null, 'em_analise', 'começou a acompanhar');
    // Licitação acompanhada ganha o parecer de IA do edital (em segundo plano).
    const parecerIA = require('../parecer');
    // ...e o Edital e o Termo de Referência são baixados e guardados na hora (o parecer também os guarda).
    // Se a Agente Alana já fez o parecer, ele é reaproveitado (sem ler o edital de novo).
    if (rowCount && await parecerIA.aproveitar(req.user.company_id, id).catch(() => false)) { /* reaproveitado */ } else if (rowCount && parecerIA.configurado()) parecerIA.iniciar(req.user.company_id, id, req.user.id).catch((e) => console.error('[parecer]', e.message));
    else if (rowCount) require('../arquivos-licitacao').guardar(id, { forcar: true }).catch((e) => console.error('[arquivos]', e.message));
    voltar();
  } catch (e) { next(e); }
});

// Troca o CNPJ vinculado ao acompanhamento (para outro CNPJ em que o usuário está habilitado).
router.post('/favoritos/:id/cnpj', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(404).end();
    if (!(await podeEditarAcomp(req, res, id))) return;
    if (!(await usuarioCnpjs.pode(req.user.company_id, req.user.id, req.body.cnpj_id))) {
      flash(req, 'erro', 'Você só pode vincular o acompanhamento a um CNPJ em que está habilitado (Minha conta).');
    } else {
      const { rowCount } = await db.query('UPDATE favoritos SET cnpj_id=$3, updated_at=now() WHERE company_id=$1 AND licitacao_id=$2',
        [req.user.company_id, id, Number(req.body.cnpj_id)]);
      if (rowCount) flash(req, 'ok', 'CNPJ do acompanhamento alterado.');
    }
    const back = req.get('referer');
    res.redirect(back && new URL(back, 'http://x').pathname.startsWith('/') ? back : `/licitacoes/${id}`);
  } catch (e) { next(e); }
});

// Troca o apelido do edital acompanhado (qualquer usuário da empresa; vale para toda a equipe).
router.post('/favoritos/:id/apelido', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(404).end();
    const apelido = limparApelido(req.body.apelido);
    // Pedido em segundo plano (public/apelido.js): responde em JSON e a página troca o texto na hora, sem recarregar.
    const json = /application\/json/.test(req.get('accept') || '');
    if (!(await podeEditarAcomp(req, res, id, json))) return;
    if (!apelido) {
      if (json) return res.status(400).json({ erro: 'O apelido não pode ficar vazio.' });
      flash(req, 'erro', 'O apelido não pode ficar vazio.');
    } else {
      const { rowCount } = await db.query('UPDATE favoritos SET apelido=$3, updated_at=now() WHERE company_id=$1 AND licitacao_id=$2',
        [req.user.company_id, id, apelido]);
      if (json) return rowCount ? res.json({ apelido }) : res.status(404).json({ erro: 'Edital não está sendo acompanhado.' });
      if (rowCount) flash(req, 'ok', `Apelido salvo: "${apelido}".`);
    }
    // Volta para a página de onde veio (lista, detalhe ou fluxo), na altura do edital. O Referer não chega (helmet).
    const voltar = String(req.body.voltar || '');
    res.redirect(/^\/(?![\/\\])/.test(voltar) ? voltar : `/licitacoes/${id}`);
  } catch (e) { next(e); }
});

router.get('/favoritos', requireLogin, async (req, res, next) => {
  try {
    const status = STATUS[req.query.status] ? req.query.status : null;
    const values = [req.user.company_id];
    if (status) values.push(status);
    values.push(req.user.id);
    const soMeus = usuarioCnpjs.filtroSql(req.user, 'f', values.length); // só editais dos CNPJs habilitados do usuário
    const { rows } = await db.query(
      `SELECT f.status, f.notas, f.apelido, f.cnpj_id, l.unidade_nome, (SELECT o.sigla FROM orgaos o WHERE o.cnpj = l.orgao_cnpj) AS orgao_sigla, f.updated_at, u.name AS autor, ec.cnpj AS cnpj_numero, ec.razao_social AS cnpj_razao, l.id, l.objeto, l.orgao_nome, l.uf, l.municipio, l.situacao, l.republicada_por,
              l.valor_estimado, l.data_encerramento, ${rotuloModalidadeSql('l')} AS modalidade,
              (SELECT count(*) FILTER (WHERE e.status = 'concluida') FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id)::int AS feitas,
              (SELECT nullif(count(*) FILTER (WHERE e.status <> 'nao_aplica'), 0) FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id)::int AS total_etapas,
              (SELECT min(e.etapa) FILTER (WHERE e.status = 'andamento') FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id) AS etapa_andamento,
              (SELECT min(e.etapa) FILTER (WHERE e.status = 'pendente') FROM processo_etapas e WHERE e.company_id = f.company_id AND e.licitacao_id = l.id) AS etapa_pendente,
              sh.criado_em AS status_em, sh.quem AS status_por
         FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id LEFT JOIN users u ON u.id = f.created_by
         LEFT JOIN empresa_cnpjs ec ON ec.id = f.cnpj_id
         LEFT JOIN LATERAL (SELECT h.criado_em, coalesce(hu.name, h.user_nome) AS quem FROM favoritos_status_historico h
                              LEFT JOIN users hu ON hu.id = h.user_id
                             WHERE h.company_id = f.company_id AND h.licitacao_id = f.licitacao_id AND h.para = f.status
                             ORDER BY h.criado_em DESC, h.id DESC LIMIT 1) sh ON true
        WHERE f.company_id = $1 ${status ? 'AND f.status = $2' : `AND f.status NOT IN ('ganhou','perdeu','descartada')`} ${soMeus}
        ORDER BY l.data_encerramento ASC NULLS LAST`, values);
    const { etapaAtual } = require('../processo');
    const meus = new Map((await usuarioCnpjs.habilitados(req.user.company_id, req.user.id)).map((c) => [c.id, c]));
    for (const r of rows) {
      r.podeEditar = usuarioCnpjs.nivel(req.user, r.cnpj_id, meus.get(r.cnpj_id)) === 'editar';
      r.pct = r.total_etapas ? Math.round((r.feitas / r.total_etapas) * 100) : 0;
      r.atual = etapaAtual(r);
      if (!r.apelido) r.apelidoSugerido = AP.sugerirLocal(r); // edital acompanhado antes do apelido existir
      // Em análise, mas a Etapa 1 (Análise Inicial) nem começou: selo vermelho e vai para o topo da lista.
      r.naoIniciada = r.status === 'em_analise' && !!r.atual && r.atual.etapa === 0 && r.atual.status === 'pendente';
    }
    rows.sort((a, b) => Number(b.naoIniciada) - Number(a.naoIniciada)); // estável: mantém a ordem por encerramento
    // Quantidade em cada aba (todas as abas, não só a aberta). "Todas em acompanhamento" soma só as ativas, como a lista dela.
    const { rows: grupos } = await db.query(`SELECT status, count(*)::int AS n FROM favoritos f WHERE company_id = $1 ${usuarioCnpjs.filtroSql(req.user, 'f', 2)} GROUP BY status`, [req.user.company_id, req.user.id]);
    const qtdPorStatus = Object.fromEntries(Object.keys(STATUS).map((k) => [k, 0]));
    let qtdTodas = 0;
    for (const g of grupos) { if (!ENCERRADOS.includes(g.status)) qtdTodas += g.n; if (g.status in qtdPorStatus) qtdPorStatus[g.status] = g.n; }
    res.render('favoritos', { APELIDO_MAX, itens: rows, STATUS, ATIVOS, ENCERRADOS, status, qtdPorStatus, qtdTodas, formatarCnpj: perfil.formatarCnpj });
  } catch (e) { next(e); }
});

// Resumo para WhatsApp: o usuário escolhe um dos CNPJs (empresas) em que está habilitado e recebe o texto pronto
// "Como estamos com os editais:" com apelido, data da licitação (faltam x dias) e valor, do menor prazo para o maior.
router.get('/favoritos/whatsapp', requireLogin, async (req, res, next) => {
  try {
    const empresas = await usuarioCnpjs.habilitados(req.user.company_id, req.user.id);
    const escopo = req.query.escopo === 'todos' ? 'todos' : 'em_analise';
    let cnpjId = Number(req.query.cnpj_id);
    if (!req.query.cnpj_id && empresas.length === 1) cnpjId = empresas[0].id; // só uma empresa: já gera direto
    const escolhida = empresas.find((e) => e.id === cnpjId) || null;
    let texto = null; let qtd = 0;
    if (escolhida) {
      const { rows } = await db.query(
        `SELECT f.apelido, l.orgao_nome, l.unidade_nome, l.municipio, l.uf, l.objeto, l.valor_estimado,
                (SELECT o.sigla FROM orgaos o WHERE o.cnpj = l.orgao_cnpj) AS orgao_sigla,
                (SELECT e.dados->>'data_sessao' FROM processo_etapas e
                  WHERE e.company_id = f.company_id AND e.licitacao_id = l.id AND e.etapa = 1) AS data_sessao,
                coalesce(l.data_encerramento, l.data_abertura) AS data_edital
           FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
          WHERE f.company_id = $1 AND f.cnpj_id = $2
            AND ${escopo === 'todos' ? "f.status NOT IN ('ganhou','perdeu','descartada')" : "f.status = 'em_analise'"}`,
        [req.user.company_id, escolhida.id]);
      texto = require('../resumo-whatsapp').montar(rows);
      qtd = rows.length;
    }
    res.render('resumo-whatsapp', { empresas, escolhida, escopo, texto, qtd, formatarCnpj: perfil.formatarCnpj });
  } catch (e) { next(e); }
});

router.post('/favoritos/:id', requireLogin, async (req, res, next) => {
  try {
    if (!(await podeEditarAcomp(req, res, Number(req.params.id) || 0))) return;
    const status = STATUS[req.body.status] ? req.body.status : 'em_analise';
    // Lê a situação anterior e grava na mesma instrução, para o histórico saber de qual para qual mudou.
    const { rows: [ant] } = await db.query(
      `UPDATE favoritos f SET status=$3, notas=$4, updated_at=now()
         FROM (SELECT status FROM favoritos WHERE company_id=$1 AND licitacao_id=$2 FOR UPDATE) a
        WHERE f.company_id=$1 AND f.licitacao_id=$2 RETURNING a.status AS antes`,
      [req.user.company_id, Number(req.params.id), status, String(req.body.notas || '').slice(0, 5000)]);
    if (ant) await statusHistorico.registrar(db, req.user.company_id, Number(req.params.id), req.user, ant.antes, status);
    // Resultado do pregão: o Agente Jurídico prepara as contrarrazões preventivas quando vencemos.
    if (status === 'ganhou') require('../agente-juridico').aoResultado(req.user.company_id, Number(req.params.id), status).catch((e) => console.error('[juridico]', e.message));
    flash(req, 'ok', status === 'perdeu' ? 'Acompanhamento atualizado. Para recorrer, peça a minuta ao Agente Jurídico (Time de Licitação).' : 'Acompanhamento atualizado.');
    res.redirect(`/licitacoes/${Number(req.params.id)}`);
  } catch (e) { next(e); }
});

// ---------- Buscas salvas (alertas) ----------
router.get('/filtros', requireLogin, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT f.*, u.name AS autor FROM filtros_salvos f LEFT JOIN users u ON u.id = f.user_id
        WHERE f.company_id=$1 ORDER BY f.nome`, [req.user.company_id]);
    for (const f of rows) {
      f.params = limparParams(f.params || {}); // buscas antigas guardavam um valor só por filtro
      const { where, values } = whereCompleto(f.params, req.user.company_id);
      values.push(f.last_seen_at);
      const cond = `${where ? `${where} AND` : 'WHERE'} l.created_at > $${values.length}`;
      f.novos = (await db.query(`SELECT count(*)::int AS n FROM licitacoes l ${cond}`, values)).rows[0].n;
      f.query = toQuery(f.params);
    }
    res.render('filtros', { filtros: rows, MODALIDADES });
  } catch (e) { next(e); }
});

router.post('/filtros', requireLogin, async (req, res, next) => {
  try {
    const nome = String(req.body.nome || '').trim().slice(0, 100) || 'Minha busca';
    const sp = new URLSearchParams(String(req.body.query || ''));
    const bruto = {};
    for (const k of new Set(sp.keys())) { const all = sp.getAll(k); bruto[k] = all.length > 1 ? all : all[0]; }
    const params = limparParams(bruto);
    await db.query('INSERT INTO filtros_salvos (company_id, user_id, nome, params) VALUES ($1, $2, $3, $4)',
      [req.user.company_id, req.user.id, nome, params]);
    flash(req, 'ok', `Busca "${nome}" salva. Ela fica disponível para todos da empresa em "Buscas salvas".`);
    res.redirect('/filtros');
  } catch (e) { next(e); }
});

router.get('/filtros/:id/abrir', requireLogin, async (req, res, next) => {
  try {
    const { rows: [f] } = await db.query(
      'UPDATE filtros_salvos SET last_seen_at=now() WHERE id=$1 AND company_id=$2 RETURNING params',
      [Number(req.params.id), req.user.company_id]);
    if (!f) return res.redirect('/filtros');
    res.redirect(`/licitacoes?${toQuery(f.params) || 'q='}`);
  } catch (e) { next(e); }
});

router.post('/filtros/:id/excluir', requireLogin, async (req, res, next) => {
  try {
    await db.query('DELETE FROM filtros_salvos WHERE id=$1 AND company_id=$2', [Number(req.params.id), req.user.company_id]);
    res.redirect('/filtros');
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------------------------
// "Fiquei na dúvida" (antes "A verificar"; a URL /a-verificar continua): palavra especial ou item sugerido do
// Catálogo Inteligente localizado, mas sem produto/serviço confirmado; ou parecido pelo filtro por significado.
// É a aba do meio da tela Licitações, entre "A avaliar" e "Acompanhando" (pedido do Roberto, 2026-12-20).
// ---------------------------------------------------------------------------------------------
// Edital já no Acompanhamento (em qualquer situação, inclusive "descartada") não está mais em dúvida: já foi decidido,
// como na aba "A avaliar" (2026-12-21: um edital descartado aparecia aqui "100% parecido" com a própria republicação).
const NAO_ACOMPANHADO_SQL = 'NOT EXISTS (SELECT 1 FROM favoritos fx WHERE fx.licitacao_id = l.id AND fx.company_id = $1)';
// Já decidido na própria aba (deslizou para um dos lados): não volta, nem por outro CNPJ.
const SEM_DECISAO_SQL = 'NOT EXISTS (SELECT 1 FROM duvida_decisoes dd WHERE dd.licitacao_id = l.id AND dd.company_id = $1)';
const DUVIDA_ESPECIAL_SQL = `a.company_id = $1 AND a.verificar AND NOT l.oculta AND ${modalidadesDoPerfilSql('$1')} AND ${NAO_ACOMPANHADO_SQL} AND ${SEM_DECISAO_SQL}
          AND NOT EXISTS (SELECT 1 FROM aderencias b WHERE b.licitacao_id = l.id AND b.company_id = a.company_id AND b.nota >= 3)`;
// O filtro por significado compara só o texto: o perfil do licitante é aplicado aqui (antes sugeria prefeituras a quem não
// quer Administração Direta, 24/12/2026). Nos demais, a nota já cuida disso.
const DUVIDA_SEMANTICA_SQL = `s.company_id = $1 AND NOT l.oculta AND ${require('../licitante').dentroDoPerfilSql('$1')} AND ${modalidadesDoPerfilSql('$1')} AND ${NAO_ACOMPANHADO_SQL} AND ${SEM_DECISAO_SQL}
          AND NOT EXISTS (SELECT 1 FROM aderencias b WHERE b.licitacao_id = l.id AND b.company_id = s.company_id AND b.nota >= 3)
          AND NOT EXISTS (SELECT 1 FROM irrelevantes i WHERE i.licitacao_id = l.id AND i.cnpj_id = s.cnpj_id)`;
const ABERTA = `(${require('../situacao-edital').abertaSql('l')})`;
const ABERTA_SQL = `AND ${ABERTA}`;

// Número da aba "Fiquei na dúvida" (só abertas, como a aba mostra por padrão).
const EM_DUVIDA_SQL = (so = '') => `SELECT a.licitacao_id FROM aderencias a JOIN licitacoes l ON l.id = a.licitacao_id WHERE ${DUVIDA_ESPECIAL_SQL} ${so}
       UNION
       SELECT s.licitacao_id FROM aderencias_semantica s JOIN licitacoes l ON l.id = s.licitacao_id WHERE ${DUVIDA_SEMANTICA_SQL} ${so}`;
async function contarDuvida(companyId) {
  const { rows: [r] } = await db.query(`SELECT count(*)::int AS n FROM (${EM_DUVIDA_SQL(ABERTA_SQL)}) x`, [companyId]);
  return r.n;
}
// Todos os editais em dúvida, inclusive encerrados (ids em texto).
async function idsEmDuvida(companyId) {
  const { rows } = await db.query(EM_DUVIDA_SQL(), [companyId]);
  return rows.map((r) => String(r.licitacao_id));
}

router.get('/a-verificar', requireLogin, async (req, res, next) => {
  try {
    const abertas = req.query.todas !== '1';
    const { rows: itens } = await db.query(
      `SELECT l.id, l.objeto, ${rotuloModalidadeSql('l')} AS modalidade, l.orgao_nome, l.unidade_nome, l.uf, l.municipio, l.valor_estimado,
              l.data_publicacao, l.data_encerramento,
              array_remove(array_agg(DISTINCT p.esp), NULL) AS palavras, array_agg(DISTINCT coalesce(e.razao_social, e.cnpj)) AS cnpjs, array_agg(DISTINCT e.id) AS cnpj_ids,
              ${ABERTA} AS aberta,
              array_remove(array_agg(DISTINCT k.item), NULL) AS catalogo,
              max(f.status) AS fav_status
         FROM aderencias a JOIN licitacoes l ON l.id = a.licitacao_id JOIN empresa_cnpjs e ON e.id = a.cnpj_id
         LEFT JOIN LATERAL unnest(a.especiais) AS p(esp) ON true
         LEFT JOIN LATERAL unnest(a.catalogo) AS k(item) ON true
         LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = a.company_id
        WHERE ${DUVIDA_ESPECIAL_SQL}
          ${abertas ? ABERTA_SQL : ''}
        GROUP BY l.id ORDER BY l.data_publicacao DESC NULLS LAST, l.id DESC LIMIT 200`, [req.user.company_id]);
    // Filtro por significado (src/semantica.js): parecido com o que o CNPJ acompanha, mas o Perfil não achou (nota 1–2).
    const { rows: sem } = await db.query(
      `SELECT l.id, l.objeto, ${rotuloModalidadeSql('l')} AS modalidade, l.orgao_nome, l.unidade_nome, l.uf, l.municipio, l.valor_estimado,
              l.data_publicacao, l.data_encerramento, array_agg(DISTINCT coalesce(e.razao_social, e.cnpj)) AS cnpjs, array_agg(DISTINCT e.id) AS cnpj_ids,
              ${ABERTA} AS aberta,
              (array_agg(s.parecido ORDER BY s.semelhanca DESC))[1] AS parecido, max(s.semelhanca) AS semelhanca,
              max(f.status) AS fav_status
         FROM aderencias_semantica s JOIN licitacoes l ON l.id = s.licitacao_id JOIN empresa_cnpjs e ON e.id = s.cnpj_id
         LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = s.company_id
        WHERE ${DUVIDA_SEMANTICA_SQL}
          ${abertas ? ABERTA_SQL : ''}
        GROUP BY l.id ORDER BY max(s.semelhanca) DESC LIMIT 200`, [req.user.company_id]);
    const porId = new Map(itens.map((it) => [String(it.id), it]));
    for (const r of sem) {
      const ja = porId.get(String(r.id));
      if (ja) {
        Object.assign(ja, { parecido: r.parecido, semelhanca: r.semelhanca, cnpjs: [...new Set([...ja.cnpjs, ...r.cnpjs])], cnpj_ids: [...new Set([...ja.cnpj_ids, ...r.cnpj_ids])] });
        continue;
      }
      itens.push({ ...r, palavras: [], catalogo: [] });
    }
    // Ordem: por padrão, os mais parecidos com o que a empresa acompanha (e menos com o que marcou "sem relevância")
    // primeiro; ?ordem=recentes volta à ordem de publicação. Edital ainda sem vetor fica no fim, pelos mais recentes.
    const ordem = req.query.ordem === 'recentes' ? 'recentes' : 'relevancia';
    const rank = await require('../semantica').ranquear(req.user.company_id, itens.map((it) => it.id)).catch(() => new Map());
    for (const it of itens) it.rank = rank.get(String(it.id)) || null;
    const porData = (a, b) => (new Date(b.data_publicacao || 0) - new Date(a.data_publicacao || 0)) || (Number(b.id) - Number(a.id));
    itens.sort(ordem === 'recentes' ? porData
      : (a, b) => (!!b.rank - !!a.rank) || (a.rank && b.rank ? b.rank.saldo - a.rank.saldo : 0) || porData(a, b));
    // As abas mostram os mesmos números da tela padrão de Licitações.
    const perfilOk = await temPerfil(req.user.company_id);
    const { where, values, ci, ACOMP_MEU } = consultaAbas(paramsPadrao(perfilOk), req.user);
    const contagem = await contarAbas(where, values, ci, ACOMP_MEU, req.user.company_id);
    res.render('verificar', { itens, abertas, STATUS, contagem, ordem, LOTE: duvida.LOTE });
  } catch (e) { next(e); }
});

// Deslizar o cartão (ou os botões dele), chamado por public/deslizar.js: esquerda desconsidera, direita manda para
// "A avaliar". Quando 5 parecidos entre si foram desconsiderados num CNPJ, os parecidos já saem da lista: `restantes` diz quem ainda está em dúvida.
router.post('/a-verificar/:id/decidir', requireLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { decisao } = req.body;
    const cnpjIds = String(req.body.cnpjs || '').split(',').map(Number).filter((n) => n > 0 && n <= 2147483647 && Number.isInteger(n));
    if (!Number.isSafeInteger(id) || !['desconsiderar', 'avaliar'].includes(decisao) || !cnpjIds.length) return res.status(400).json({ erro: 'Pedido inválido.' });
    const r = await duvida.decidir(req.user.company_id, req.user, id, decisao, cnpjIds);
    if (!r) return res.status(404).json({ erro: 'Este edital não foi encontrado. Recarregue a página.' });
    if (r.aprendidos.length) {
      try { await aderencia.reaplicar(req.user.company_id); } catch (e) { console.error('[aderencia] reaplicar', e.message); }
      duvida.recalcularDepois(req.user.company_id);
      r.restantes = await idsEmDuvida(req.user.company_id);
    }
    res.json({ ...r, lote: duvida.LOTE });
  } catch (e) {
    console.error('[duvida]', e.message);
    res.status(500).json({ erro: 'Não deu para salvar agora. Tente de novo.' });
  }
});

router.post('/a-verificar/:id/desfazer', requireLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(400).json({ erro: 'Pedido inválido.' });
    const r = await duvida.desfazer(req.user.company_id, req.user, id);
    if (r.reaprender) duvida.recalcularDepois(req.user.company_id);
    res.json(r);
  } catch (e) {
    console.error('[duvida]', e.message);
    res.status(500).json({ erro: 'Não deu para desfazer agora. Tente de novo.' });
  }
});

// Botão "Re-ranquear agora" (topo de "Fiquei na dúvida" e Perfil > Acerto da seleção): refaz o filtro por significado
// da empresa com as marcações mais recentes, sem esperar o fim da próxima coleta.
router.post('/a-verificar/reranquear', requireLogin, async (req, res) => {
  const volta = req.body && req.body.volta === 'acerto' ? '/empresa/perfil/acerto#significado' : '/a-verificar';
  try {
    const r = await require('../semantica').reranquear(req.user.company_id);
    if (r.desligado) flash(req, 'aviso', 'O filtro por significado está desligado (falta o secret VOYAGE_API_KEY).');
    else {
      const mud = [r.entraram && (r.entraram === 1 ? '1 entrou' : `${r.entraram} entraram`), r.sairam && (r.sairam === 1 ? '1 saiu' : `${r.sairam} saíram`)].filter(Boolean).join(' e ');
      flash(req, 'ok', `Re-ranqueado com as marcações mais recentes: ${mud || 'nenhum edital entrou ou saiu'}. ${r.total} edital(is) aberto(s) apontado(s) pelo significado; a lista abaixo já está na nova ordem.`);
    }
  } catch (e) {
    flash(req, 'erro', `Não deu para re-ranquear agora: ${e.message}`);
  }
  res.redirect(volta);
});

// ---------------------------------------------------------------------------------------------
// "Não tem relevância": mostra por que o edital foi selecionado e aprende com a confirmação.
// ---------------------------------------------------------------------------------------------
const lista = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);

// Palavras do objeto que podem caracterizar "este tipo de licitação" (candidatas a exclusão).
function palavrasDoObjeto(objeto, jaNoPerfil) {
  const { tokens } = aderencia;
  const vistos = new Set();
  const out = [];
  for (const w of String(objeto || '').split(/[^A-Za-zÀ-ÿ0-9-]+/)) {
    const t = tokens(w);
    if (t.length !== 1 || t[0].length < 4 || /^\d+$/.test(t[0]) || vistos.has(t[0]) || jaNoPerfil.has(aderencia.raiz(t[0]))) continue;
    vistos.add(t[0]);
    out.push(w.toLowerCase());
  }
  return out.slice(0, 18);
}

async function dadosIrrelevante(req, id) {
  const { rows: [l] } = await db.query('SELECT id, objeto, informacao_complementar, orgao_nome, uf, municipio FROM licitacoes WHERE id=$1', [id]);
  if (!l) return null;
  const { rows: cnpjs } = await db.query(
    `SELECT e.id, e.cnpj, e.razao_social, e.palavras_chave, coalesce(a.nota, 1) AS nota, coalesce(a.termos, '{}') AS termos, a.motivo,
            i.id AS irrelevante_id,
            EXISTS (SELECT 1 FROM duvida_decisoes d WHERE d.cnpj_id = e.id AND d.licitacao_id = $2 AND d.decisao = 'avaliar') AS da_duvida
       FROM empresa_cnpjs e LEFT JOIN aderencias a ON a.cnpj_id = e.id AND a.licitacao_id = $2
       LEFT JOIN irrelevantes i ON i.cnpj_id = e.id AND i.licitacao_id = $2
      WHERE e.company_id = $1 ORDER BY nota DESC, e.id`, [req.user.company_id, id]);
  // Explica também quais palavras de cada termo encontrado são genéricas.
  const ex = await aderencia.explicar(req.user.company_id, id);
  for (const c of cnpjs) {
    const e = ex.get(c.id);
    if (!c.motivo) c.motivo = e ? e.motivo : 'Nenhum produto/serviço confirmado do CNPJ aparece no edital.';
    c.detalhe = c.termos.map((t) => ({ termo: t, genericas: aderencia.tokens(t).filter((w) => aderencia.generica(w, e && e.perfil)) }));
  }
  const noPerfil = new Set([...ex.values()].flatMap((e) => e.perfil.palavras.flatMap(aderencia.tokens)).map(aderencia.raiz));
  return { l, cnpjs, sugestoesExcluir: palavrasDoObjeto(l.objeto, noPerfil) };
}

router.get('/licitacoes/:id/irrelevante', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const d = Number.isSafeInteger(id) && await dadosIrrelevante(req, id);
    if (!d) return res.status(404).render('erro', { titulo: 'Não encontrada', mensagem: 'Licitação não encontrada.' });
    res.render('irrelevante', { ...d, formatarCnpj: perfil.formatarCnpj, MOTIVOS: require('../catalogo-inteligente').MOTIVOS_IRRELEVANTE });
  } catch (e) { next(e); }
});

router.post('/licitacoes/:id/irrelevante', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.redirect('/licitacoes');
    const { rows: [l] } = await db.query('SELECT id, objeto FROM licitacoes WHERE id=$1', [id]);
    if (!l) return res.redirect('/licitacoes');
    const ids = lista(req.body.cnpj).map(Number).filter(Number.isSafeInteger);
    const { rows: cnpjs } = await db.query(
      `SELECT e.id, a.nota, a.motivo FROM empresa_cnpjs e LEFT JOIN aderencias a ON a.cnpj_id = e.id AND a.licitacao_id = $3
        WHERE e.company_id = $1 AND e.id = ANY($2::int[])`, [req.user.company_id, ids, id]);
    const fracos = lista(req.body.fraco).map((s) => s.slice(0, 80)).slice(0, 20);
    const excluir = lista(req.body.excluir).concat(perfil.parsePalavras(req.body.excluir_outras)).map((s) => s.toLowerCase().slice(0, 80)).slice(0, 20);
    if (!cnpjs.length && !excluir.length) { flash(req, 'erro', 'Escolha pelo menos um CNPJ ou uma palavra para excluir.'); return res.redirect(`/licitacoes/${id}/irrelevante`); }
    const comentario = String(req.body.comentario || '').slice(0, 1000) || null;
    // Motivo escolhido (Catálogo Inteligente, etapa 3): a revisão semanal da IA aprende com ele.
    const MOTIVOS = require('../catalogo-inteligente').MOTIVOS_IRRELEVANTE;
    const motivoTipo = MOTIVOS[req.body.motivo_tipo] ? req.body.motivo_tipo : null;
    // Motivo obrigatório ao marcar CNPJs (dez/2026): 38 de 106 marcações estavam sem motivo, e a IA aprende com ele.
    if (cnpjs.length && !motivoTipo) { flash(req, 'erro', 'Escolha por que este edital não serve (um clique em "Por que não serve?").'); return res.redirect(`/licitacoes/${id}/irrelevante`); }
    const historico = require('../historico');
    const { rows: [antes] } = await db.query('SELECT palavras_excluir FROM companies WHERE id=$1', [req.user.company_id]);
    const { rows: jaMarcados } = await db.query('SELECT cnpj_id FROM irrelevantes WHERE company_id=$1 AND licitacao_id=$2', [req.user.company_id, id]);
    await db.tx(async (c) => {
      for (const k of cnpjs) {
        await c.query(
          `INSERT INTO irrelevantes (company_id, cnpj_id, licitacao_id, user_id, objeto, nota_anterior, motivo_anterior, termos_fracos, excluir, comentario, motivo_tipo)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (cnpj_id, licitacao_id) DO UPDATE SET termos_fracos = EXCLUDED.termos_fracos, excluir = EXCLUDED.excluir,
             comentario = EXCLUDED.comentario, motivo_tipo = EXCLUDED.motivo_tipo, user_id = EXCLUDED.user_id, criado_em = now()`,
          [req.user.company_id, k.id, id, req.user.id, l.objeto, k.nota || 1, k.motivo || null, fracos, excluir, comentario, motivoTipo]);
        await c.query(
          'UPDATE empresa_cnpjs SET termos_fracos = ARRAY(SELECT DISTINCT unnest(termos_fracos || $2::text[])) WHERE id = $1',
          [k.id, fracos]);
        await c.query('DELETE FROM aderencias WHERE cnpj_id = $1 AND licitacao_id = $2', [k.id, id]);
        await duvida.esquecer(c, [{ cnpj_id: k.id, licitacao_id: id }]);
      }
      // Palavras de exclusão: valem para a empresa toda e aparecem em Perfil → Palavras excluídas.
      if (excluir.length) {
        await c.query(
          `UPDATE companies SET palavras_excluir = palavras_excluir || ARRAY(
             SELECT x FROM unnest($2::text[]) AS x WHERE lower(x) <> ALL (SELECT lower(y) FROM unnest(palavras_excluir) AS y))
           WHERE id = $1`, [req.user.company_id, [...new Set(excluir)]]);
        await c.query(
          `INSERT INTO palavras_excluidas_autoria (company_id, palavra, user_id, licitacao_id)
           SELECT $1, x, $3, $4 FROM unnest($2::text[]) AS x ON CONFLICT (company_id, palavra) DO NOTHING`,
          [req.user.company_id, [...new Set(excluir)], req.user.id, id]);
      }
    });
    // Histórico do Perfil: o edital marcado e as palavras excluídas novas.
    if (cnpjs.length) {
      const { rows: nomes } = await db.query('SELECT coalesce(razao_social, cnpj) AS nome FROM empresa_cnpjs WHERE id = ANY($1::int[]) ORDER BY id', [cnpjs.map((k) => k.id)]);
      const novo = cnpjs.some((k) => !jaMarcados.some((j) => j.cnpj_id === k.id));
      await historico.registrar(db, req.user.company_id, req.user, 'marcados', [{
        acao: novo ? 'incluido' : 'modificado', item: String(l.objeto || `Edital ${id}`).slice(0, 300), licitacaoId: id,
        detalhe: [`CNPJ: ${nomes.map((n) => n.nome).join(', ')}`, excluir.length ? `palavras excluídas: ${[...new Set(excluir)].join(', ')}` : '',
          fracos.length ? `não bastam sozinhos: ${fracos.join(', ')}` : '', motivoTipo ? `motivo: ${MOTIVOS[motivoTipo]}` : '', comentario ? `comentário: ${comentario}` : ''].filter(Boolean).join(' · '),
      }]);
    }
    const ja = new Set((antes.palavras_excluir || []).map((y) => y.toLowerCase()));
    await historico.registrar(db, req.user.company_id, req.user, 'excluidas', [...new Set(excluir)].filter((x) => !ja.has(x))
      .map((item) => ({ acao: 'incluido', item, licitacaoId: id, detalhe: 'ao marcar edital como "sem relevância"' })));
    // Editais parecidos (e com as palavras excluídas) saem da lista já: as notas gravadas são refeitas na hora.
    try { await aderencia.reaplicar(req.user.company_id); } catch (e) { console.error('[aderencia] reaplicar', e.message); }
    // Recalcula as notas da empresa já com o aprendizado (em segundo plano).
    aderencia.pontuar({ companyId: req.user.company_id, recalcular: true }).catch((e) => console.error('[aderencia]', e.message));
    const partes = ['editais parecidos com este passam a ter nota 1'];
    if (fracos.length) partes.push(`${fracos.map((t) => `"${t}"`).join(', ')} não dá(ão) mais nota alta sozinho(s)`);
    if (excluir.length) partes.push(`editais com ${excluir.map((t) => `"${t}"`).join(', ')} são excluídos (veja em Perfil → Palavras excluídas)`);
    if (!cnpjs.length) partes.shift(); // só palavras de exclusão
    flash(req, 'ok', `Obrigado! Aprendido${cnpjs.length ? ` para ${cnpjs.length} CNPJ(s)` : ''}: ${partes.join('; ')}. As notas estão sendo recalculadas.`);
    // Comentário vira sugestão na hora: a IA (modelo barato) propõe ajustes do Perfil, que o usuário aceita ou recusa
    // na tela seguinte. Se a IA demorar, as sugestões ficam no Assistente.
    if (comentario && cnpjs.length) {
      const sugestoes = await require('../marcacao-ia').sugerirComPrazo({
        companyId: req.user.company_id, userId: req.user.id, cnpjIds: cnpjs.map((k) => k.id), objeto: l.objeto,
        comentario, motivoTipo, motivoAnterior: (cnpjs.find((k) => k.motivo) || {}).motivo || null,
      });
      if (sugestoes && sugestoes.length) return res.redirect(`/licitacoes/${id}/irrelevante/sugestoes?ids=${sugestoes.map((x) => x.id).join(',')}`);
    }
    res.redirect(voltarParaBusca(req));
  } catch (e) { next(e); }
});

// Volta para a busca de onde o usuário veio (mesmos filtros), ou para a lista padrão.
function voltarParaBusca(req) {
  const busca = req.session.ultimaBusca;
  return typeof busca === 'string' && /^\/licitacoes(\?|$)/.test(busca) ? busca : '/licitacoes';
}

// Sugestões da IA a partir do comentário da marcação "sem relevância" (aceitar/recusar usa a rota do Assistente).
router.get('/licitacoes/:id/irrelevante/sugestoes', requireLogin, async (req, res, next) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 10);
    const { rows: sugestoes } = await db.query(
      "SELECT * FROM perfil_sugestoes WHERE company_id = $1 AND id = ANY($2::int[]) AND origem = 'marcacao' ORDER BY id", [req.user.company_id, ids]);
    if (!sugestoes.length) return res.redirect(voltarParaBusca(req));
    res.render('irrelevante-sugestoes', { sugestoes, licitacaoId: Number(req.params.id) || null, voltar: voltarParaBusca(req) });
  } catch (e) { next(e); }
});

router.post('/licitacoes/:id/irrelevante/desfazer', requireLogin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.redirect('/licitacoes');
    // Desfaz tudo o que esta marcação ensinou: o edital, os termos fracos e as palavras excluídas por ela.
    const d = await require('../aprendizado').desfazer(req.user.company_id, { licitacaoId: id, tirarPalavras: true });
    const historico = require('../historico');
    await historico.registrar(db, req.user.company_id, req.user, 'marcados', await require('../aprendizado').entradasDesfeitas(d.marcacoes, 'marcação desfeita'));
    await historico.registrar(db, req.user.company_id, req.user, 'excluidas',
      d.palavras.map((item) => ({ acao: 'excluido', item, licitacaoId: id, detalhe: 'ao desfazer a marcação "sem relevância" do edital' })));
    const pronto = await require('../aprendizado').recalcularAgora(req.user.company_id);
    const partes = [];
    if (d.palavras.length) partes.push(`palavras excluídas retiradas: ${d.palavras.map((p) => `"${p}"`).join(', ')}`);
    if (d.fracos.length) partes.push(`termos que voltam a valer: ${d.fracos.map((p) => `"${p}"`).join(', ')}`);
    flash(req, 'ok', `Marcação "sem relevância" desfeita${partes.length ? ` (${partes.join('; ')})` : ''}. ${pronto ? 'Notas recalculadas.' : 'As notas estão sendo recalculadas.'}`);
    res.redirect(req.body.voltar === 'perfil' ? '/empresa/perfil#marcados' : `/licitacoes/${id}`);
  } catch (e) { next(e); }
});

// Número ao lado de "Licitações" no menu: quantas licitações a aba "A avaliar" mostra na tela padrão
// (compatíveis com o perfil, aderência mínima 3, só propostas abertas, ainda não acompanhadas).
// A consulta é a mesma da tela; o resultado fica em cache por empresa para não pesar em toda página.
const novas = {
  VALIDADE: 2 * 60 * 1000,
  cache: new Map(), // company_id -> { em, n }
  guardar(companyId, n) { this.cache.set(companyId, { em: Date.now(), n }); },
  limpar(companyId) { if (companyId === undefined) this.cache.clear(); else this.cache.delete(companyId); },
  async contar(companyId) {
    const c = this.cache.get(companyId);
    if (c && Date.now() - c.em < this.VALIDADE) return c.n;
    let n = 0;
    if (await temPerfil(companyId)) {
      const p = { abertas: '1', compat: '1', aderencia_min: '3' };
      const { where, values } = whereCompleto(p, companyId, [], { acompanhados: true });
      values.push(companyId);
      const { rows: [r] } = await db.query(
        `SELECT count(*)::int AS n FROM licitacoes l LEFT JOIN favoritos f ON f.licitacao_id = l.id AND f.company_id = $${values.length}
          ${where} AND NOT ${JA_DECIDIDO_SQL}`, values);
      n = r.n;
    }
    this.guardar(companyId, n);
    return n;
  },
};

// P8/P9: "Acompanhamento" no menu também fica em cache curto, antes era um count(*) em toda página. A permissão
// por CNPJ muda por usuário, então a chave é empresa+usuário; limpa junto com `novas` a cada alteração.
const acomp = {
  VALIDADE: 2 * 60 * 1000,
  cache: new Map(), // `${company}:${user}` -> { em, n }
  limpar(companyId) {
    if (companyId === undefined) return this.cache.clear();
    for (const k of this.cache.keys()) if (k.startsWith(`${companyId}:`)) this.cache.delete(k);
  },
  async contar(user) {
    const chave = `${user.company_id}:${user.id}`;
    const c = this.cache.get(chave);
    if (c && Date.now() - c.em < this.VALIDADE) return c.n;
    const { rows: [r] } = await db.query(
      `SELECT count(*)::int AS n FROM favoritos f WHERE company_id = $1 AND status <> 'descartada' ${usuarioCnpjs.filtroSql(user, 'f', 2)}`,
      [user.company_id, user.id]);
    this.cache.set(chave, { em: Date.now(), n: r.n });
    return r.n;
  },
};

// Quantos editais a empresa está acompanhando (número ao lado de "Acompanhamento" no menu). Descartados não contam.
// Também calcula as licitações novas (número ao lado de "Licitações", ver `novas` acima).
async function contador(req, res, next) {
  res.locals.emAcompanhamento = 0;
  res.locals.licitacoesNovas = 0;
  if (!req.user) return next();
  // Qualquer alteração feita pela empresa (acompanhar, descartar, mudar o perfil...) pode mudar a contagem.
  if (req.method !== 'GET') { novas.limpar(req.user.company_id); acomp.limpar(req.user.company_id); return next(); }
  if (!ehPagina(req)) return next();
  try {
    res.locals.emAcompanhamento = await acomp.contar(req.user);
    try { res.locals.licitacoesNovas = await novas.contar(req.user.company_id); } catch (e) { console.error('[menu] licitações novas:', e.message); }
    next();
  } catch (e) { next(e); }
}

module.exports = router;
module.exports.contador = contador;
module.exports.whereCompleto = whereCompleto;
module.exports.contarDuvida = contarDuvida;
module.exports.novas = novas;
