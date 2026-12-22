'use strict';
/**
 * Avisos de licitação publicados nos Diários Oficiais (DOU, DOE-SP, Diário da Cidade de SP...).
 *
 * Regra do Roberto (2026-12-01): o aviso do diário NÃO vira licitação própria. Ele duplica o edital que
 * já vem das fontes mapeadas (PNCP, Compras.gov.br...) e não traz os documentos (termo de referência etc.).
 * Por isso os avisos ficam na tabela avisos_diario e servem para:
 *  1. localizar o edital na fonte original (licitacao_id) e completar a plataforma da disputa;
 *  2. quando nenhuma fonte mapeada tem o edital, apontar ao administrador da plataforma
 *     (Plataforma > Fontes) a plataforma/fonte que ainda não coletamos.
 */
const db = require('./db');
const { sem } = require('./sources/text');
const { raiz, prefixQuery } = require('./aderencia');
const plataformas = require('./plataformas');

// Tipos de fonte que são Diários Oficiais.
const TIPOS = ['dou', 'doe'];
const ehDiario = (fonte) => TIPOS.includes(fonte && fonte.tipo);

const COLS = ['fonte', 'numero', 'processo', 'objeto', 'modalidade', 'orgao_nome', 'unidade_nome', 'esfera', 'uf', 'municipio',
  'valor_estimado', 'data_publicacao', 'link', 'link_origem', 'plataforma', 'raw'];

// Só regrava o aviso quando algo mudou (cada coleta recebe de novo os avisos dos últimos dias).
const UPSERT_SQL = `
  INSERT INTO avisos_diario (chave, ${COLS.join(', ')})
  VALUES ($1, ${COLS.map((_, i) => `$${i + 2}`).join(', ')})
  ON CONFLICT (chave) DO UPDATE SET
    ${COLS.map((c) => `${c} = COALESCE(EXCLUDED.${c}, avisos_diario.${c})`).join(',\n    ')},
    updated_at = now()
  WHERE ${COLS.map((c) => `COALESCE(EXCLUDED.${c}, avisos_diario.${c}) IS DISTINCT FROM avisos_diario.${c}`).join('\n     OR ')}
  RETURNING (xmax = 0) AS inserted`;

/** Grava os avisos de um lote do diário. Devolve quantos são novos. */
async function guardar(items, fonteSlug) {
  let novos = 0;
  await db.tx(async (client) => {
    for (const it of items) {
      if (!it || !it.chave) continue;
      const aviso = { ...it, fonte: fonteSlug, plataforma: it.plataforma || plataformas.detectar(it) };
      const vals = COLS.map((c) => (c === 'raw' ? JSON.stringify(aviso.raw ?? null) : aviso[c] ?? null));
      const { rows } = await client.query(UPSERT_SQL, [aviso.chave, ...vals]);
      if (rows[0] && rows[0].inserted) novos++;
    }
  });
  return novos;
}

// ------------------------------------------------------------------------------------------------
// Casamento aviso -> licitação de fonte mapeada
// ------------------------------------------------------------------------------------------------

// Palavras que aparecem em quase todo aviso e não ajudam a distinguir um edital de outro.
const GENERICAS = new Set(['aviso', 'licitacao', 'pregao', 'eletronico', 'presencial', 'abertura', 'objeto', 'edital', 'contratacao',
  'empresa', 'servico', 'prestacao', 'especializada', 'especializado', 'fornecimento', 'aquisicao', 'processo', 'numero', 'concorrencia',
  'dispensa', 'publica', 'publico', 'sessao', 'data', 'hora', 'horas', 'local', 'endereco', 'site', 'www', 'http', 'https', 'gov',
  'disponivel', 'retirada', 'propostas', 'proposta', 'recebimento', 'uasg', 'registro', 'preco', 'precos', 'eventual', 'futura',
  'conforme', 'especificacoes', 'termo', 'referencia', 'anexo', 'demais', 'informacoes', 'portal', 'compras', 'governo', 'federal',
  'estado', 'municipio', 'paulo', 'sao', 'secretaria', 'ministerio', 'departamento', 'diretoria', 'coordenadoria', 'nacional']);

function palavras(texto) {
  return new Set(sem(texto).split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^\d+$/.test(w)).map(raiz).filter((w) => !GENERICAS.has(w)));
}

// Palavras comuns em nomes de órgãos: não identificam um órgão (há milhares de "Fundo Municipal de Saúde").
const ORGAO_GENERICAS = new Set(['municipal', 'municipais', 'prefeitura', 'fundo', 'saude', 'educacao', 'instituto', 'universidade',
  'camara', 'estadual', 'unidade', 'administracao', 'adm', 'avancada', 'financas', 'financ', 'regional', 'superintendencia',
  'hospital', 'servicos', 'autarquia', 'consorcio', 'intermunicipal', 'policia', 'militar', 'comando', 'tribunal', 'justica',
  'conselho', 'agencia', 'companhia', 'fundacao', 'centro', 'gerencia', 'nucleo', 'assistencia', 'social', 'obras', 'infraestrutura',
  'desenvolvimento', 'gabinete', 'procuradoria', 'controladoria', 'defensoria', 'campus', 'escola', 'colegio', 'geral', 'divisao',
  'setor', 'servico', 'executiva', 'especial', 'publica', 'abastecimento', 'agua', 'esgoto', 'transito', 'transporte', 'meio', 'ambiente',
  'cultura', 'esporte', 'turismo', 'agricultura', 'fazenda', 'planejamento', 'gestao', 'seguranca', 'defesa', 'civil', 'tecnologia',
  'pesquisa', 'ensino', 'cientifica', 'saneamento', 'previdencia', 'autonomo', 'brasil', 'brasileira', 'brasileiro', 'nova', 'novo',
  'santa', 'santo', 'bom', 'boa', 'alto', 'rio', 'serra', 'vila', 'porto', 'sul', 'norte', 'leste', 'oeste'].map(raiz));
function distintivas(conj) {
  return new Set([...conj].filter((w) => !ORGAO_GENERICAS.has(w) && w.length > 2));
}

// Proporção das palavras do texto menor que aparecem no maior (0..1).
function sobreposicao(a, b) {
  const [p, g] = a.size <= b.size ? [a, b] : [b, a];
  if (p.size < 3) return 0;
  let n = 0;
  for (const x of p) if (g.has(x)) n++;
  return n / p.size;
}

const digitos = (s) => String(s || '').replace(/\D/g, '');

/** "Pregão Eletrônico nº 090012/2026" -> { n: '90012', ano: '2026' } */
function numeroAno(s) {
  const m = String(s || '').match(/(\d{1,7})\s*\/\s*(20\d{2})(?!\d)/);
  return m ? { n: m[1].replace(/^0+(?=\d)/, ''), ano: m[2] } : null;
}

/**
 * Todos os pares "N/ANO" escritos no número do edital, sem zeros à esquerda: "PE 0366/26/2026" -> ['366/26', '26/2026'].
 * Vai para a coluna licitacoes.numeros_ano (índice GIN), que procurar() usa no lugar de uma expressão regular
 * (que lia a tabela toda para cada aviso). Casa exatamente o que a regex (^|[^0-9])0*N\s*\/\s*ANO([^0-9]|$) casava.
 */
function numerosAno(numero) {
  if (numero === null || numero === undefined || numero === '') return null;
  const partes = String(numero).match(/[0-9]+|[^0-9]+/g) || [];
  const out = new Set();
  for (let i = 0; i + 2 < partes.length; i++) {
    const [a, b, c] = [partes[i], partes[i + 1], partes[i + 2]];
    if (/^[0-9]/.test(a) && /^\s*\/\s*$/.test(b) && /^[0-9]/.test(c)) out.add(`${a.replace(/^0+/, '') || '0'}/${c}`);
  }
  return [...out];
}

/**
 * Nota de 0 a 1 de que o aviso e a licitação candidata são o mesmo edital.
 * - mesmo número de processo (8+ dígitos): certeza;
 * - mesmo número/ano do edital + órgão ou objeto parecidos;
 * - objeto e órgão bem parecidos.
 */
function comparar(aviso, l) {
  const pa = digitos(aviso.processo);
  if (pa.length >= 8 && pa === digitos(l.processo)) return 1;
  const orgA = palavras(`${aviso.orgao_nome || ''} ${aviso.unidade_nome || ''}`);
  const orgL = palavras(`${l.orgao_nome || ''} ${l.unidade_nome || ''}`);
  const org = orgA.size && orgL.size ? Math.max(sobreposicao(orgA, orgL), [...orgA].some((w) => orgL.has(w)) ? 0.34 : 0) : 0;
  // Palavras que de fato distinguem o órgão (sem "fundo", "municipal", "saúde", "prefeitura"...).
  const distA = distintivas(orgA);
  const distL = distintivas(orgL);
  const [menor, maior] = distA.size <= distL.size ? [distA, distL] : [distL, distA];
  const orgForte = menor.size > 0 && [...menor].every((w) => maior.has(w));
  const orgConflito = distA.size > 0 && distL.size > 0 && ![...distA].some((w) => distL.has(w));
  const obj = sobreposicao(palavras(aviso.objeto), palavras(l.objeto));
  const na = numeroAno(aviso.numero) || numeroAno(aviso.objeto);
  const nl = numeroAno(l.numero);
  if (na && nl && na.n === nl.n && na.ano === nl.ano) {
    // Número/ano como "2/2026" ou "008/2026" se repete em milhares de órgãos. Só é o mesmo edital se o
    // órgão bate de verdade (não basta "Fundo Municipal de Saúde" ou "Prefeitura Municipal" nos dois)
    // ou se o objeto é bem parecido e os órgãos não se contradizem.
    if (orgForte && (obj >= 0.3 || !orgConflito)) return 0.95;
    if (obj >= 0.6 && !orgConflito) return 0.9;
    return 0.5; // mesmo número, mas nada mais bate: pode ser outro órgão
  }
  if (obj >= 0.6 && org >= 0.3 && !orgConflito) return 0.6 + obj * 0.3;
  return Math.min(0.5, obj * 0.5 + org * 0.2);
}
const LIMITE = 0.75;

// Fontes que não são editais "de verdade": diários e marcações de plataforma.
async function slugsAuxiliares() {
  const { rows } = await db.query("SELECT slug FROM fontes WHERE tipo IN ('dou', 'doe', 'plataforma')");
  return rows.map((r) => r.slug);
}

/** Procura a licitação de uma fonte mapeada que corresponde ao aviso. Devolve { id, nota } ou null. */
async function procurar(aviso, auxiliares) {
  const values = [auxiliares];
  const add = (v) => { values.push(v); return `$${values.length}`; };
  const conds = [];
  const proc = digitos(aviso.processo);
  if (proc.length >= 8) conds.push(`regexp_replace(coalesce(l.processo, ''), '\\D', '', 'g') = ${add(proc)}`);
  const na = numeroAno(aviso.numero) || numeroAno(aviso.objeto);
  // Pelo índice licitacoes_numeros_ano_gin (coluna numeros_ano, ver numerosAno). Antes era uma expressão regular, que lia a tabela toda.
  if (na) conds.push(`l.numeros_ano @> ARRAY[${add(`${na.n}/${na.ano}`)}]::text[]`);
  const termos = [...palavras(aviso.objeto)].filter((w) => w.length >= 4).sort((a, b) => b.length - a.length).slice(0, 4);
  const q = termos.length >= 3 ? prefixQuery(termos, '&') : '';
  if (q) conds.push(`l.busca_simples @@ to_tsquery('simple', ${add(q)})`);
  if (!conds.length) return null;
  const extra = [];
  if (aviso.uf) extra.push(`(l.uf IS NULL OR l.uf = ${add(aviso.uf)})`);
  if (aviso.data_publicacao) {
    const d = add(aviso.data_publicacao);
    extra.push(`(l.data_publicacao IS NULL OR l.data_publicacao BETWEEN ${d}::timestamptz - interval '60 days' AND ${d}::timestamptz + interval '30 days')`);
  }
  const { rows } = await db.query(
    `SELECT l.id, l.numero, l.processo, l.objeto, l.orgao_nome, l.unidade_nome, l.uf
       FROM licitacoes l
      WHERE NOT l.oculta AND EXISTS (SELECT 1 FROM unnest(l.fontes) s WHERE NOT (s = ANY($1::text[])))
        ${extra.map((c) => `AND ${c}`).join(' ')}
        AND (${conds.join(' OR ')})
      ORDER BY l.data_publicacao DESC NULLS LAST LIMIT 200`, values);
  let melhor = null;
  for (const l of rows) {
    const nota = comparar(aviso, l);
    if (nota >= LIMITE && (!melhor || nota > melhor.nota)) melhor = { id: l.id, nota };
  }
  return melhor;
}

/**
 * Tenta casar os avisos ainda sem licitação: os nunca tentados e, de 12 em 12 horas, os dos últimos `dias`
 * (o edital pode chegar ao PNCP depois do diário). Ao casar, completa a plataforma da licitação.
 */
async function casarPendentes({ dias = 30, limite = 3000, log = () => {} } = {}) {
  const auxiliares = await slugsAuxiliares();
  const { rows } = await db.query(
    `SELECT * FROM avisos_diario
      WHERE licitacao_id IS NULL
        AND (tentativa_em IS NULL OR (tentativa_em < now() - interval '12 hours'
             AND coalesce(data_publicacao, created_at) > now() - make_interval(days => $1)))
      ORDER BY id DESC LIMIT $2`, [dias, limite]);
  let casados = 0;
  for (const a of rows) {
    let achou = null;
    try { achou = await procurar(a, auxiliares); } catch (e) { log(`[diarios] aviso ${a.id}: ${e.message}`); }
    if (achou) {
      casados++;
      await db.query('UPDATE avisos_diario SET licitacao_id = $2, casado_em = now(), tentativa_em = now() WHERE id = $1', [a.id, achou.id]);
      if (a.plataforma) await db.query('UPDATE licitacoes SET plataforma = $2, dispensa_eletronica = NULL WHERE id = $1 AND plataforma IS NULL', [achou.id, a.plataforma]);
    } else {
      await db.query('UPDATE avisos_diario SET tentativa_em = now() WHERE id = $1', [a.id]);
    }
  }
  if (rows.length) log(`[diarios] ${rows.length} aviso(s) conferido(s), ${casados} localizado(s) nas fontes mapeadas`);
  return { conferidos: rows.length, casados };
}

/**
 * Confere de novo os avisos já ligados a uma licitação com a regra atual de comparar(). Os ligados por engano
 * (ex.: mesmo "2/2026" e "Fundo Municipal de Saúde" de outra cidade) voltam a ficar sem licitação e são
 * procurados de novo na próxima coleta. A plataforma que o aviso tinha posto na licitação é desfeita.
 */
async function revisarCasamentos({ log = () => {} } = {}) {
  const { rows } = await db.query(
    `SELECT a.id, a.numero, a.processo, a.objeto, a.orgao_nome, a.unidade_nome, a.plataforma AS aviso_plataforma,
            l.id AS lid, l.numero AS l_numero, l.processo AS l_processo, l.objeto AS l_objeto, l.orgao_nome AS l_orgao_nome,
            l.unidade_nome AS l_unidade_nome, l.plataforma AS l_plataforma
       FROM avisos_diario a JOIN licitacoes l ON l.id = a.licitacao_id`);
  let desfeitos = 0;
  for (const r of rows) {
    const nota = comparar(r, { numero: r.l_numero, processo: r.l_processo, objeto: r.l_objeto, orgao_nome: r.l_orgao_nome, unidade_nome: r.l_unidade_nome });
    if (nota >= LIMITE) continue;
    desfeitos++;
    await db.query('UPDATE avisos_diario SET licitacao_id = NULL, casado_em = NULL, tentativa_em = NULL WHERE id = $1', [r.id]);
    if (r.aviso_plataforma && r.l_plataforma === r.aviso_plataforma) {
      await db.query('UPDATE licitacoes SET plataforma = NULL, dispensa_eletronica = NULL WHERE id = $1', [r.lid]);
    }
  }
  log(`[diarios] ${rows.length} aviso(s) ligados conferidos, ${desfeitos} ligação(ões) por engano desfeita(s)`);
  return { conferidos: rows.length, desfeitos };
}

// ------------------------------------------------------------------------------------------------
// Para o administrador: plataformas dos avisos sem edital nas fontes mapeadas
// ------------------------------------------------------------------------------------------------

// A plataforma já tem fonte cadastrada? Compras.gov.br vem pelo PNCP/Compras.gov.br; as demais, por uma fonte
// do tipo 'plataforma' ou 'web' com o nome dela.
function fonteDaPlataforma(nome, fontes) {
  const n = sem(nome || '');
  if (!n) return null;
  const ativas = fontes.filter((f) => f.ativo && !TIPOS.includes(f.tipo));
  if (/compras\.gov/.test(n)) return ativas.find((f) => ['comprasgov', 'pncp'].includes(f.tipo)) || null;
  const chave = n.replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  return ativas.find((f) => {
    const fn = sem(f.nome || '').replace(/[^a-z0-9]+/g, ' ');
    return fn.includes(chave) || chave.includes(fn.trim());
  }) || null;
}

/** Avisos (publicados há 2+ dias, últimos `dias`) que nenhuma fonte mapeada trouxe, agrupados por plataforma. */
async function naoLocalizados({ dias = 60 } = {}) {
  const { rows } = await db.query(
    `SELECT coalesce(a.plataforma, '') AS plataforma, count(*)::int AS avisos, max(a.data_publicacao) AS ultimo,
            (array_agg(json_build_object('objeto', left(a.objeto, 220), 'orgao', a.orgao_nome, 'uf', a.uf, 'link', coalesce(a.link, a.link_origem),
                                         'fonte', a.fonte, 'data', a.data_publicacao) ORDER BY a.data_publicacao DESC NULLS LAST))[1:3] AS exemplos
       FROM avisos_diario a
      WHERE a.licitacao_id IS NULL
        AND coalesce(a.data_publicacao, a.created_at) BETWEEN now() - make_interval(days => $1) AND now() - interval '2 days'
      GROUP BY 1 ORDER BY 2 DESC`, [dias]);
  const { rows: fontes } = await db.query('SELECT slug, nome, tipo, ativo FROM fontes');
  const { rows: [tot] } = await db.query(
    `SELECT count(*)::int AS total, count(licitacao_id)::int AS localizados FROM avisos_diario
      WHERE coalesce(data_publicacao, created_at) > now() - make_interval(days => $1)`, [dias]);
  const grupos = rows.map((r) => {
    const f = r.plataforma ? fonteDaPlataforma(r.plataforma, fontes) : null;
    return { ...r, fonte: f ? f.nome : null };
  });
  return { dias, total: tot.total, localizados: tot.localizados, grupos };
}

/** Avisos de diário ligados a uma licitação (para a página do edital). */
async function daLicitacao(licitacaoId) {
  const { rows } = await db.query(
    `SELECT a.fonte, coalesce(f.nome, a.fonte) AS nome, coalesce(a.link, a.link_origem) AS link, a.data_publicacao
       FROM avisos_diario a LEFT JOIN fontes f ON f.slug = a.fonte
      WHERE a.licitacao_id = $1 ORDER BY a.data_publicacao`, [licitacaoId]);
  return rows;
}

// ------------------------------------------------------------------------------------------------
// Remoção das duplicatas antigas (pedido do Roberto, 2026-12-01)
// ------------------------------------------------------------------------------------------------
// Licitação gravada só a partir de diário (antes da regra) cujo edital já foi localizado na fonte original.
const DUPLICATAS_SQL = `
  SELECT l.id, a.licitacao_id AS fonte_id, l.plataforma
    FROM licitacoes l JOIN avisos_diario a ON a.chave = l.chave
   WHERE a.licitacao_id IS NOT NULL AND a.licitacao_id <> l.id AND NOT a.duplicata_mantida
     AND NOT EXISTS (SELECT 1 FROM unnest(l.fontes) s WHERE NOT (s = ANY($1::text[])))`;

// Dados calculados pelo sistema: se a licitação da fonte já tem o seu, o da duplicata pode ir embora.
const DERIVADAS = new Set(['aderencias', 'notificacoes', 'analises', 'pareceres_ia', 'licitacao_arquivos', 'avisos_diario']);

const NAO_MOVER = new Set(['aderencias', 'pareceres_ia']);

async function duplicatas() {
  const { rows } = await db.query(DUPLICATAS_SQL, [await slugsAuxiliares()]);
  return rows;
}

/**
 * Apaga as duplicatas de diário que já têm o edital da fonte original. Antes, passa para a licitação da fonte
 * tudo o que estava ligado à duplicata (acompanhamento, etapas, documentos, preços...). Se a empresa já tinha
 * o mesmo registro na licitação da fonte (ex.: acompanhava as duas), a duplicata é mantida (oculta) para
 * nada se perder. Só roda pelo botão em Plataforma > Fontes, com backup do banco antes.
 */
// Andamento da remoção (roda em segundo plano: com milhares de duplicatas leva minutos e não cabe numa
// requisição da página). A tela Fontes mostra este estado.
const remocao = { rodando: false, total: 0, feitas: 0, removidas: 0, mantidas: 0, inicio: null, fim: null, erro: null, backup: null };

/** Faz o backup e inicia a remoção em segundo plano. Devolve false se já está rodando. */
function iniciarRemocao({ log = console.log } = {}) {
  if (remocao.rodando) return false;
  Object.assign(remocao, { rodando: true, total: 0, feitas: 0, removidas: 0, mantidas: 0, inicio: new Date(), fim: null, erro: null, backup: null, visto: false });
  setImmediate(async () => {
    try {
      const b = await require('./backup').fazerAsync({ motivo: 'antes-remover-duplicatas-diario' }); // sem travar o site durante o pg_dump
      if (!b.ok) throw new Error(`backup do banco falhou (${b.erro}); nada foi removido`);
      remocao.backup = b.arquivo;
      await removerDuplicatas({ log });
    } catch (e) {
      remocao.erro = e.message;
      log(`[diarios] remoção de duplicatas: ${e.message}`);
    } finally {
      remocao.rodando = false;
      remocao.fim = new Date();
    }
  });
  return true;
}

async function removerDuplicatas({ log = () => {} } = {}) {
  const lista = await duplicatas();
  remocao.total = lista.length;
  if (!lista.length) return { removidas: 0, mantidas: 0 };
  const { rows: refs } = await db.query(
    `SELECT c.conrelid::regclass::text AS tabela, a.attname AS coluna
       FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid = 'licitacoes'::regclass AND cardinality(c.conkey) = 1`);
  let removidas = 0;
  let mantidas = 0;
  for (const d of lista) {
    const ok = await db.tx(async (c) => {
      for (const r of refs) {
        // Nota de aderência e parecer da IA foram calculados com o texto da duplicata: não valem para a
        // licitação da fonte (que tem o seu próprio cálculo). Antes eram passados para ela, e um edital de
        // veículo ou de saúde aparecia com a nota 5 de um aviso de TI ligado por engano.
        if (NAO_MOVER.has(r.tabela)) { await c.query(`DELETE FROM ${r.tabela} WHERE ${r.coluna} = $1`, [d.id]); continue; }
        await c.query('SAVEPOINT mover');
        try {
          await c.query(`UPDATE ${r.tabela} SET ${r.coluna} = $2 WHERE ${r.coluna} = $1`, [d.id, d.fonte_id]);
          await c.query('RELEASE SAVEPOINT mover');
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT mover');
          if (e.code !== '23505') throw e;
          if (!DERIVADAS.has(r.tabela)) throw Object.assign(new Error('manter'), { manter: true }); // registro do usuário nas duas: desfaz e mantém a duplicata
        }
      }
      if (d.plataforma) await c.query('UPDATE licitacoes SET plataforma = $2, dispensa_eletronica = NULL WHERE id = $1 AND plataforma IS NULL', [d.fonte_id, d.plataforma]);
      await c.query('DELETE FROM licitacoes WHERE id = $1', [d.id]);
      return true;
    }).catch((e) => { if (!e.manter) log(`[diarios] duplicata ${d.id}: ${e.message}`); return false; });
    if (ok) removidas++;
    else {
      mantidas++;
      // Fica oculta e sai da contagem de duplicatas (senão o quadro nunca some).
      await db.query('UPDATE avisos_diario SET duplicata_mantida = true WHERE chave = (SELECT chave FROM licitacoes WHERE id = $1)', [d.id]).catch(() => {});
    }
    Object.assign(remocao, { feitas: removidas + mantidas, removidas, mantidas });
    if ((removidas + mantidas) % 500 === 0) log(`[diarios] duplicatas: ${removidas + mantidas} de ${lista.length}`);
  }
  log(`[diarios] ${removidas} duplicata(s) de diário removida(s), ${mantidas} mantida(s)`);
  return { removidas, mantidas };
}

module.exports = { numerosAno, revisarCasamentos, remocao, iniciarRemocao, duplicatas, removerDuplicatas, TIPOS, ehDiario, guardar, comparar, numeroAno, palavras, procurar, casarPendentes, fonteDaPlataforma, naoLocalizados, daLicitacao };
