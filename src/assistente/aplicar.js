'use strict';
/**
 * Sugestões de ajuste do perfil feitas pelo assistente de IA.
 *
 * O assistente NUNCA altera o perfil sozinho: cada mudança vira uma sugestão (tabela perfil_sugestoes)
 * que o usuário aceita ou recusa. Este módulo valida o conteúdo de cada sugestão, gera o texto
 * mostrado no cartão e, quando o usuário aceita, aplica a mudança com as mesmas regras das telas do Perfil.
 */
const db = require('../db');
const { sem } = require('../sources/text');
const { MODALIDADES_FILTRO: MODALIDADES, UFS } = require('../sources/modalidades'); // com a Dispensa Eletrônica ('8E')
const licitante = require('../licitante');

const ALVOS = {
  empresa: 'Produtos e serviços da empresa (todos os CNPJs)',
  cnpj: 'Produtos e serviços do CNPJ',
  especiais: 'Palavras especiais',
  combinacoes: 'Combinações de palavras (&)',
  excluidas: 'Palavras excluídas',
  termos_fracos: 'Termos fracos do CNPJ (não bastam para nota alta)',
};
const TIPOS = ['cnpjs', 'palavras', 'categorias', 'ufs', 'licitante', 'catalogo'];
const ACOES_CATALOGO = ['confirmar', 'recusar', 'incluir', 'sinonimos'];

class ErroSugestao extends Error {}
const falha = (msg) => { throw new ErroSugestao(msg); };

const lista = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);

// Mesma limpeza das telas do Perfil (perfil.parsePalavras): 3+ letras, até 80 caracteres, sem repetir.
function limparPalavras(v) {
  const m = new Map();
  for (const p of lista(v)) {
    const t = p.replace(/\s+/g, ' ').slice(0, 80);
    if (t.length >= 3 && !m.has(sem(t))) m.set(sem(t), t);
  }
  return [...m.values()];
}

// Junta a lista atual com as palavras a incluir e tira as palavras a remover (sem diferenciar acento/maiúscula).
function mesclar(atual, adicionar = [], remover = []) {
  const m = new Map((atual || []).map((p) => [sem(p), p]));
  for (const p of remover) m.delete(sem(p));
  for (const p of adicionar) if (!m.has(sem(p))) m.set(sem(p), p);
  return [...m.values()];
}

const soDigitos = (s) => String(s || '').replace(/\D/g, '');

/**
 * Valida e normaliza os dados de uma sugestão. Lança ErroSugestao com mensagem clara
 * (que volta para o modelo corrigir) quando algo não serve.
 */
async function normalizar(companyId, tipo, d = {}) {
  if (!TIPOS.includes(tipo)) falha(`Tipo de sugestão desconhecido: ${tipo}`);
  if (tipo === 'cnpjs') {
    const perfil = require('../perfil');
    const cnpjs = [...new Set(lista(d.cnpjs).map(soDigitos))];
    if (!cnpjs.length) falha('Informe pelo menos um CNPJ.');
    const invalidos = cnpjs.filter((c) => !perfil.cnpjValido(c));
    if (invalidos.length) falha(`CNPJ inválido: ${invalidos.join(', ')}`);
    const { rows } = await db.query('SELECT cnpj FROM empresa_cnpjs WHERE company_id = $1 AND cnpj = ANY($2)', [companyId, cnpjs]);
    const novos = cnpjs.filter((c) => !rows.some((r) => r.cnpj === c));
    if (!novos.length) falha('Esses CNPJs já estão no perfil.');
    return { cnpjs: novos };
  }
  if (tipo === 'palavras') {
    if (!ALVOS[d.alvo]) falha(`alvo inválido; use um de: ${Object.keys(ALVOS).join(', ')}`);
    const out = { alvo: d.alvo };
    if (d.alvo === 'cnpj' || d.alvo === 'termos_fracos') out.cnpj_id = await cnpjDaEmpresa(companyId, d.cnpj_id);
    if (d.alvo === 'combinacoes') {
      const { parseCombinacoes } = require('../aderencia');
      out.adicionar = parseCombinacoes(lista(d.adicionar).join('\n'));
      out.remover = parseCombinacoes(lista(d.remover).join('\n'));
      if (out.adicionar.some((c) => !c.includes('&'))) falha('Cada combinação precisa de 2 ou mais partes ligadas por &, ex.: "locação & veículos".');
    } else {
      out.adicionar = limparPalavras(d.adicionar);
      out.remover = limparPalavras(d.remover);
    }
    if (!out.adicionar.length && !out.remover.length) falha('Informe palavras para incluir ou remover.');
    return out;
  }
  if (tipo === 'categorias') {
    const cnpjId = await cnpjDaEmpresa(companyId, d.cnpj_id);
    const ler = async (v, existir) => {
      const out = [];
      for (const x of (Array.isArray(v) ? v : [])) {
        const t = String(x && x.tipo); const codigo = String(x && x.codigo || '').trim();
        if (!['material', 'servico'].includes(t) || !codigo) falha('Cada categoria precisa de tipo ("material" ou "servico") e código.');
        const { rows: [c] } = existir
          ? await db.query('SELECT tipo, codigo, nome FROM catalogo WHERE tipo = $1 AND codigo = $2', [t, codigo])
          : await db.query('SELECT tipo, codigo, nome FROM cnpj_categorias WHERE cnpj_id = $1 AND tipo = $2 AND codigo = $3', [cnpjId, t, codigo]);
        if (!c) falha(existir ? `Categoria ${t} ${codigo} não existe no catálogo. Use buscar_catalogo para achar o código certo.` : `O CNPJ não tem a categoria ${t} ${codigo}.`);
        out.push({ tipo: c.tipo, codigo: c.codigo, nome: c.nome });
      }
      return out;
    };
    const out = { cnpj_id: cnpjId, adicionar: await ler(d.adicionar, true), remover: await ler(d.remover, false) };
    if (!out.adicionar.length && !out.remover.length) falha('Informe categorias para incluir ou remover.');
    return out;
  }
  if (tipo === 'catalogo') {
    // Ajuste de um item do Catálogo Inteligente (revisão semanal).
    if (!ACOES_CATALOGO.includes(d.acao)) falha(`acao inválida; use uma de: ${ACOES_CATALOGO.join(', ')}`);
    const catIA = require('../catalogo-inteligente');
    if (d.acao === 'incluir') {
      const cnpjId = await cnpjDaEmpresa(companyId, d.cnpj_id);
      const [it] = catIA.normalizarItens([{ nome: d.nome, tipo: d.tipo, origem: 'cnae', sinonimos: lista(d.sinonimos) }]);
      if (!it) falha('Item genérico demais: escreva o produto/serviço concreto.');
      const { rows: [ja] } = await db.query('SELECT status FROM catalogo_itens WHERE cnpj_id = $1 AND lower(nome) = lower($2)', [cnpjId, it.nome]);
      if (ja) falha(`O item "${it.nome}" já está no catálogo (${ja.status}).`);
      return { acao: 'incluir', cnpj_id: cnpjId, nome: it.nome, tipo: it.tipo, sinonimos: it.sinonimos };
    }
    const { rows: [i] } = await db.query('SELECT id, cnpj_id, nome, tipo, status FROM catalogo_itens WHERE id = $1 AND company_id = $2', [Number(d.item_id) || 0, companyId]);
    if (!i) falha('item_id inválido: use o id de um item do catálogo.');
    if (d.acao === 'confirmar' && i.status === 'confirmado') falha(`O item "${i.nome}" já está confirmado.`);
    if (d.acao === 'recusar' && i.status === 'recusado') falha(`O item "${i.nome}" já está recusado.`);
    const out = { acao: d.acao, item_id: i.id, cnpj_id: i.cnpj_id, nome: i.nome };
    if (d.acao === 'sinonimos') {
      const [it] = catIA.normalizarItens([{ nome: i.nome, tipo: i.tipo, origem: 'cnae', sinonimos: lista(d.sinonimos) }]);
      out.sinonimos = it ? it.sinonimos : [];
    }
    return out;
  }
  if (tipo === 'ufs') {
    const ufs = [...new Set(lista(d.ufs).map((u) => u.toUpperCase()))];
    const ruins = ufs.filter((u) => !UFS.includes(u));
    if (ruins.length) falha(`UF inválida: ${ruins.join(', ')}`);
    return { ufs };
  }
  // licitante: só os campos informados mudam; lista vazia = aceita todos.
  const out = {};
  const campo = (nome, validos, conv = (x) => x) => {
    if (d[nome] == null) return;
    const v = [...new Set(lista(d[nome]).map(conv))];
    const ruins = v.filter((x) => !validos.includes(x));
    if (ruins.length) falha(`${nome}: valor inválido (${ruins.join(', ')}). Válidos: ${validos.join(', ')}`);
    out[nome] = v;
  };
  campo('classificacoes', licitante.CLASSIFICACOES);
  campo('esferas', licitante.ESFERAS);
  campo('administracoes', licitante.ADMINISTRACOES);
  // Modalidade pode vir pelo código (6) ou pelo nome ("Pregão - Eletrônico").
  const porNome = new Map(Object.entries(MODALIDADES).map(([k, n]) => [sem(n), k]));
  campo('modalidades', Object.keys(MODALIDADES), (x) => (MODALIDADES[String(x).toUpperCase()] ? String(x).toUpperCase() : porNome.get(sem(x)) || x));
  if (!Object.keys(out).length) falha('Informe pelo menos um campo do perfil do licitante.');
  return out;
}

async function cnpjDaEmpresa(companyId, id) {
  const { rows: [c] } = await db.query('SELECT id FROM empresa_cnpjs WHERE id = $1 AND company_id = $2', [Number(id) || 0, companyId]);
  if (!c) falha('cnpj_id inválido: use o id de um CNPJ listado em ver_perfil.');
  return c.id;
}

/** Texto curto do cartão ("Incluir em Palavras excluídas: obras, pavimentação"). */
function descrever(tipo, d, nomesCnpj = {}) {
  const j = (l) => l.map((x) => `"${x}"`).join(', ');
  if (tipo === 'cnpjs') return `Incluir CNPJ(s) participante(s): ${d.cnpjs.map((c) => c.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')).join(', ')}`;
  if (tipo === 'palavras') {
    const onde = ALVOS[d.alvo] + (d.cnpj_id && nomesCnpj[d.cnpj_id] ? ` ${nomesCnpj[d.cnpj_id]}` : '');
    return [d.adicionar.length && `Incluir em ${onde}: ${j(d.adicionar)}`, d.remover.length && `Remover de ${onde}: ${j(d.remover)}`].filter(Boolean).join('. ');
  }
  if (tipo === 'categorias') {
    const onde = `CATMAT/CATSER${d.cnpj_id && nomesCnpj[d.cnpj_id] ? ` do CNPJ ${nomesCnpj[d.cnpj_id]}` : ''}`;
    const f = (l) => l.map((c) => `${c.codigo} ${c.nome}`).join('; ');
    return [d.adicionar.length && `Incluir categorias ${onde}: ${f(d.adicionar)}`, d.remover.length && `Remover categorias ${onde}: ${f(d.remover)}`].filter(Boolean).join('. ');
  }
  if (tipo === 'catalogo') {
    const onde = d.cnpj_id && nomesCnpj[d.cnpj_id] ? ` (${nomesCnpj[d.cnpj_id]})` : '';
    if (d.acao === 'confirmar') return `Catálogo Inteligente: confirmar o item "${d.nome}"${onde}`;
    if (d.acao === 'recusar') return `Catálogo Inteligente: recusar o item "${d.nome}"${onde}`;
    if (d.acao === 'incluir') return `Catálogo Inteligente: incluir o item "${d.nome}"${d.sinonimos.length ? ` (também: ${d.sinonimos.join(', ')})` : ''}${onde}`;
    return `Catálogo Inteligente: sinônimos do item "${d.nome}"${onde} passam a ser ${d.sinonimos.length ? d.sinonimos.map((x) => `"${x}"`).join(', ') : '(nenhum)'}`;
  }
  if (tipo === 'ufs') return d.ufs.length ? `UFs de interesse: ${d.ufs.join(', ')}` : 'UFs de interesse: todas (sem restrição)';
  const rot = { classificacoes: 'Classificação jurídica', esferas: 'Esfera', administracoes: 'Administração', modalidades: 'Modalidades' };
  return 'Perfil do licitante: ' + Object.entries(d).map(([k, v]) => {
    const nomes = k === 'modalidades' ? v.map((x) => MODALIDADES[x]) : v;
    return `${rot[k]} = ${nomes.length ? nomes.join(', ') : 'todas'}`;
  }).join('; ');
}

/**
 * Aplica uma sugestão aceita. user = req.user (para permissão e autoria).
 * Retorna uma frase com o resultado.
 */
async function aplicar(companyId, tipo, d, user) {
  const aderencia = require('../aderencia');
  const recalcular = () => aderencia.pontuar({ companyId, recalcular: true }).catch((e) => console.error('[aderencia]', e.message));
  d = await normalizar(companyId, tipo, d); // revalida: o perfil pode ter mudado desde a sugestão
  // Histórico de modificação do Perfil (mesmo das telas), marcando que veio do assistente.
  const historico = require('../historico');
  const VIA = 'sugestão do assistente aceita';
  const hist = (secao, entradas) => historico.registrar(db, companyId, user, secao,
    entradas.map((e) => ({ ...e, detalhe: e.detalhe ? `${e.detalhe} · ${VIA}` : VIA })));
  const nomeCnpj = async (id) => (await db.query('SELECT coalesce(razao_social, cnpj) AS n FROM empresa_cnpjs WHERE id = $1', [id])).rows[0].n;
  const noCnpj = async (id, rotulo, entradas) => {
    const nome = await nomeCnpj(id);
    await hist('cnpjs', entradas.map((e) => ({ acao: 'modificado', item: nome, detalhe: `${rotulo} ${historico.ACOES[e.acao].toLowerCase()}: ${e.item}` })));
  };
  if (tipo === 'cnpjs') {
    if (user.role !== 'admin') falha('Somente o administrador da empresa pode incluir CNPJs.');
    const r = await require('../perfil').adicionarCnpjs(companyId, d.cnpjs);
    await hist('cnpjs', d.cnpjs.map((c) => ({ acao: 'incluido', item: require('../perfil').formatarCnpj(c) })));
    return `${r.adicionados} CNPJ(s) incluído(s); ${r.consultados} consultado(s) na Receita.`;
  }
  if (tipo === 'palavras') {
    if (d.alvo === 'cnpj' || d.alvo === 'termos_fracos') {
      const col = d.alvo === 'cnpj' ? 'palavras_chave' : 'termos_fracos';
      const { rows: [c] } = await db.query(`SELECT ${col} AS l FROM empresa_cnpjs WHERE id = $1`, [d.cnpj_id]);
      const novo = mesclar(c.l, d.adicionar, d.remover);
      await db.query(`UPDATE empresa_cnpjs SET ${col} = $2, pontuado_ate = NULL WHERE id = $1`, [d.cnpj_id, novo]);
      await noCnpj(d.cnpj_id, d.alvo === 'cnpj' ? 'produto/serviço' : 'termo fraco', historico.diferencas(c.l, novo));
    } else {
      const col = { empresa: 'palavras_chave', especiais: 'palavras_especiais', combinacoes: 'palavras_combinadas', excluidas: 'palavras_excluir' }[d.alvo];
      const { rows: [c] } = await db.query(`SELECT ${col} AS l FROM companies WHERE id = $1`, [companyId]);
      const add = d.alvo === 'excluidas' ? d.adicionar.map((p) => p.toLowerCase()) : d.adicionar;
      const novo = mesclar(c.l, add, d.remover);
      await db.query(`UPDATE companies SET ${col} = $2 WHERE id = $1`, [companyId, novo]);
      await hist(d.alvo === 'empresa' ? 'palavras' : d.alvo, historico.diferencas(c.l, novo));
      if (d.alvo === 'excluidas') {
        if (add.length) {
          await db.query(`INSERT INTO palavras_excluidas_autoria (company_id, palavra, user_id)
                          SELECT $1, x, $3 FROM unnest($2::text[]) AS x ON CONFLICT (company_id, palavra) DO NOTHING`, [companyId, add, user.id]);
        }
        for (const p of d.remover) {
          await db.query('DELETE FROM palavras_excluidas_autoria WHERE company_id = $1 AND palavra = lower($2)', [companyId, p]);
          // Igual à tela do Perfil: desfaz as marcações "sem relevância" que excluíram esta palavra.
          await require('../aprendizado').desfazer(companyId, { palavra: p });
        }
      }
    }
    recalcular();
    return 'Perfil atualizado. As notas de aderência estão sendo recalculadas.';
  }
  if (tipo === 'categorias') {
    const catalogo = require('../catalogo');
    if (d.adicionar.length) await catalogo.adicionarCategorias(d.cnpj_id, d.adicionar.map((c) => `${c.tipo}|${c.codigo}`));
    for (const c of d.remover) await catalogo.removerCategoria(d.cnpj_id, c.tipo, c.codigo);
    const rot = (c) => `${c.tipo === 'servico' ? 'CATSER' : 'CATMAT'} ${c.codigo} ${c.nome}`;
    await noCnpj(d.cnpj_id, 'categoria', [...d.adicionar.map((c) => ({ acao: 'incluido', item: rot(c) })), ...d.remover.map((c) => ({ acao: 'excluido', item: rot(c) }))]);
    recalcular();
    return 'Categorias atualizadas. As notas de aderência estão sendo recalculadas.';
  }
  if (tipo === 'catalogo') {
    const catIA = require('../catalogo-inteligente');
    if (d.acao === 'incluir') {
      const r = await catIA.incluir(user, d.cnpj_id, { nome: d.nome, tipo: d.tipo, sinonimos: d.sinonimos.join(', ') });
      if (!r.ok) falha(r.mensagem);
      return `${r.mensagem} As notas estão sendo recalculadas.`;
    }
    if (d.acao === 'sinonimos') {
      await catIA.editarSinonimos(user, d.item_id, d.sinonimos.join(', '));
      return `Sinônimos do item "${d.nome}" atualizados. As notas estão sendo recalculadas.`;
    }
    await catIA.decidir(user, [d.item_id], d.acao === 'confirmar' ? 'confirmado' : 'recusado');
    return `Item "${d.nome}" ${d.acao === 'confirmar' ? 'confirmado' : 'recusado'}. As notas estão sendo recalculadas.`;
  }
  if (tipo === 'ufs') {
    const { rows: [a] } = await db.query('SELECT ufs_interesse FROM companies WHERE id = $1', [companyId]);
    await db.query('UPDATE companies SET ufs_interesse = $2 WHERE id = $1', [companyId, d.ufs]);
    await hist('ufs', historico.diferencas(a.ufs_interesse, d.ufs, 'UF '));
    recalcular();
    return 'UFs de interesse atualizadas. As notas estão sendo recalculadas.';
  }
  const col = { classificacoes: 'licitante_classificacoes', esferas: 'licitante_esferas', administracoes: 'licitante_administracoes', modalidades: 'licitante_modalidades' };
  const prefixo = { classificacoes: 'Classificação jurídica: ', esferas: 'Esfera: ', administracoes: 'Administração pública: ', modalidades: 'Modalidade: ' };
  const nomeMod = (k, l) => (k === 'modalidades' ? (l || []).map((m) => MODALIDADES[m] || String(m)) : l);
  const { rows: [a] } = await db.query('SELECT * FROM companies WHERE id = $1', [companyId]);
  const entradas = [];
  for (const [k, v] of Object.entries(d)) {
    entradas.push(...historico.diferencas(nomeMod(k, a[col[k]]), nomeMod(k, v), prefixo[k]));
    await db.query(`UPDATE companies SET ${col[k]} = $2 WHERE id = $1`, [companyId, v]);
  }
  await hist('licitante', entradas);
  recalcular();
  return 'Perfil do licitante atualizado. As notas estão sendo recalculadas.';
}

async function nomesDosCnpjs(companyId) {
  const { rows } = await db.query('SELECT id, cnpj, razao_social FROM empresa_cnpjs WHERE company_id = $1', [companyId]);
  return Object.fromEntries(rows.map((r) => [r.id, r.razao_social || r.cnpj]));
}

/** Grava uma sugestão pendente (já validada). Retorna a linha criada. */
async function registrar({ companyId, conversaId = null, origem = 'chat', tipo, dados, motivo, userId = null }) {
  const d = await normalizar(companyId, tipo, dados);
  const descricao = descrever(tipo, d, await nomesDosCnpjs(companyId));
  // Não repete uma sugestão idêntica que ainda está pendente.
  const { rows: [igual] } = await db.query(
    "SELECT * FROM perfil_sugestoes WHERE company_id = $1 AND status = 'pendente' AND tipo = $2 AND dados = $3::jsonb",
    [companyId, tipo, JSON.stringify(d)]);
  if (igual) return igual;
  const { rows: [s] } = await db.query(
    `INSERT INTO perfil_sugestoes (company_id, conversa_id, origem, tipo, dados, descricao, motivo, criado_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [companyId, conversaId, origem, tipo, JSON.stringify(d), descricao, String(motivo || '').slice(0, 1000) || null, userId]);
  return s;
}

/** O usuário aceitou (aceitar=true) ou recusou a sugestão. */
async function decidir(sugestaoId, user, aceitar) {
  const { rows: [s] } = await db.query("SELECT * FROM perfil_sugestoes WHERE id = $1 AND company_id = $2", [sugestaoId, user.company_id]);
  if (!s) return { ok: false, mensagem: 'Sugestão não encontrada.' };
  if (s.status !== 'pendente') return { ok: false, mensagem: `Esta sugestão já foi ${s.status}.`, sugestao: s };
  let mensagem = 'Sugestão recusada. O assistente não vai repeti-la.';
  if (aceitar) {
    try { mensagem = await aplicar(user.company_id, s.tipo, s.dados, user); } catch (e) {
      if (e instanceof ErroSugestao) return { ok: false, mensagem: e.message, sugestao: s };
      throw e;
    }
  }
  const { rows: [atual] } = await db.query(
    'UPDATE perfil_sugestoes SET status = $2, decidido_por = $3, decidido_em = now(), resultado = $4 WHERE id = $1 RETURNING *',
    [s.id, aceitar ? 'aceita' : 'recusada', user.id, mensagem]);
  return { ok: true, mensagem, sugestao: atual };
}

module.exports = { normalizar, descrever, aplicar, registrar, decidir, mesclar, limparPalavras, ErroSugestao, ALVOS, TIPOS };
