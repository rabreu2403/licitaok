'use strict';
/**
 * Filtro por significado (etapas 1 e 2 da pesquisa de filtro semântico, dez/2026).
 *
 * Etapa 1: o texto de cada edital vira um vetor de significado (embedding) pela Voyage AI, modelo voyage-4-lite
 * (melhor custo-benefício em português no MTEB-PT, US$ 0,02 por milhão de tokens). Só com o secret VOYAGE_API_KEY.
 * Os vetores ficam em BYTEA (sem extensão do PostgreSQL) e a comparação é feita aqui, no Node.
 *
 * Etapa 2: nota por significado com âncoras de cada CNPJ, sem treinar modelo:
 *   - positivas: editais acompanhados (menos os descartados, que não contam para nenhum lado), itens confirmados do Catálogo Inteligente e casos de sucesso;
 *   - negativas: editais marcados "sem relevância" e os comentários dessas marcações ("não vendemos licença").
 * Semelhança = maior semelhança com uma positiva; contrária = maior semelhança com uma negativa. O edital é
 * apontado quando a semelhança passa do limiar do CNPJ e fica acima da contrária. O limiar é calibrado com as
 * próprias marcações (deixa-um-de-fora: cada acompanhado/sem relevância é testado contra os outros).
 *
 * Regra do Roberto (2026-12-01): sinal à parte. Nunca muda a nota do Perfil; só leva para "A verificar" o edital
 * que o Perfil não achou (nota 1–2), com o motivo "parecido com ...". O perfil do licitante (classificação, esfera,
 * administração) também vale aqui: órgão fora dele não é sugerido, por mais parecido que seja o objeto.
 */
const crypto = require('crypto');
const db = require('./db');
const { dentroDoPerfilSql } = require('./licitante');

const MODELO = process.env.VOYAGE_MODELO || 'voyage-4-lite';
const DIM = 512;
const URL_VOYAGE = 'https://api.voyageai.com/v1/embeddings';
const VERSAO = 2; // 2: acompanhamento "descartado" deixou de contar como referência positiva. Muda a assinatura das âncoras (recalcula tudo) quando a regra mudar
const LIMIAR_PADRAO = 0.75; // sem marcações suficientes para calibrar
const LIMIAR_MIN = 0.55;
const LIMIAR_MAX = 0.92;
const MARGEM = 0.03; // a semelhança com o que acompanha precisa passar a contrária por pelo menos isto
const MIN_CALIBRAR = 5; // acompanhados e "sem relevância" com vetor, cada um, para calibrar o limiar
const LOTE_API = 100;
const MAX_TEXTO = 3000;

const configurado = () => !!process.env.VOYAGE_API_KEY;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const limpo = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function textoEdital(l) {
  const info = limpo(l.informacao_complementar);
  return `${limpo(l.objeto)}${info ? ` ${info.slice(0, 500)}` : ''}`.slice(0, MAX_TEXTO);
}
const impressao = (texto) => crypto.createHash('md5').update(`${MODELO}|${DIM}|${texto}`).digest('hex');

// ---------------------------------------------------------------- vetores
function normalizar(arr) {
  const v = Float32Array.from(arr);
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= s;
  return v;
}
const paraBytes = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
function deBytes(buf) {
  const copia = new Uint8Array(buf.length);
  copia.set(buf);
  return new Float32Array(copia.buffer);
}
function produto(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function registrarErro(status, mensagem) {
  db.query('INSERT INTO ia_erros (origem, modelo, status, tipo, mensagem) VALUES ($1, $2, $3, $4, $5)',
    ['semantica', MODELO, status || null, 'voyage', String(mensagem || '').slice(0, 1000)]).catch(() => {});
}

/**
 * Vetores de vários textos numa chamada à Voyage. Espera e tenta de novo em 429/5xx (limite de uso);
 * chave inválida lança erro na hora. opts.fetch serve para os testes.
 */
async function vetorizar(textos, { fetch: f = global.fetch, tentativas = 6, esperaBase = 5000 } = {}) {
  if (!textos.length) return [];
  for (let n = 0; ; n++) {
    let r;
    try {
      r = await f(URL_VOYAGE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.VOYAGE_API_KEY}` },
        body: JSON.stringify({ input: textos, model: MODELO, input_type: 'document', output_dimension: DIM }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      if (n + 1 >= tentativas) { registrarErro(null, e.message); throw e; }
      await espera(esperaBase * 2 ** n);
      continue;
    }
    if (r.ok) {
      const j = await r.json();
      const dados = (j.data || []).slice().sort((a, b) => a.index - b.index);
      if (dados.length !== textos.length) throw new Error(`Voyage devolveu ${dados.length} vetores para ${textos.length} textos`);
      return dados.map((d) => normalizar(d.embedding));
    }
    const corpo = await r.text().catch(() => '');
    const temporario = r.status === 429 || r.status >= 500;
    if (!temporario || n + 1 >= tentativas) {
      registrarErro(r.status, corpo);
      const msg = r.status === 401 || r.status === 403 ? 'chave VOYAGE_API_KEY recusada' : `Voyage respondeu ${r.status}`;
      throw Object.assign(new Error(`${msg}: ${corpo.slice(0, 200)}`), { status: r.status });
    }
    const depois = Number(r.headers && r.headers.get && r.headers.get('retry-after'));
    await espera(depois > 0 ? depois * 1000 : Math.min(120_000, esperaBase * 2 ** n));
  }
}

/**
 * Etapa 1: gera os vetores que faltam. Primeiro os editais acompanhados e marcados "sem relevância" (são as
 * âncoras), depois os mais novos ainda abertos (ou encerrados há até 30 dias) dos últimos 180 dias.
 * Edital cujo texto mudou depois do vetor é refeito. Para no prazo e continua na próxima coleta.
 */
async function vetorizarEditais({ log = () => {}, prazoMs = 4 * 60_000, limite = 20_000, fetch } = {}) {
  const fim = Date.now() + prazoMs;
  let feitos = 0;
  let refeitos = 0;
  while (feitos < limite && Date.now() < fim) {
    const { rows } = await db.query(
      `SELECT l.id, l.objeto, l.informacao_complementar, v.texto_hash AS vhash FROM licitacoes l
         LEFT JOIN licitacoes_vetor v ON v.licitacao_id = l.id
        WHERE (v.licitacao_id IS NULL OR (v.modelo <> $2) OR l.updated_at > v.criado_em + interval '1 minute')
          AND coalesce(l.objeto, '') <> '' AND NOT l.oculta
          AND (EXISTS (SELECT 1 FROM favoritos f WHERE f.licitacao_id = l.id)
               OR EXISTS (SELECT 1 FROM irrelevantes i WHERE i.licitacao_id = l.id)
               OR (l.created_at > now() - interval '180 days'
                   AND (l.data_encerramento IS NULL OR l.data_encerramento >= now() - interval '30 days')))
        ORDER BY (EXISTS (SELECT 1 FROM favoritos f WHERE f.licitacao_id = l.id)
                  OR EXISTS (SELECT 1 FROM irrelevantes i WHERE i.licitacao_id = l.id)) DESC, l.id DESC
        LIMIT $1`, [Math.min(LOTE_API, limite - feitos), MODELO]);
    if (!rows.length) break;
    // P11: só refaz o vetor quando o TEXTO mudou. impressao() inclui modelo e dimensão, então troca de modelo
    // também muda o hash. O que foi selecionado só porque updated_at mexeu (texto igual) não vai à Voyage;
    // apenas toca criado_em para sair da janela. Vetor igual para texto igual é correto por construção.
    for (const r of rows) r._hash = impressao(textoEdital(r));
    const refazer = rows.filter((r) => r.vhash !== r._hash);
    const inalterados = rows.filter((r) => r.vhash === r._hash);
    if (refazer.length) {
      const vetores = await require('./componentes').medir('ia', 'vetores', () => vetorizar(refazer.map(textoEdital), { fetch }));
      await db.query(
        `INSERT INTO licitacoes_vetor (licitacao_id, modelo, vetor, texto_hash)
         SELECT x.id, $2, decode(x.v, 'base64'), x.h FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, v text, h text)
         ON CONFLICT (licitacao_id) DO UPDATE SET modelo = EXCLUDED.modelo, vetor = EXCLUDED.vetor, texto_hash = EXCLUDED.texto_hash, criado_em = now(),
           seq = nextval(pg_get_serial_sequence('licitacoes_vetor', 'seq'))`,
        [JSON.stringify(refazer.map((r, i) => ({ id: String(r.id), v: paraBytes(vetores[i]).toString('base64'), h: r._hash }))), MODELO]);
      refeitos += refazer.length;
    }
    if (inalterados.length) {
      await db.query('UPDATE licitacoes_vetor SET criado_em = now() WHERE licitacao_id = ANY($1::bigint[])', [inalterados.map((r) => Number(r.id))]);
    }
    feitos += rows.length;
  }
  if (refeitos) log(`[semantica] ${refeitos} edital(is) com vetor novo`);
  return refeitos;
}

/** Vetores de textos curtos (âncoras), com cache na tabela textos_vetor. Retorna Map texto -> vetor. */
async function vetoresDeTextos(textos, { fetch, soCache = false } = {}) {
  const unicos = [...new Set(textos.map(limpo).filter(Boolean))];
  const out = new Map();
  if (!unicos.length) return out;
  const hashes = unicos.map(impressao);
  const { rows } = await db.query('SELECT hash, vetor FROM textos_vetor WHERE hash = ANY($1)', [hashes]);
  const tem = new Map(rows.map((r) => [r.hash, deBytes(r.vetor)]));
  const faltam = unicos.filter((t, i) => !tem.has(hashes[i]));
  if (faltam.length && configurado() && !soCache) {
    for (let i = 0; i < faltam.length; i += LOTE_API) {
      const parte = faltam.slice(i, i + LOTE_API);
      const vs = await vetorizar(parte.map((t) => t.slice(0, MAX_TEXTO)), { fetch });
      await db.query(
        `INSERT INTO textos_vetor (hash, modelo, vetor)
         SELECT x.h, $2, decode(x.v, 'base64') FROM jsonb_to_recordset($1::jsonb) AS x(h text, v text) ON CONFLICT (hash) DO NOTHING`,
        [JSON.stringify(parte.map((t, k) => ({ h: impressao(t), v: paraBytes(vs[k]).toString('base64') }))), MODELO]);
      parte.forEach((t, k) => tem.set(impressao(t), vs[k]));
    }
  }
  unicos.forEach((t, i) => { if (tem.has(hashes[i])) out.set(t, tem.get(hashes[i])); });
  return out;
}

// ---------------------------------------------------------------- âncoras e nota
const curto = (s, n = 90) => { const t = limpo(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * Âncoras de um CNPJ: { pos: [{ ref, tipo, rotulo, v }], neg: [...], assinatura }.
 * Edital acompanhado e também marcado "sem relevância" para o CNPJ conta só como negativo.
 */
async function ancoras(cnpj, { fetch, soCache = false } = {}) {
  const { rows: [{ n: qtd }] } = await db.query('SELECT count(*)::int AS n FROM empresa_cnpjs WHERE company_id = $1', [cnpj.company_id]);
  const { rows: irr } = await db.query(
    `SELECT i.licitacao_id, i.comentario, l.objeto, v.vetor FROM irrelevantes i JOIN licitacoes l ON l.id = i.licitacao_id
       LEFT JOIN licitacoes_vetor v ON v.licitacao_id = i.licitacao_id AND v.modelo = $2
      WHERE i.cnpj_id = $1`, [cnpj.id, MODELO]);
  const negIds = new Set(irr.map((r) => String(r.licitacao_id)));
  const { rows: fav } = await db.query(
    `SELECT f.licitacao_id, f.apelido, l.objeto, v.vetor FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
       LEFT JOIN licitacoes_vetor v ON v.licitacao_id = f.licitacao_id AND v.modelo = $4
      WHERE f.company_id = $1 AND (f.cnpj_id = $2 OR (f.cnpj_id IS NULL AND $3::int = 1))
        AND f.status <> 'descartada'`, [cnpj.company_id, cnpj.id, qtd, MODELO]);
  const { rows: itens } = await db.query(
    "SELECT id, nome, sinonimos FROM catalogo_itens WHERE cnpj_id = $1 AND status = 'confirmado'", [cnpj.id]);
  const { rows: casos } = await db.query('SELECT id, titulo, objeto FROM catalogo_casos WHERE cnpj_id = $1 AND ativo', [cnpj.id]);
  const { rows: atestados } = await db.query(
    "SELECT id, cliente AS titulo, objeto FROM documentos_empresa WHERE company_id = $1 AND cnpj_id = $2 AND tipo = 'atestados' AND ativo AND objeto IS NOT NULL AND cliente IS NOT NULL", [cnpj.company_id, cnpj.id]);

  const textoItem = (it) => `${it.nome}${(it.sinonimos || []).length ? `: ${it.sinonimos.join(', ')}` : ''}`;
  const textoCaso = (k) => `${k.titulo}. ${k.objeto}`;
  const comentarios = irr.map((r) => limpo(r.comentario)).filter((c) => c.length >= 12);
  const tv = await vetoresDeTextos([...itens.map(textoItem), ...casos.map(textoCaso), ...atestados.map((k) => k.objeto), ...comentarios], { fetch, soCache });

  const pos = [];
  const neg = [];
  for (const r of fav) {
    if (!r.vetor || negIds.has(String(r.licitacao_id))) continue;
    pos.push({ ref: `e${r.licitacao_id}`, tipo: 'acompanhado', rotulo: `o edital acompanhado "${curto(r.apelido || r.objeto)}"`, v: deBytes(r.vetor) });
  }
  for (const it of itens) {
    const v = tv.get(limpo(textoItem(it)));
    if (v) pos.push({ ref: `i${it.id}`, tipo: 'catalogo', rotulo: `o item do catálogo "${curto(it.nome, 60)}"`, v });
  }
  for (const k of casos) {
    const v = tv.get(limpo(textoCaso(k)));
    if (v) pos.push({ ref: `c${k.id}`, tipo: 'caso', rotulo: `o caso de sucesso "${curto(k.titulo, 60)}"`, v });
  }
  for (const k of atestados) {
    const v = tv.get(limpo(k.objeto));
    if (v) pos.push({ ref: `a${k.id}`, tipo: 'caso', rotulo: `o atestado de "${curto(k.titulo, 60)}"`, v });
  }
  for (const r of irr) {
    if (r.vetor) neg.push({ ref: `e${r.licitacao_id}`, tipo: 'irrelevante', rotulo: `o edital sem relevância "${curto(r.objeto)}"`, v: deBytes(r.vetor) });
    const c = limpo(r.comentario);
    if (c.length >= 12 && tv.get(c)) neg.push({ ref: `m${r.licitacao_id}`, tipo: 'comentario', rotulo: `o comentário "${curto(c, 60)}"`, v: tv.get(c) });
  }
  const assinatura = crypto.createHash('md5')
    .update(JSON.stringify([VERSAO, MODELO, DIM, pos.map((a) => a.ref).sort(), neg.map((a) => a.ref).sort()])).digest('hex');
  return { pos, neg, assinatura };
}

/** Nota por significado de um vetor. ignorar = ref da âncora que não conta (o próprio edital). */
function pontuarVetor(v, anc, ignorar = null) {
  let pos = -1;
  let melhor = null;
  for (const a of anc.pos) {
    if (a.ref === ignorar) continue;
    const s = produto(v, a.v);
    if (s > pos) { pos = s; melhor = a; }
  }
  let neg = -1;
  let contra = null;
  for (const a of anc.neg) {
    if (a.ref === ignorar) continue;
    const s = produto(v, a.v);
    if (s > neg) { neg = s; contra = a; }
  }
  return { pos, neg, melhor, contra };
}
const aponta = (s, cal) => s.pos >= cal.limiar && s.pos - s.neg >= MARGEM;

/**
 * Limiar do CNPJ pelas próprias marcações: cada acompanhado e cada "sem relevância" (com vetor) é pontuado contra
 * as outras âncoras; escolhe o limiar com melhor F1 para separar acompanhados de "sem relevância".
 * Retorna { limiar, calibrado, acompanhados, achados, irrelevantes, barrados }.
 */
function calibrar(anc) {
  const posE = anc.pos.filter((a) => a.tipo === 'acompanhado');
  const negE = anc.neg.filter((a) => a.tipo === 'irrelevante');
  const sp = posE.map((a) => pontuarVetor(a.v, anc, a.ref));
  const sn = negE.map((a) => pontuarVetor(a.v, anc, a.ref));
  const medir = (limiar) => {
    const cal = { limiar };
    const tp = sp.filter((s) => aponta(s, cal)).length;
    const fp = sn.filter((s) => aponta(s, cal)).length;
    return { limiar, tp, fp, f1: tp ? (2 * tp) / (2 * tp + fp + (sp.length - tp)) : 0 };
  };
  const resumo = (m, calibrado) => ({ limiar: m.limiar, calibrado, acompanhados: sp.length, achados: m.tp, irrelevantes: sn.length, barrados: sn.length - m.fp });
  if (sp.length < MIN_CALIBRAR || sn.length < MIN_CALIBRAR) return resumo(medir(LIMIAR_PADRAO), false);
  let melhor = null;
  for (let t = LIMIAR_MIN; t <= LIMIAR_MAX + 1e-9; t += 0.01) {
    const m = medir(Math.round(t * 100) / 100);
    if (!melhor || m.f1 > melhor.f1 || (m.f1 === melhor.f1 && m.limiar > melhor.limiar)) melhor = m;
  }
  if (!melhor.tp) return resumo(medir(LIMIAR_PADRAO), false);
  return resumo(melhor, true);
}

/**
 * Etapa 2 para um CNPJ: pontua os vetores novos (ou todos, se as âncoras mudaram) e grava os editais apontados.
 */
async function pontuarCnpj(cnpj, { fetch, log = () => {} } = {}) {
  const anc = await ancoras(cnpj, { fetch });
  if (!anc.pos.length) {
    await db.query('DELETE FROM aderencias_semantica WHERE cnpj_id = $1', [cnpj.id]);
    await db.query(`UPDATE empresa_cnpjs SET semantica_assinatura = NULL, semantica_ate = 0, semantica_em = now(),
                    semantica_calibracao = $2 WHERE id = $1`, [cnpj.id, JSON.stringify({ semAncoras: true })]);
    return { apontados: 0, semAncoras: true };
  }
  let ate = Number(cnpj.semantica_ate) || 0;
  const cal = calibrar(anc);
  if (cnpj.semantica_assinatura !== anc.assinatura) {
    await db.query('DELETE FROM aderencias_semantica WHERE cnpj_id = $1', [cnpj.id]);
    ate = 0;
  }
  const ancoraEdital = new Set([...anc.pos, ...anc.neg].filter((a) => a.ref[0] === 'e').map((a) => a.ref.slice(1)));
  let apontados = 0;
  for (;;) {
    const { rows } = await db.query(
      'SELECT licitacao_id, seq, vetor FROM licitacoes_vetor WHERE seq > $1 AND modelo = $2 ORDER BY seq LIMIT 2000', [ate, MODELO]);
    if (!rows.length) break;
    const dados = [];
    // Cede a vez ao site a cada ~10 ms: 2000 vetores x todas as âncoras é conta pesada no processo do site.
    await require('./aderencia').calcularCedendo(rows, (r) => {
      if (ancoraEdital.has(String(r.licitacao_id))) return;
      const s = pontuarVetor(deBytes(r.vetor), anc);
      if (aponta(s, cal)) dados.push({ id: String(r.licitacao_id), s: s.pos, c: s.neg, p: s.melhor.rotulo });
    });
    if (dados.length) {
      await db.query(
        `INSERT INTO aderencias_semantica (licitacao_id, cnpj_id, company_id, semelhanca, contraria, parecido)
         SELECT x.id, $2, $3, x.s, x.c, x.p FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, s real, c real, p text)
         ON CONFLICT (licitacao_id, cnpj_id) DO UPDATE SET semelhanca = EXCLUDED.semelhanca, contraria = EXCLUDED.contraria,
           parecido = EXCLUDED.parecido, calculado_em = now()`, [JSON.stringify(dados), cnpj.id, cnpj.company_id]);
      apontados += dados.length;
    }
    ate = Number(rows[rows.length - 1].seq);
  }
  await db.query(`UPDATE empresa_cnpjs SET semantica_assinatura = $2, semantica_ate = $3, semantica_calibracao = $4, semantica_em = now()
                  WHERE id = $1`, [cnpj.id, anc.assinatura, ate, JSON.stringify({ ...cal, positivas: anc.pos.length, negativas: anc.neg.length })]);
  if (apontados) log(`[semantica] CNPJ ${cnpj.id}: ${apontados} edital(is) parecido(s) com o que acompanha (limiar ${cal.limiar})`);
  return { apontados, ...cal };
}

let rodando = null;
/** Roda as etapas 1 e 2 (depois de cada coleta). Sem VOYAGE_API_KEY não faz nada. */
async function rodar({ log = () => {}, fetch, prazoMs } = {}) {
  if (!configurado()) return { desligado: true };
  if (rodando) return rodando;
  rodando = (async () => {
    const vetores = await vetorizarEditais({ log, fetch, prazoMs });
    const { rows: cnpjs } = await db.query('SELECT id, company_id, semantica_assinatura, semantica_ate FROM empresa_cnpjs ORDER BY id');
    let apontados = 0;
    for (const c of cnpjs) {
      try { apontados += (await pontuarCnpj(c, { fetch, log })).apontados; } catch (e) { log(`[semantica] CNPJ ${c.id}: ${e.message}`); }
    }
    return { vetores, apontados };
  })();
  try { return await rodando; } finally { rodando = null; }
}

// ---------------------------------------------------------------- telas
const cacheAncoras = new Map(); // cnpj_id -> { em, anc }
async function ancorasEmCache(cnpj) {
  const x = cacheAncoras.get(cnpj.id);
  if (x && Date.now() - x.em < 10 * 60_000) return x.anc;
  const anc = await ancoras(cnpj, { soCache: true });
  cacheAncoras.set(cnpj.id, { em: Date.now(), anc });
  return anc;
}

/** Por que o significado aponta (ou não) o edital, por CNPJ: Map cnpj_id -> { semelhanca, contraria, parecido, contra, aponta, limiar }. */
async function explicar(companyId, licitacaoId) {
  const out = new Map();
  const { rows: [v] } = await db.query('SELECT vetor FROM licitacoes_vetor WHERE licitacao_id = $1 AND modelo = $2', [licitacaoId, MODELO]);
  if (!v) return out;
  const vet = deBytes(v.vetor);
  const { rows: cnpjs } = await db.query('SELECT id, company_id, semantica_calibracao FROM empresa_cnpjs WHERE company_id = $1', [companyId]);
  for (const c of cnpjs) {
    const anc = await ancorasEmCache(c);
    if (!anc.pos.length) continue;
    const s = pontuarVetor(vet, anc, `e${licitacaoId}`);
    const cal = { limiar: (c.semantica_calibracao && c.semantica_calibracao.limiar) || LIMIAR_PADRAO };
    out.set(c.id, { semelhanca: s.pos, contraria: s.neg, parecido: s.melhor && s.melhor.rotulo, contra: s.contra && s.contra.rotulo,
      aponta: aponta(s, cal), limiar: cal.limiar });
  }
  return out;
}

/**
 * Ordem da aba "Fiquei na dúvida" (pedido do Roberto, 2026-12-21: "re-ranquear"): para cada edital, a semelhança com o
 * que algum CNPJ da empresa acompanha e com o que marcou "sem relevância". Saldo = semelhança − contrária: quanto
 * maior, mais o edital se parece com o que a empresa quer e menos com o que já recusou.
 * Retorna Map licitacao_id (texto) -> { semelhanca, contraria, saldo, parecido, contra, cnpjId }; sem vetor = fora do Map.
 */
async function ranquear(companyId, licitacaoIds) {
  const out = new Map();
  if (!licitacaoIds.length) return out;
  const { rows: vets } = await db.query('SELECT licitacao_id, vetor FROM licitacoes_vetor WHERE licitacao_id = ANY($1::bigint[]) AND modelo = $2',
    [licitacaoIds.map(String), MODELO]);
  if (!vets.length) return out;
  const { rows: cnpjs } = await db.query('SELECT id, company_id FROM empresa_cnpjs WHERE company_id = $1', [companyId]);
  const ancs = [];
  for (const c of cnpjs) {
    const anc = await ancorasEmCache(c);
    if (anc.pos.length) ancs.push([c.id, anc]);
  }
  for (const r of vets) {
    const v = deBytes(r.vetor);
    let melhor = null;
    for (const [cnpjId, anc] of ancs) {
      const s = pontuarVetor(v, anc, `e${r.licitacao_id}`);
      const x = { semelhanca: s.pos, contraria: s.neg, saldo: s.pos - Math.max(0, s.neg), // sem nenhum "sem relevância" a contrária é -1: não conta
        parecido: s.melhor && s.melhor.rotulo, contra: s.contra && s.contra.rotulo, cnpjId };
      if (!melhor || x.saldo > melhor.saldo) melhor = x;
    }
    if (melhor) out.set(String(r.licitacao_id), melhor);
  }
  return out;
}

// Editais abertos apontados pelo significado para a empresa (ids, sem repetir entre CNPJs).
async function apontadosAbertos(companyId) {
  const { rows } = await db.query(
    `SELECT DISTINCT s.licitacao_id FROM aderencias_semantica s JOIN licitacoes l ON l.id = s.licitacao_id
      WHERE s.company_id = $1 AND ${dentroDoPerfilSql('$1')} AND (l.data_encerramento IS NULL OR l.data_encerramento >= now())`, [companyId]);
  return new Set(rows.map((r) => String(r.licitacao_id)));
}

/**
 * Botão "Re-ranquear agora" (pedido do Roberto, 2026-12-21): refaz na hora, para os CNPJs da empresa, o filtro por
 * significado com as marcações mais recentes (sem esperar o fim da coleta). Gera antes os vetores que faltam para os
 * editais acompanhados/marcados (até 20 s). Retorna { entraram, sairam, total } dos editais abertos apontados.
 */
async function reranquear(companyId, { fetch, log = () => {} } = {}) {
  if (!configurado()) return { desligado: true };
  if (rodando) await rodando.catch(() => {});
  const antes = await apontadosAbertos(companyId);
  rodando = (async () => {
    await vetorizarEditais({ log, fetch, prazoMs: 20_000, limite: 300 });
    const { rows: cnpjs } = await db.query('SELECT id, company_id, semantica_assinatura, semantica_ate FROM empresa_cnpjs WHERE company_id = $1 ORDER BY id', [companyId]);
    for (const c of cnpjs) {
      cacheAncoras.delete(c.id);
      await pontuarCnpj(c, { fetch, log });
    }
  })();
  try { await rodando; } finally { rodando = null; }
  const depois = await apontadosAbertos(companyId);
  return { entraram: [...depois].filter((x) => !antes.has(x)).length, sairam: [...antes].filter((x) => !depois.has(x)).length, total: depois.size };
}

/** Situação para o painel de acerto e o /diag. */
async function situacao(companyId = null, cnpjIds = null) {
  const { rows: [t] } = await db.query(
    `SELECT (SELECT count(*)::int FROM licitacoes_vetor WHERE modelo = $1) AS vetores,
            (SELECT max(criado_em) FROM licitacoes_vetor) AS ultimo_vetor`, [MODELO]);
  const { rows: cnpjs } = await db.query(
    `SELECT e.id, e.company_id, coalesce(e.razao_social, e.cnpj) AS nome, e.semantica_calibracao AS calibracao, e.semantica_em,
            (SELECT count(*)::int FROM aderencias_semantica s JOIN licitacoes l ON l.id = s.licitacao_id
              WHERE s.cnpj_id = e.id AND ${dentroDoPerfilSql('e.company_id')} AND (l.data_encerramento IS NULL OR l.data_encerramento >= now())) AS apontados_abertos
       FROM empresa_cnpjs e WHERE ($1::int IS NULL OR e.company_id = $1) AND ($2::int[] IS NULL OR e.id = ANY($2::int[])) ORDER BY e.id`,
    [companyId, cnpjIds]);
  return { configurado: configurado(), modelo: MODELO, dimensoes: DIM, margem: MARGEM, ...t, cnpjs };
}

module.exports = {
  configurado, vetorizar, vetorizarEditais, vetoresDeTextos, ancoras, pontuarVetor, calibrar, pontuarCnpj, rodar, explicar, ranquear, reranquear, situacao,
  textoEdital, normalizar, paraBytes, deBytes, produto, aponta, MODELO, DIM, MARGEM, LIMIAR_PADRAO,
};
