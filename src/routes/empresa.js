'use strict';
// Gestão da empresa: usuários (somente o administrador) e perfil de busca (CNPJs e palavras-chave).
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db');
const perfil = require('../perfil');
const catalogo = require('../catalogo');
const aderencia = require('../aderencia');
const { requireLogin, requireCompanyAdmin, flash } = require('../middleware');

const router = express.Router();
router.use('/empresa', requireLogin);

const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const senhaTemporaria = () => crypto.randomBytes(6).toString('base64url');
const aprendizado = require('../aprendizado');
const historico = require('../historico');
const registrar = (req, secao, entradas, q = db) => historico.registrar(q, req.user.company_id, req.user, secao, entradas);
const recalcular = (companyId) => aderencia.pontuar({ companyId, recalcular: true }).catch((e) => console.error('[aderencia]', e.message));

// ---------- Usuários ----------
router.get('/empresa/usuarios', requireCompanyAdmin, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      'SELECT id, name, email, role, active, last_login_at, created_at, equipe_analise, equipe_juridica, gerente_bid, totp_desde FROM users WHERE company_id=$1 ORDER BY role, name',
      [req.user.company_id],
    );
    // CNPJs da empresa e em quais cada usuário está habilitado (o administrador vê e altera de todos).
    const { rows: cnpjs } = await db.query('SELECT id, cnpj, razao_social FROM empresa_cnpjs WHERE company_id=$1 ORDER BY razao_social NULLS LAST, id', [req.user.company_id]);
    const { rows: hab } = await db.query(
      'SELECT uc.user_id, uc.cnpj_id, uc.pode_editar FROM usuario_cnpjs uc JOIN users u ON u.id = uc.user_id WHERE u.company_id = $1', [req.user.company_id]);
    for (const u of rows) {
      u.cnpjs = new Set(hab.filter((h) => h.user_id === u.id).map((h) => h.cnpj_id));
      u.cnpjsEditar = new Set(hab.filter((h) => h.user_id === u.id && h.pode_editar).map((h) => h.cnpj_id));
    }
    res.render('usuarios', { cnpjs, formatarCnpj: perfil.formatarCnpj, usuarios: rows, novaSenha: req.session.novaSenha || null, emailConfigurado: require('../email').configurado() });
    delete req.session.novaSenha;
  } catch (e) { next(e); }
});

router.post('/empresa/usuarios', requireCompanyAdmin, async (req, res, next) => {
  const nome = String(req.body.nome || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!nome || !emailOk(email)) { flash(req, 'erro', 'Informe nome e e-mail válidos.'); return res.redirect('/empresa/usuarios'); }
  try {
    const senha = senhaTemporaria();
    const eq = equipesDoForm(req.body);
    const { rows: [novo] } = await db.query(
      `INSERT INTO users (company_id, name, email, password_hash, role, must_change_password, equipe_analise, equipe_juridica, gerente_bid, email_confirmado, senha_temporaria_ate)
       VALUES ($1, $2, $3, $4, 'member', true, $5, $6, $7, false, now() + interval '48 hours') RETURNING id`,
      [req.user.company_id, nome, email, await bcrypt.hash(senha, 10), eq.analise, eq.juridica, eq.gerente],
    );
    // Usuário novo começa habilitado em todos os CNPJs da empresa; ele (ou o administrador) ajusta depois.
    await db.query('INSERT INTO usuario_cnpjs (user_id, cnpj_id) SELECT $1, id FROM empresa_cnpjs WHERE company_id = $2', [novo.id, req.user.company_id]);
    // E-mail de boas-vindas com a senha temporária (troca obrigatória no primeiro acesso).
    const env = await require('../notificacoes').boasVindas({ nome, email, senha, empresa: req.user.company_name, por: req.user.name });
    // A senha só foi para o e-mail: quem entrar com ela provou que o endereço é seu.
    if (env.ok) await db.query('UPDATE users SET email_confirmado = true WHERE id = $1', [novo.id]);
    if (env.ok) flash(req, 'ok', `Usuário ${email} criado. Enviamos a senha temporária por e-mail (vale por 48 horas).`);
    else {
      req.session.novaSenha = { email, senha };
      flash(req, 'aviso', `Usuário ${email} criado, mas o e-mail não foi enviado (${env.status === 'nao_configurado' ? 'envio de e-mail não configurado' : 'falha no envio'}). Passe a senha abaixo para a pessoa.`);
    }
  } catch (e) {
    if (e.code === '23505') flash(req, 'erro', 'Este e-mail já está cadastrado na plataforma.');
    else return next(e);
  }
  res.redirect('/empresa/usuarios');
});

// Equipes marcadas no formulário (Análise Inicial, Jurídica, Gerente do bid).
const equipesDoForm = (b) => {
  const l = [].concat(b.equipe || []);
  return { analise: l.includes('analise'), juridica: l.includes('juridica'), gerente: l.includes('gerente') };
};

router.post('/empresa/usuarios/:id/equipes', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    const viaFetch = req.get('x-requested-with') === 'fetch';
    if (!u) return viaFetch ? res.status(404).json({ ok: false, mensagem: 'Usuário não encontrado.' }) : res.status(404).end();
    const eq = equipesDoForm(req.body);
    await db.query('UPDATE users SET equipe_analise=$2, equipe_juridica=$3, gerente_bid=$4 WHERE id=$1', [u.id, eq.analise, eq.juridica, eq.gerente]);
    // A tela de usuários salva cada caixa na hora (public/equipes.js), sem recarregar a página.
    if (viaFetch) return res.json({ ok: true, mensagem: 'Salvo' });
    flash(req, 'ok', `Equipes de ${u.name} atualizadas.`);
    res.redirect('/empresa/usuarios');
  } catch (e) { next(e); }
});

// CNPJs em que o usuário está habilitado (o administrador altera de qualquer usuário da empresa).
// cnpj = vê os acompanhamentos desse CNPJ; editar = também edita (o formulário sempre manda o campo _editar).
router.post('/empresa/usuarios/:id/cnpjs', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    const viaFetch = req.get('x-requested-with') === 'fetch';
    if (!u) return viaFetch ? res.status(404).json({ ok: false, mensagem: 'Usuário não encontrado.' }) : res.status(404).end();
    await require('../usuarioCnpjs').definir(req.user.company_id, u.id, req.body.cnpj, undefined, req.body._editar ? (req.body.editar || []) : undefined);
    if (viaFetch) return res.json({ ok: true, mensagem: 'Salvo' });
    flash(req, 'ok', `CNPJs de ${u.name} atualizados.`);
    res.redirect('/empresa/usuarios');
  } catch (e) { next(e); }
});

// Carrega um usuário da MESMA empresa (isolamento entre empresas).
async function alvo(req) {
  const { rows } = await db.query('SELECT * FROM users WHERE id=$1 AND company_id=$2', [Number(req.params.id), req.user.company_id]);
  return rows[0];
}

router.post('/empresa/usuarios/:id/ativo', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    if (!u) return res.status(404).end();
    if (u.role === 'admin') flash(req, 'erro', 'O administrador não pode ser desativado. Transfira a administração antes.');
    else {
      await db.query('UPDATE users SET active = NOT active WHERE id=$1', [u.id]);
      flash(req, 'ok', `Usuário ${u.active ? 'desativado' : 'reativado'}.`);
    }
    res.redirect('/empresa/usuarios');
  } catch (e) { next(e); }
});

router.post('/empresa/usuarios/:id/senha', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    if (!u) return res.status(404).end();
    const senha = senhaTemporaria();
    await db.query("UPDATE users SET password_hash=$2, must_change_password=true, sem_senha=false, senha_temporaria_ate=now() + interval '48 hours' WHERE id=$1", [u.id, await bcrypt.hash(senha, 10)]);
    await db.query("DELETE FROM session WHERE (sess->>'userId')::int = $1", [u.id]);
    const env = await require('../notificacoes').boasVindas({ nome: u.name, email: u.email, senha, empresa: req.user.company_name, por: req.user.name, nova: true });
    if (env.ok) flash(req, 'ok', `Nova senha temporária enviada por e-mail para ${u.email}.`);
    else req.session.novaSenha = { email: u.email, senha };
    res.redirect('/empresa/usuarios');
  } catch (e) { next(e); }
});

// Pessoa que perdeu o celular e os códigos de reserva: o administrador desliga e ela entra só com a senha.
router.post('/empresa/usuarios/:id/duas-etapas', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    if (!u) return res.status(404).end();
    if (u.role === 'admin') flash(req, 'erro', 'A verificação do administrador só é desligada por ele, em Minha conta.');
    else {
      await require('../duas-etapas').desligar(u.id);
      flash(req, 'ok', `Verificação em duas etapas de ${u.name} desligada.`);
    }
    res.redirect('/empresa/usuarios');
  } catch (e) { next(e); }
});

router.post('/empresa/usuarios/:id/excluir', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    if (!u) return res.status(404).end();
    if (u.role === 'admin') flash(req, 'erro', 'O administrador não pode ser excluído.');
    else { await db.query('DELETE FROM users WHERE id=$1', [u.id]); flash(req, 'ok', 'Usuário excluído.'); }
    res.redirect('/empresa/usuarios');
  } catch (e) { next(e); }
});

// Transfere a administração: a empresa continua com exatamente UM administrador.
router.post('/empresa/usuarios/:id/transferir', requireCompanyAdmin, async (req, res, next) => {
  try {
    const u = await alvo(req);
    if (!u || u.id === req.user.id) return res.redirect('/empresa/usuarios');
    const { rows: [eu] } = await db.query('SELECT password_hash, sem_senha FROM users WHERE id=$1', [req.user.id]);
    if (!(await bcrypt.compare(String(req.body.senha || ''), eu.password_hash))) {
      flash(req, 'erro', eu.sem_senha ? 'Você ainda não tem senha no LicitaOK. Crie uma em Minha conta e tente de novo.' : 'Senha incorreta. A administração não foi transferida.');
      return res.redirect('/empresa/usuarios');
    }
    if (!u.active) { flash(req, 'erro', 'Reative o usuário antes de torná-lo administrador.'); return res.redirect('/empresa/usuarios'); }
    await db.tx(async (c) => {
      await c.query("UPDATE users SET role='member' WHERE id=$1", [req.user.id]);
      await c.query("UPDATE users SET role='admin' WHERE id=$1", [u.id]);
    });
    flash(req, 'ok', `${u.name} agora é o administrador da empresa.`);
    res.redirect('/licitacoes');
  } catch (e) { next(e); }
});

// ---------- Perfil de busca ----------
router.get('/empresa/perfil', async (req, res, next) => {
  try {
    const [{ rows: [empresa] }, { rows: cnpjs }] = await Promise.all([
      db.query('SELECT * FROM companies WHERE id=$1', [req.user.company_id]),
      db.query('SELECT * FROM empresa_cnpjs WHERE company_id=$1 ORDER BY id', [req.user.company_id]),
    ]);
    const sugestoes = perfil.sugerirPalavras(cnpjs.flatMap((c) => c.cnaes || []));
    const { sem } = require('../sources/text');
    const atuais = new Set((empresa.palavras_chave || []).map(sem));
    // Palavras excluídas: da empresa e (versões anteriores) por CNPJ, com quantas licitações da base contêm cada uma.
    const { prefixQuery, tokens } = require('../aderencia');
    const excluidas = [
      ...(empresa.palavras_excluir || []).map((palavra) => ({ palavra })),
      ...cnpjs.flatMap((c) => (c.palavras_excluir || []).map((palavra) => ({ palavra, cnpjId: c.id, cnpj: c.razao_social || perfil.formatarCnpj(c.cnpj) }))),
    ];
    // P1: contar quantas licitações contêm cada palavra excluída numa única consulta, não ~100 seguidas.
    const primeiras = excluidas.slice(0, 100);
    const consultas = primeiras.map((x) => prefixQuery(tokens(x.palavra), '&'));
    const comQ = consultas.map((q, i) => ({ q, i })).filter((e) => e.q);
    primeiras.forEach((x, i) => { if (!consultas[i]) x.qtd = null; });
    if (comQ.length) {
      const { rows: contagens } = await db.query(
        `SELECT ord, (SELECT count(*)::int FROM licitacoes WHERE busca_simples @@ to_tsquery('simple', q.tq)) AS n
           FROM unnest($1::text[]) WITH ORDINALITY AS q(tq, ord)`, [comQ.map((e) => e.q)]);
      const porOrd = new Map(contagens.map((r) => [Number(r.ord), r.n])); // ord (bigint) volta como texto; 1-based
      comQ.forEach((e, k) => { primeiras[e.i].qtd = porOrd.get(k + 1) ?? null; });
    }
    // Editais marcados como "sem relevância" (um por edital), para desfazer daqui.
    const { rows: marc } = await db.query(
      `SELECT i.licitacao_id, i.objeto, i.criado_em, i.excluir, i.termos_fracos, i.comentario, u.name AS autor,
              coalesce(e.razao_social, e.cnpj) AS cnpj
         FROM irrelevantes i JOIN empresa_cnpjs e ON e.id = i.cnpj_id LEFT JOIN users u ON u.id = i.user_id
        WHERE i.company_id = $1 ORDER BY i.criado_em DESC LIMIT 500`, [req.user.company_id]);
    const porEdital = new Map();
    for (const r of marc) {
      const m = porEdital.get(r.licitacao_id) || { licitacao_id: r.licitacao_id, objeto: r.objeto, cnpjs: new Set(), excluir: new Set(), fracos: new Set(), comentarios: new Set(), autores: new Map() };
      m.cnpjs.add(r.cnpj); (r.excluir || []).forEach((x) => m.excluir.add(x)); (r.termos_fracos || []).forEach((x) => m.fracos.add(x));
      if (r.comentario) m.comentarios.add(r.comentario);
      // Quem marcou e quando (a mais recente de cada usuário; vários CNPJs podem ter sido marcados por pessoas diferentes).
      const nome = r.autor || 'Usuário removido';
      if (!m.autores.has(nome)) m.autores.set(nome, r.criado_em);
      porEdital.set(r.licitacao_id, m);
    }
    const marcados = [...porEdital.values()].map((m) => ({
      ...m, cnpjs: [...m.cnpjs], excluir: [...m.excluir], fracos: [...m.fracos], comentarios: [...m.comentarios],
      autores: [...m.autores].map(([nome, em]) => ({ nome, em })),
    }));
    res.render('perfil', {
      empresa, cnpjs, formatarCnpj: perfil.formatarCnpj, excluidas, marcados,
      sugestoes: sugestoes.filter((s) => !atuais.has(sem(s))),
      pendentes: cnpjs.some((c) => !c.atualizado_em),
    });
  } catch (e) { next(e); }
});

router.post('/empresa/perfil/palavras', async (req, res, next) => {
  try {
    const { UFS } = require('../sources/modalidades');
    const ufs = [].concat(req.body.ufs || []).filter((u) => UFS.includes(u));
    const { rows: [antes] } = await db.query('SELECT palavras_chave, ufs_interesse FROM companies WHERE id=$1', [req.user.company_id]);
    const palavras = perfil.parsePalavras(req.body.palavras_chave);
    await registrar(req, 'palavras', historico.diferencas(antes.palavras_chave, palavras));
    await registrar(req, 'ufs', historico.diferencas(antes.ufs_interesse, ufs, 'UF '));
    await db.query('UPDATE companies SET palavras_chave=$2, ufs_interesse=$3 WHERE id=$1',
      [req.user.company_id, palavras, ufs]);
    recalcular(req.user.company_id);
    flash(req, 'ok', 'Perfil de busca atualizado. As notas de aderência estão sendo recalculadas.');
    res.redirect('/empresa/perfil');
  } catch (e) { next(e); }
});

// ---------- Palavras excluídas (empresa toda; e as antigas por CNPJ) ----------
router.post('/empresa/perfil/excluidas', async (req, res, next) => {
  try {
    const novas = perfil.parsePalavras(req.body.palavras).map((s) => s.toLowerCase());
    if (novas.length) {
      const { rows: [antes] } = await db.query('SELECT palavras_excluir FROM companies WHERE id=$1', [req.user.company_id]);
      const ja = new Set((antes.palavras_excluir || []).map((y) => y.toLowerCase()));
      await registrar(req, 'excluidas', [...new Set(novas)].filter((x) => !ja.has(x)).map((item) => ({ acao: 'incluido', item })));
      await db.query(
        `UPDATE companies SET palavras_excluir = palavras_excluir || ARRAY(
           SELECT x FROM unnest($2::text[]) AS x WHERE lower(x) <> ALL (SELECT lower(y) FROM unnest(palavras_excluir) AS y))
         WHERE id = $1`, [req.user.company_id, novas]);
      await db.query(
        `INSERT INTO palavras_excluidas_autoria (company_id, palavra, user_id)
         SELECT $1, x, $3 FROM unnest($2::text[]) AS x ON CONFLICT (company_id, palavra) DO NOTHING`,
        [req.user.company_id, [...new Set(novas)], req.user.id]);
      recalcular(req.user.company_id);
      flash(req, 'ok', `Palavra(s) excluída(s): ${novas.join(', ')}. As notas estão sendo recalculadas.`);
    }
    res.redirect('/empresa/perfil#excluidas');
  } catch (e) { next(e); }
});

router.post('/empresa/perfil/excluidas/remover', async (req, res, next) => {
  try {
    const palavra = String(req.body.palavra || '');
    const cnpjId = Number(req.body.cnpj_id) || null;
    if (cnpjId) {
      await db.query('UPDATE empresa_cnpjs SET palavras_excluir = array_remove(palavras_excluir, $3) WHERE id = $1 AND company_id = $2',
        [cnpjId, req.user.company_id, palavra]);
    } else {
      await db.query('UPDATE companies SET palavras_excluir = array_remove(palavras_excluir, $2) WHERE id = $1', [req.user.company_id, palavra]);
      await db.query('DELETE FROM palavras_excluidas_autoria WHERE company_id = $1 AND palavra = lower($2)', [req.user.company_id, palavra]);
    }
    // As marcações "sem relevância" que excluíram esta palavra também são desfeitas; senão o próprio
    // edital (e os parecidos com ele) continuariam com nota 1 mesmo sem a palavra.
    const d = await aprendizado.desfazer(req.user.company_id, { palavra });
    const editais = [...new Set(d.marcacoes.map((m) => Number(m.licitacao_id)))];
    let doCnpj = '';
    if (cnpjId) {
      const { rows: [k] } = await db.query('SELECT cnpj, razao_social FROM empresa_cnpjs WHERE id=$1 AND company_id=$2', [cnpjId, req.user.company_id]);
      doCnpj = k ? `só para ${k.razao_social || perfil.formatarCnpj(k.cnpj)}` : '';
    }
    await registrar(req, 'excluidas', [{ acao: 'excluido', item: palavra, detalhe: doCnpj || null }]);
    await registrar(req, 'marcados', await aprendizado.entradasDesfeitas(d.marcacoes, `desfeita ao remover a palavra excluída "${palavra}"`));
    const extra = editais.length ? ` Também foram desfeitas ${editais.length} marcação(ões) "sem relevância" feitas com ela.` : '';
    if (req.get('x-requested-with') === 'fetch') {
      // Tela do perfil (JS): a palavra some na hora e o recálculo das notas segue em segundo plano.
      recalcular(req.user.company_id);
      return res.json({ ok: true, editais, mensagem: `"${palavra}" não é mais palavra excluída.${extra} As notas estão sendo recalculadas; em instantes os editais com esta palavra voltam às listas.` });
    }
    // Sem JS: espera um pouco o recálculo, mas não segura a tela.
    const pronto = await aprendizado.recalcularAgora(req.user.company_id, 3000);
    flash(req, 'ok', `"${palavra}" não é mais palavra excluída.${extra} ${pronto ? 'Notas recalculadas: os editais com esta palavra voltaram.' : 'As notas estão sendo recalculadas (pode levar alguns instantes).'}`);
    res.redirect('/empresa/perfil#excluidas');
  } catch (e) {
    if (req.get('x-requested-with') === 'fetch') { console.error('[excluidas]', e.message); return res.status(500).json({ ok: false, mensagem: 'Não foi possível remover a palavra. Tente de novo.' }); }
    next(e);
  }
});

router.post('/empresa/perfil/especiais', async (req, res, next) => {
  try {
    const novas = perfil.parsePalavras(req.body.palavras_especiais);
    const { rows: [antes] } = await db.query('SELECT palavras_especiais FROM companies WHERE id=$1', [req.user.company_id]);
    await registrar(req, 'especiais', historico.diferencas(antes.palavras_especiais, novas));
    await db.query('UPDATE companies SET palavras_especiais=$2 WHERE id=$1', [req.user.company_id, novas]);
    recalcular(req.user.company_id);
    flash(req, 'ok', 'Palavras especiais salvas. As notas de aderência estão sendo recalculadas.');
    res.redirect('/empresa/perfil#especiais');
  } catch (e) { next(e); }
});

router.post('/empresa/perfil/combinacoes', async (req, res, next) => {
  try {
    const linhas = aderencia.parseCombinacoes(req.body.palavras_combinadas);
    const { rows: [antes] } = await db.query('SELECT palavras_combinadas FROM companies WHERE id=$1', [req.user.company_id]);
    await registrar(req, 'combinacoes', historico.diferencas(antes.palavras_combinadas, linhas));
    await db.query('UPDATE companies SET palavras_combinadas=$2 WHERE id=$1', [req.user.company_id, linhas]);
    const pronto = await require('../aprendizado').recalcularAgora(req.user.company_id);
    flash(req, 'ok', `${linhas.length} combinação(ões) salva(s). ${pronto ? 'Notas recalculadas.' : 'As notas estão sendo recalculadas.'}`);
    res.redirect('/empresa/perfil#combinacoes');
  } catch (e) { next(e); }
});

router.post('/empresa/perfil/licitante', async (req, res, next) => {
  try {
    const p = require('../licitante').prefsDoForm(req.body);
    const { rows: [antes] } = await db.query(
      'SELECT licitante_classificacoes, licitante_esferas, licitante_administracoes, licitante_modalidades FROM companies WHERE id=$1', [req.user.company_id]);
    const { MODALIDADES_FILTRO } = require('../sources/modalidades');
    const nomeMod = (l) => (l || []).map((m) => MODALIDADES_FILTRO[m] || String(m));
    await registrar(req, 'licitante', [
      ...historico.diferencas(antes.licitante_classificacoes, p.classificacoes, 'Classificação jurídica: '),
      ...historico.diferencas(antes.licitante_esferas, p.esferas, 'Esfera: '),
      ...historico.diferencas(antes.licitante_administracoes, p.administracoes, 'Administração pública: '),
      ...historico.diferencas(nomeMod(antes.licitante_modalidades), nomeMod(p.modalidades), 'Modalidade: '),
    ]);
    await db.query('UPDATE companies SET licitante_classificacoes=$2, licitante_esferas=$3, licitante_administracoes=$4, licitante_modalidades=$5 WHERE id=$1',
      [req.user.company_id, p.classificacoes, p.esferas, p.administracoes, p.modalidades]);
    recalcular(req.user.company_id);
    flash(req, 'ok', 'Perfil do licitante atualizado. As notas de aderência estão sendo recalculadas.');
    res.redirect('/empresa/perfil#licitante');
  } catch (e) { next(e); }
});

router.post('/empresa/perfil/sugestoes', async (req, res, next) => {
  try {
    const escolhidas = [].concat(req.body.sugestao || []).map(String);
    if (escolhidas.length) {
      const { rows: [antes] } = await db.query('SELECT palavras_chave FROM companies WHERE id=$1', [req.user.company_id]);
      await perfil.mesclarPalavras(req.user.company_id, escolhidas);
      const { rows: [depois] } = await db.query('SELECT palavras_chave FROM companies WHERE id=$1', [req.user.company_id]);
      await registrar(req, 'palavras', historico.diferencas(antes.palavras_chave, depois.palavras_chave)
        .map((e) => ({ ...e, detalhe: 'sugestão dos CNAEs' })));
      recalcular(req.user.company_id);
    }
    flash(req, 'ok', `${escolhidas.length} palavra(s) adicionada(s) ao perfil.`);
    res.redirect('/empresa/perfil');
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs', requireCompanyAdmin, async (req, res, next) => {
  try {
    const lista = perfil.extrairCnpjs(req.body.cnpjs);
    if (!lista.length) { flash(req, 'erro', 'Nenhum CNPJ encontrado no texto.'); return res.redirect('/empresa/perfil'); }
    const { rows: ja } = await db.query('SELECT cnpj FROM empresa_cnpjs WHERE company_id=$1', [req.user.company_id]);
    const r = await perfil.adicionarCnpjs(req.user.company_id, lista);
    const existentes = new Set(ja.map((k) => k.cnpj));
    const novos = [...new Set(lista.filter(perfil.cnpjValido))].filter((k) => !existentes.has(k));
    if (novos.length) {
      // Quem cadastra o CNPJ já fica habilitado nele (os demais usuários escolhem em Minha conta).
      await db.query(
        `INSERT INTO usuario_cnpjs (user_id, cnpj_id) SELECT $1, id FROM empresa_cnpjs WHERE company_id = $2 AND cnpj = ANY($3::text[])
         ON CONFLICT DO NOTHING`, [req.user.id, req.user.company_id, novos]);
      const { rows: dados } = await db.query('SELECT cnpj, razao_social FROM empresa_cnpjs WHERE company_id=$1 AND cnpj = ANY($2::text[])', [req.user.company_id, novos]);
      await registrar(req, 'cnpjs', dados.map((k) => ({ acao: 'incluido', item: perfil.formatarCnpj(k.cnpj), detalhe: k.razao_social })));
    }
    if (r.invalidos.length) flash(req, 'erro', `CNPJ(s) inválido(s): ${r.invalidos.map(perfil.formatarCnpj).join(', ')}`);
    if (r.adicionados) flash(req, 'ok', `${r.adicionados} CNPJ(s) adicionado(s); ${r.consultados} consultado(s) na Receita.`);
    res.redirect('/empresa/perfil');
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/atualizar', requireCompanyAdmin, async (req, res, next) => {
  try {
    const { rows: [c] } = await db.query('SELECT cnpj FROM empresa_cnpjs WHERE id=$1 AND company_id=$2', [Number(req.params.id), req.user.company_id]);
    if (c) {
      const d = await perfil.atualizarCnpj(req.user.company_id, c.cnpj);
      flash(req, d ? 'ok' : 'erro', d ? 'Dados do CNPJ atualizados.' : 'Não foi possível consultar o CNPJ agora. Tente mais tarde.');
    }
    res.redirect('/empresa/perfil');
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/excluir', requireCompanyAdmin, async (req, res, next) => {
  try {
    const { rows: [k] } = await db.query('DELETE FROM empresa_cnpjs WHERE id=$1 AND company_id=$2 RETURNING cnpj, razao_social', [Number(req.params.id), req.user.company_id]);
    if (k) await registrar(req, 'cnpjs', [{ acao: 'excluido', item: perfil.formatarCnpj(k.cnpj), detalhe: k.razao_social }]);
    flash(req, 'ok', 'CNPJ removido.');
    res.redirect('/empresa/perfil');
  } catch (e) { next(e); }
});

const nomeCnpj = (c) => `${perfil.formatarCnpj(c.cnpj)}${c.razao_social ? ` · ${c.razao_social}` : ''}`;

// ---------- Histórico de modificação de cada caixa do Perfil ----------
// Painel de acerto da seleção: por CNPJ e regra, quantos editais com nota foram acompanhados x marcados "sem relevância".
router.get('/empresa/perfil/acerto', async (req, res, next) => {
  try {
    const usuarioCnpjs = require('../usuarioCnpjs');
    const cnpjIds = req.user.role === 'admin' ? null
      : (await usuarioCnpjs.habilitados(req.user.company_id, req.user.id)).map((c) => c.id);
    const dias = [30, 60, 90].includes(Number(req.query.dias)) ? Number(req.query.dias) : 30;
    const dados = await require('../acerto').painel(req.user.company_id, { dias, cnpjIds });
    const semantica = await require('../semantica').situacao(req.user.company_id, cnpjIds).catch(() => null);
    res.render('acerto', { ...dados, semantica });
  } catch (e) { next(e); }
});

router.get('/empresa/perfil/historico/:secao', async (req, res, next) => {
  try {
    const secao = req.params.secao;
    if (!historico.SECOES[secao]) return res.redirect('/empresa/perfil');
    const itens = await historico.listar(req.user.company_id, secao);
    const dados = { secao, titulo: historico.SECOES[secao], itens, ACOES: historico.ACOES, parcial: req.query.parcial === '1' };
    if (dados.parcial) return res.render('partials/historico', dados);
    res.render('historico', dados);
  } catch (e) { next(e); }
});

// ---------- Produtos e serviços de cada CNPJ (palavras-chave + categorias CATMAT/CATSER) ----------
async function cnpjDaEmpresa(req) {
  const { rows: [c] } = await db.query('SELECT * FROM empresa_cnpjs WHERE id=$1 AND company_id=$2', [Number(req.params.id), req.user.company_id]);
  return c;
}

router.get('/empresa/cnpjs/:id', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    const { rows: categorias } = await db.query('SELECT * FROM cnpj_categorias WHERE cnpj_id=$1 ORDER BY tipo, nome', [c.id]);
    const q = String(req.query.q || '').trim();
    const tipo = ['material', 'servico'].includes(req.query.tipo) ? req.query.tipo : null;
    const resultados = q ? await catalogo.buscar(q, { tipo }) : [];
    const escolhidas = new Set(categorias.map((k) => `${k.tipo}|${k.codigo}`));
    const { rows: [{ n: tamCatalogo }] } = await db.query('SELECT count(*)::int AS n FROM catalogo');
    const sug = req.session.sugestoes && req.session.sugestoes.cnpjId === c.id ? req.session.sugestoes : null;
    const { rows: irrelevantes } = await db.query(
      `SELECT i.licitacao_id, i.objeto, i.criado_em, i.comentario, i.excluir, u.name AS autor FROM irrelevantes i
         LEFT JOIN users u ON u.id = i.user_id WHERE i.cnpj_id = $1 ORDER BY i.criado_em DESC LIMIT 100`, [c.id]);
    res.render('cnpj', {
      c, categorias, irrelevantes, q, tipo, tamCatalogo, formatarCnpj: perfil.formatarCnpj,
      resultados: resultados.filter((r) => !escolhidas.has(`${r.tipo}|${r.codigo}`)),
      sug: sug && { ...sug, categorias: sug.categorias.filter((r) => !escolhidas.has(`${r.tipo}|${r.codigo}`)) },
      // Sugestões das atividades (CNAE) ainda não confirmadas pelo usuário.
      cnaeSug: (() => {
        const { sem } = require('../sources/text');
        const atuais = new Set((c.palavras_chave || []).map(sem));
        return perfil.sugerirPalavras(c.cnaes || []).filter((s) => !atuais.has(sem(s)));
      })(),
    });
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/site', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    let site = String(req.body.site || '').trim();
    if (site && !/^https?:\/\//i.test(site)) site = `https://${site}`;
    try { if (site) new URL(site); } catch { flash(req, 'erro', 'Endereço do site inválido.'); return res.redirect(`/empresa/cnpjs/${c.id}`); }
    await db.query('UPDATE empresa_cnpjs SET site=$2 WHERE id=$1', [c.id, site || null]);
    // Analisa o site e os CNAEs e guarda as sugestões na sessão para o usuário revisar.
    const r = await catalogo.sugerir(c.id);
    req.session.sugestoes = { cnpjId: c.id, categorias: r.categorias.slice(0, 40), termosSite: r.termosSite.slice(0, 30), erroSite: r.erroSite || null };
    if (r.catalogoVazio) flash(req, 'aviso', 'O catálogo CATMAT/CATSER ainda não foi importado. Peça ao administrador da plataforma para importar em Plataforma > Catálogo.');
    else if (r.erroSite) flash(req, 'aviso', `Não consegui ler o site (${r.erroSite}). As sugestões abaixo usam só as atividades (CNAEs).`);
    else flash(req, 'ok', `${r.categorias.length} categoria(s) sugerida(s). Marque as que se aplicam.`);
    res.redirect(`/empresa/cnpjs/${c.id}#sugestoes`);
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/categorias', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    const { rows: catAntes } = await db.query('SELECT tipo, codigo FROM cnpj_categorias WHERE cnpj_id=$1', [c.id]);
    const n = await catalogo.adicionarCategorias(c.id, [].concat(req.body.cat || []));
    const termos = [].concat(req.body.termo || []).map(String).filter(Boolean);
    const tinha = new Set(catAntes.map((k) => `${k.tipo}|${k.codigo}`));
    const { rows: catDepois } = await db.query('SELECT tipo, codigo, nome FROM cnpj_categorias WHERE cnpj_id=$1', [c.id]);
    await registrar(req, 'cnpjs', [
      ...catDepois.filter((k) => !tinha.has(`${k.tipo}|${k.codigo}`))
        .map((k) => ({ acao: 'modificado', item: nomeCnpj(c), detalhe: `categoria ${k.tipo === 'servico' ? 'CATSER' : 'CATMAT'} incluída: ${k.codigo} ${k.nome}` })),
      ...historico.diferencas(c.palavras_chave, [...new Map([...(c.palavras_chave || []), ...termos].map((p) => [require('../sources/text').sem(p), p])).values()])
        .filter((e) => e.acao === 'incluido').map((e) => ({ acao: 'modificado', item: nomeCnpj(c), detalhe: `produto/serviço incluído: ${e.item}` })),
    ]);
    if (termos.length) {
      const atuais = new Map((c.palavras_chave || []).map((p) => [require('../sources/text').sem(p), p]));
      for (const t of termos) atuais.set(require('../sources/text').sem(t), t);
      await db.query('UPDATE empresa_cnpjs SET palavras_chave=$2, pontuado_ate=NULL WHERE id=$1', [c.id, [...atuais.values()]]);
    }
    recalcular(req.user.company_id);
    flash(req, 'ok', `${n} categoria(s) e ${termos.length} termo(s) incluídos.`);
    res.redirect(`/empresa/cnpjs/${c.id}${req.body.voltar_q ? `?q=${encodeURIComponent(req.body.voltar_q)}` : ''}`);
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/categorias/remover', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    const { rows: [cat] } = await db.query('SELECT tipo, codigo, nome FROM cnpj_categorias WHERE cnpj_id=$1 AND tipo=$2 AND codigo=$3', [c.id, String(req.body.tipo), String(req.body.codigo)]);
    await catalogo.removerCategoria(c.id, String(req.body.tipo), String(req.body.codigo));
    if (cat) await registrar(req, 'cnpjs', [{ acao: 'modificado', item: nomeCnpj(c), detalhe: `categoria ${cat.tipo === 'servico' ? 'CATSER' : 'CATMAT'} excluída: ${cat.codigo} ${cat.nome}` }]);
    recalcular(req.user.company_id);
    flash(req, 'ok', 'Categoria removida.');
    res.redirect(`/empresa/cnpjs/${c.id}`);
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/palavras', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    const novas = perfil.parsePalavras(req.body.palavras_chave);
    await registrar(req, 'cnpjs', historico.diferencas(c.palavras_chave, novas)
      .map((e) => ({ acao: 'modificado', item: nomeCnpj(c), detalhe: `produto/serviço ${historico.ACOES[e.acao].toLowerCase()}: ${e.item}${e.detalhe ? ` (${e.detalhe})` : ''}` })));
    await db.query('UPDATE empresa_cnpjs SET palavras_chave=$2, pontuado_ate=NULL WHERE id=$1', [c.id, novas]);
    recalcular(req.user.company_id);
    flash(req, 'ok', 'Produtos e serviços do CNPJ atualizados. As notas de aderência estão sendo recalculadas.');
    res.redirect(`/empresa/cnpjs/${c.id}`);
  } catch (e) { next(e); }
});

// Aprendizado com "não tem relevância": termos fracos, exclusões e licitações rejeitadas.
router.post('/empresa/cnpjs/:id/aprendizado', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    await db.query('UPDATE empresa_cnpjs SET termos_fracos=$2, pontuado_ate=NULL WHERE id=$1',
      [c.id, perfil.parsePalavras(req.body.termos_fracos)]);
    recalcular(req.user.company_id);
    flash(req, 'ok', 'Aprendizado atualizado. As notas de aderência estão sendo recalculadas.');
    res.redirect(`/empresa/cnpjs/${c.id}#aprendizado`);
  } catch (e) { next(e); }
});

router.post('/empresa/cnpjs/:id/irrelevantes/:lic/remover', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/perfil');
    const { rows: tiradas } = await db.query('DELETE FROM irrelevantes WHERE cnpj_id=$1 AND licitacao_id=$2 RETURNING *', [c.id, Number(req.params.lic) || 0]);
    await require('../duvida').esquecer(db, tiradas);
    await registrar(req, 'marcados', await aprendizado.entradasDesfeitas(tiradas, 'desfeita na página do CNPJ'));
    const pronto = await aprendizado.recalcularAgora(req.user.company_id);
    flash(req, 'ok', `Licitação removida do aprendizado.${pronto ? ' Notas recalculadas.' : ' As notas estão sendo recalculadas.'}`);
    res.redirect(`/empresa/cnpjs/${c.id}#aprendizado`);
  } catch (e) { next(e); }
});

// ---------- Catálogo Inteligente (IA): itens concretos de produtos/serviços por CNPJ ----------
const catIA = require('../catalogo-inteligente');
const idNum = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };

router.get('/empresa/catalogo', async (req, res, next) => {
  try {
    const { rows: cnpjs } = await db.query('SELECT * FROM empresa_cnpjs WHERE company_id = $1 ORDER BY id', [req.user.company_id]);
    const { rows: itens } = await db.query(
      `SELECT i.*, u.name AS decidido_nome FROM catalogo_itens i LEFT JOIN users u ON u.id = i.decidido_por
        WHERE i.company_id = $1 ORDER BY i.cnpj_id, i.origem DESC, i.nome`, [req.user.company_id]);
    // Quantos editais (abertos ou não) cada item sugerido mandou para "A verificar".
    const { rows: usos } = await db.query(
      `SELECT a.cnpj_id, x AS nome, count(*)::int AS n FROM aderencias a, unnest(a.catalogo) x
        WHERE a.company_id = $1 GROUP BY 1, 2`, [req.user.company_id]);
    const qtd = new Map(usos.map((u) => [`${u.cnpj_id}|${u.nome}`, u.n]));
    const { rows: docs } = await db.query(
      `SELECT d.id, d.cnpj_id, d.tipo, d.titulo, d.url, d.nome_arquivo, d.tamanho, d.status, d.lendo_desde, d.erro, d.resumo, d.lido_em, d.criado_em, u.name AS autor
         FROM catalogo_documentos d LEFT JOIN users u ON u.id = d.enviado_por WHERE d.company_id = $1 ORDER BY d.criado_em DESC`, [req.user.company_id]);
    const { rows: casos } = await db.query('SELECT * FROM catalogo_casos WHERE company_id = $1 ORDER BY ativo DESC, ano DESC NULLS LAST, id DESC', [req.user.company_id]);
    const { rows: ajustes } = await db.query(
      "SELECT * FROM perfil_sugestoes WHERE company_id = $1 AND status = 'pendente' AND origem = 'catalogo' ORDER BY criado_em DESC LIMIT 50", [req.user.company_id]);
    const { rows: [emp] } = await db.query('SELECT catalogo_revisao_em FROM companies WHERE id = $1', [req.user.company_id]);
    // Atestados: o mesmo cadastro de Documentos › Atestados, só dos CNPJs em que a pessoa está habilitada.
    const UC = require('../usuarioCnpjs');
    const niveis = new Map((await UC.daEmpresa(req.user.company_id, req.user.id)).map((c) => [c.id, UC.nivel(req.user, c.id, c.habilitado ? c : null)]));
    const atestados = (await require('../atestados').listar(req.user.company_id)).filter((a) => niveis.get(a.cnpj_id));
    const porCnpj = cnpjs.map((c) => {
      const meus = itens.filter((i) => i.cnpj_id === c.id).map((i) => ({ ...i, editais: qtd.get(`${c.id}|${i.nome}`) || 0 }));
      return { c, gerando: catIA.gerando(c), sugeridos: meus.filter((i) => i.status === 'sugerido'),
        confirmados: meus.filter((i) => i.status === 'confirmado'), recusados: meus.filter((i) => i.status === 'recusado'),
        docs: docs.filter((d) => d.cnpj_id === c.id).map((d) => ({ ...d, lendo: catIA.lendo(d) })),
        atestados: atestados.filter((a) => a.cnpj_id === c.id).map((a) => ({ ...a, podeEditar: niveis.get(c.id) === 'editar', editais: qtd.get(`${c.id}|Atestado: ${a.cliente}`) || 0 })),
        casos: casos.filter((k) => k.cnpj_id === c.id).map((k) => ({ ...k, editais: qtd.get(`${c.id}|Caso: ${k.titulo}`) || 0 })) };
    });
    res.render('catalogo-inteligente', { porCnpj, ligado: catIA.configurado(), formatarCnpj: perfil.formatarCnpj,
      algumGerando: porCnpj.some((x) => x.gerando || x.docs.some((d) => d.lendo) || x.atestados.some((a) => a.lendo)), ajustes, revisaoEm: emp && emp.catalogo_revisao_em,
      TIPOS_DOC: catIA.TIPOS_DOC, MAX_PDF_MB: catIA.MAX_PDF_MB });
  } catch (e) { next(e); }
});

router.post('/empresa/catalogo/:id/gerar', async (req, res, next) => {
  try {
    const c = await cnpjDaEmpresa(req);
    if (!c) return res.redirect('/empresa/catalogo');
    if (!catIA.configurado()) { flash(req, 'erro', 'A IA não está configurada (falta a chave ANTHROPIC_API_KEY nos Secrets do Replit).'); return res.redirect('/empresa/catalogo'); }
    if (req.body.site !== undefined) {
      let site = String(req.body.site || '').trim();
      if (site && !/^https?:\/\//i.test(site)) site = `https://${site}`;
      try { if (site) new URL(site); } catch { flash(req, 'erro', 'Endereço do site inválido.'); return res.redirect(`/empresa/catalogo#cnpj-${c.id}`); }
      if ((site || null) !== (c.site || null)) {
        await db.query('UPDATE empresa_cnpjs SET site = $2 WHERE id = $1', [c.id, site || null]);
        await registrar(req, 'cnpjs', [{ acao: 'modificado', item: nomeCnpj(c), detalhe: `site: ${site || '(removido)'}` }]);
      }
    }
    const ok = await catIA.gerarEmSegundoPlano(c.id);
    flash(req, ok ? 'ok' : 'aviso', ok ? 'Montando o catálogo com a IA (atividades + site). Leva cerca de 1 minuto; esta página se atualiza sozinha.'
      : 'O catálogo deste CNPJ já está sendo montado. Aguarde.');
    res.redirect(`/empresa/catalogo#cnpj-${c.id}`);
  } catch (e) { next(e); }
});

router.post('/empresa/catalogo/decidir', async (req, res, next) => {
  try {
    const status = { confirmar: 'confirmado', recusar: 'recusado', reabrir: 'sugerido' }[req.body.acao];
    if (!status) return res.redirect('/empresa/catalogo');
    const n = await catIA.decidir(req.user, [].concat(req.body.item || []), status);
    const txt = { confirmado: 'confirmado(s): passam a contar como produto/serviço do CNPJ', recusado: 'recusado(s): não contam e não serão sugeridos de novo', sugerido: 'de volta para revisão' }[status];
    flash(req, n ? 'ok' : 'aviso', n ? `${n} item(ns) ${txt}. As notas estão sendo recalculadas.` : 'Nenhum item selecionado.');
    res.redirect(`/empresa/catalogo${req.body.cnpj ? `#cnpj-${idNum(req.body.cnpj)}` : ''}`);
  } catch (e) { next(e); }
});

router.post('/empresa/catalogo/:id/incluir', async (req, res, next) => {
  try {
    const r = await catIA.incluir(req.user, idNum(req.params.id), { nome: req.body.nome, sinonimos: req.body.sinonimos, tipo: req.body.tipo });
    flash(req, r.ok ? 'ok' : 'erro', r.mensagem);
    res.redirect(`/empresa/catalogo#cnpj-${idNum(req.params.id)}`);
  } catch (e) { next(e); }
});

// Etapa 2: documentos (PDF enviado ou link) e casos de sucesso.
const uploadDoc = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: catIA.MAX_PDF_MB * 1024 * 1024, files: 1 } });
router.post('/empresa/catalogo/:id/documentos', async (req, res, next) => {
  // Conferir a permissão por CNPJ ANTES do multer: não processar (em memória) o upload de quem não pode editar.
  const cnpjId = idNum(req.params.id);
  const volta = `/empresa/catalogo#cnpj-${cnpjId}`;
  const nivel = await require('../usuarioCnpjs').acesso(req.user, cnpjId).catch(() => null);
  if (nivel !== 'editar') { flash(req, 'erro', 'Você não tem permissão para enviar documentos deste CNPJ.'); return res.redirect(volta); }
  uploadDoc.single('arquivo')(req, res, async (err) => {
    if (err) { flash(req, 'erro', err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${catIA.MAX_PDF_MB} MB.` : `Falha no envio: ${err.message}`); return res.redirect(volta); }
    try {
      // Formulário multipart: o token CSRF vai no endereço (?_csrf=...), conferido pelo middleware.
      if (!catIA.configurado()) { flash(req, 'erro', 'A IA não está configurada (falta a chave ANTHROPIC_API_KEY nos Secrets do Replit).'); return res.redirect(volta); }
      const r = req.body.tipo === 'atestado'
        ? await require('../atestado-leitura').enviar(req.user, cnpjId, { titulo: req.body.titulo, url: req.body.url, arquivo: req.file })
        : await catIA.incluirDocumento(req.user, idNum(req.params.id), { tipo: req.body.tipo, titulo: req.body.titulo, url: req.body.url, arquivo: req.file });
      flash(req, r.ok ? 'ok' : 'erro', r.mensagem);
      res.redirect(volta);
    } catch (e) { next(e); }
  });
});

router.post('/empresa/catalogo/documentos/:id/:acao(ler|excluir)', async (req, res, next) => {
  try {
    const { rows: [d] } = await db.query('SELECT id, cnpj_id, titulo FROM catalogo_documentos WHERE id = $1 AND company_id = $2', [idNum(req.params.id), req.user.company_id]);
    if (!d) return res.redirect('/empresa/catalogo');
    if (req.params.acao === 'excluir') {
      await catIA.excluirDocumento(req.user, d.id);
      flash(req, 'ok', `Documento "${d.titulo}" excluído. Os itens e casos tirados dele continuam no catálogo.`);
    } else {
      const ok = await catIA.lerEmSegundoPlano(d.id);
      flash(req, ok ? 'ok' : 'aviso', ok ? `Lendo "${d.titulo}" de novo.` : 'Este documento já está sendo lido.');
    }
    res.redirect(`/empresa/catalogo#cnpj-${d.cnpj_id}`);
  } catch (e) { next(e); }
});

router.post('/empresa/catalogo/casos/:id/:acao(ativar|desativar)', async (req, res, next) => {
  try {
    const ok = await catIA.ativarCaso(req.user, idNum(req.params.id), req.params.acao === 'ativar');
    flash(req, ok ? 'ok' : 'erro', ok ? (req.params.acao === 'ativar' ? 'Caso de sucesso volta a contar na nota.' : 'Caso de sucesso deixa de contar na nota.') : 'Caso não encontrado.');
    res.redirect(`/empresa/catalogo${req.body.cnpj ? `#cnpj-${idNum(req.body.cnpj)}` : ''}`);
  } catch (e) { next(e); }
});

// Etapa 3: revisão do catálogo sob demanda (a automática roda junto com a revisão semanal do assistente).
router.post('/empresa/catalogo/revisar', async (req, res, next) => {
  try {
    if (!catIA.configurado()) return res.redirect('/empresa/catalogo');
    const r = await catIA.revisarCatalogo(req.user.company_id, { dias: 30, forcar: true });
    if (r.erro) flash(req, 'erro', r.erro);
    else if (r.semAtividade) flash(req, 'aviso', 'Nada para revisar: nenhum edital marcado ou acompanhado nos últimos 30 dias.');
    else flash(req, 'ok', r.sugestoes.length ? `Revisão pronta: ${r.sugestoes.length} ajuste(s) para você decidir abaixo.` : `Revisão pronta: nenhum ajuste necessário por enquanto.${r.resumo ? ` ${r.resumo}` : ''}`);
    res.redirect('/empresa/catalogo#ajustes');
  } catch (e) { next(e); }
});

router.post('/empresa/catalogo/itens/:id/sinonimos', async (req, res, next) => {
  try {
    const ok = await catIA.editarSinonimos(req.user, idNum(req.params.id), req.body.sinonimos);
    flash(req, ok ? 'ok' : 'erro', ok ? 'Sinônimos atualizados.' : 'Item não encontrado.');
    res.redirect(`/empresa/catalogo${req.body.cnpj ? `#cnpj-${idNum(req.body.cnpj)}` : ''}`);
  } catch (e) { next(e); }
});

module.exports = router;
