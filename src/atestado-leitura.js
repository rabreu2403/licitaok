'use strict';
/**
 * Leitura do Atestado de Capacidade Técnica pela IA. O atestado é um cadastro só (documentos_empresa), enviado pelo Catálogo
 * Inteligente ou por Documentos › Atestados, e aparece nas duas telas.
 *
 * A IA tira do PDF: os serviços prestados (itens SUGERIDOS do Catálogo Inteligente, que alguém confirma ou recusa) e o cliente,
 * o objeto, a emissão e as palavras comprovadas. Ela só preenche o que está em branco: o que a pessoa escreveu fica.
 */
const db = require('./db');
const catIA = require('./catalogo-inteligente');

const MAX_BYTES = catIA.MAX_PDF_MB * 1024 * 1024;
const PRESA_MIN = 10;
const str = { type: 'string' };
const ESQUEMA = {
  type: 'object', additionalProperties: false,
  required: ['e_atestado', 'quantos', 'cliente', 'objeto', 'emitido_em', 'termos', 'itens'],
  properties: {
    e_atestado: { type: 'boolean' }, quantos: { type: 'integer' }, cliente: str, objeto: str, emitido_em: str,
    termos: { type: 'array', items: str }, itens: catIA.ESQUEMA_DOC.properties.itens,
  },
};
const SISTEMA = `${catIA.INTRO}

Agora você lê um ATESTADO DE CAPACIDADE TÉCNICA: a declaração de um cliente de que a empresa executou um serviço ou forneceu um bem. Extraia:

1. "e_atestado": false se o documento não for um atestado, certidão de acervo ou declaração de capacidade técnica. "quantos": quantos atestados diferentes há no arquivo. Se houver mais de um, extraia os dados do primeiro.
2. "cliente": quem emitiu o atestado (o contratante, nunca a empresa atestada). "objeto": o que foi executado, escrito como o objeto de um edital, com quantidades e período quando houver (até 600 caracteres). "emitido_em": data de emissão em AAAA-MM-DD (não a do contrato). Use "" para o que o documento não disser. Nada inventado.
3. "termos": 2 a 5 expressões específicas, de 2 a 4 palavras, que um edital parecido traria no objeto. Nada genérico.
4. "itens": os produtos e serviços do catálogo que o atestado comprova (origem "documento"; evidência = trecho curto do atestado).
${catIA.REGRAS_ITENS}`;

const limpo = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max) || null;

/** Campos do atestado a partir da resposta da IA; data impossível ou no futuro vira vazio. */
function normalizar(dados) {
  const s = String(dados.emitido_em || '');
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  const dataOk = d && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && s >= '1980-01-01' && d.getTime() <= Date.now() + 86400000;
  return { cliente: limpo(dados.cliente, 200), objeto: limpo(dados.objeto, 3000), emitido: dataOk ? s : null,
    termos: [...new Set((dados.termos || []).map((t) => limpo(t, 80)).filter((t) => t && catIA.especifico(t)))].slice(0, 6) };
}

async function ler(id) {
  const assistente = require('./assistente');
  const { rows: [doc] } = await db.query(
    "SELECT d.*, u.name AS autor FROM documentos_empresa d LEFT JOIN users u ON u.id = d.enviado_por WHERE d.id = $1 AND d.tipo = 'atestados' AND d.ativo", [id]);
  if (!doc) return { ok: false, msg: 'Atestado não encontrado.' };
  if (!catIA.ehPdf(doc.conteudo)) return { ok: false, msg: 'A IA só lê atestado em PDF.' };
  if (doc.tamanho > MAX_BYTES) return { ok: false, msg: `A IA só lê PDF de até ${catIA.MAX_PDF_MB} MB.` };
  const ctx = await catIA.contexto(doc.cnpj_id);
  let dados;
  try {
    dados = catIA.lerJson(await assistente.criarMensagem({
      model: assistente.MODELO, max_tokens: 12000, system: SISTEMA,
      messages: [{ role: 'user', content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: doc.conteudo.toString('base64') }, title: String(doc.titulo || doc.nome_arquivo).slice(0, 200) },
        { type: 'text', text: [...catIA.linhasPerfil(ctx), '', 'Leia o atestado acima.'].join('\n') }] }],
      output_config: { effort: assistente.ESFORCO, format: { type: 'json_schema', schema: ESQUEMA } },
    }, { origem: 'atestado_leitura' }));
  } catch (e) {
    const Anthropic = require('@anthropic-ai/sdk');
    if (e instanceof Anthropic.BadRequestError && /pdf|document|page/i.test(e.message)) return { ok: false, msg: 'O PDF não pôde ser lido (protegido ou grande demais).' };
    if (e instanceof Anthropic.APIError) return { ok: false, msg: assistente.mensagemDeErro(e) || 'Não consegui falar com a IA agora. Tente de novo em instantes.' };
    return { ok: false, msg: e.message };
  }
  if (!dados.e_atestado) return { ok: false, msg: 'O arquivo não parece ser um atestado de capacidade técnica.' };
  const c = normalizar(dados);
  // Só o que está em branco. Arquivado durante a leitura: nada muda.
  const { rows: [at] } = await db.query(
    `UPDATE documentos_empresa SET cliente = coalesce(cliente, $2), titulo = coalesce(titulo, $2), objeto = coalesce(objeto, $3),
            emitido_em = coalesce(emitido_em, $4::date), termos = CASE WHEN termos = '{}' THEN $5::text[] ELSE termos END
      WHERE id = $1 AND ativo RETURNING cliente, objeto, emitido_em`, [id, c.cliente, c.objeto, c.emitido, c.termos]);
  if (!at) return { ok: false, msg: 'O atestado foi arquivado durante a leitura.' };
  const itens = catIA.normalizarItens(dados.itens, ctx.itens).map((it) => ({ ...it, origem: 'documento', evidencia: `Atestado ${at.cliente || doc.nome_arquivo}: ${it.evidencia || ''}`.slice(0, 240) }));
  const novos = await catIA.gravarItens(doc.company_id, doc.cnpj_id, itens);
  await require('./atestados').aposMudar({ id: doc.enviado_por, name: doc.autor, company_id: doc.company_id }, doc, `atestado lido pela IA: ${at.cliente || doc.nome_arquivo}`);
  const falta = [!at.cliente && 'cliente', !at.objeto && 'objeto', !at.emitido_em && 'data de emissão'].filter(Boolean);
  return { ok: true, novos, msg: [`${novos === 1 ? '1 item novo' : `${novos} itens novos`} no Catálogo Inteligente.`,
    falta.length ? `Não encontrei: ${falta.join(', ')}.` : '', dados.quantos > 1 ? `O arquivo tem ${dados.quantos} atestados e só o primeiro foi lido: envie um por arquivo.` : ''].filter(Boolean).join(' ') };
}

/** Começa a leitura em segundo plano. false = já está lendo, não há PDF ou a IA está desligada. */
async function iniciar(id) {
  if (!catIA.configurado()) return false;
  const { rowCount } = await db.query(
    `UPDATE documentos_empresa SET leitura_status = 'lendo', leitura_desde = now(), leitura_msg = NULL
      WHERE id = $1 AND tipo = 'atestados' AND ativo AND tamanho > 0 AND (mime ILIKE '%pdf%' OR nome_arquivo ILIKE '%.pdf')
        AND (leitura_status IS DISTINCT FROM 'lendo' OR leitura_desde < now() - make_interval(mins => ${PRESA_MIN}))`, [id]);
  if (!rowCount) return false;
  (async () => {
    let r;
    try { r = await ler(id); } catch (e) { console.error('[atestado-leitura]', e); r = { ok: false, msg: 'Erro inesperado ao ler o atestado.' }; }
    await db.query('UPDATE documentos_empresa SET leitura_status = $2, leitura_msg = $3, leitura_desde = NULL WHERE id = $1', [id, r.ok ? 'lido' : 'erro', r.msg]).catch(() => {});
  })();
  return true;
}

const lendo = (d) => d.leitura_status === 'lendo' && !!d.leitura_desde && Date.now() - new Date(d.leitura_desde).getTime() < PRESA_MIN * 60_000;

/** Envio pelo Catálogo Inteligente (PDF ou link de PDF): só o arquivo basta, o resto a IA preenche. Retorna { ok, mensagem }. */
async function enviar(user, cnpjId, { titulo, url, arquivo }) {
  let arq = arquivo ? { nome: Buffer.from(arquivo.originalname || 'atestado.pdf', 'latin1').toString('utf8'), buffer: arquivo.buffer } : null;
  if (!arq) {
    const link = String(url || '').trim();
    if (!link) return { ok: false, mensagem: 'Envie o PDF do atestado ou cole um link.' };
    try {
      const u = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
      const { buf } = await require('./sources/http').getBuffer(u.href, { maxBytes: MAX_BYTES, publico: true });
      let nome = u.pathname.split('/').pop() || 'atestado.pdf';
      try { nome = decodeURIComponent(nome); } catch { /* nome com % solto: fica como veio */ }
      arq = { nome: /\.pdf$/i.test(nome) ? nome : `${nome}.pdf`, buffer: buf };
    } catch (e) { return { ok: false, mensagem: `Não consegui abrir o link: ${e.message}.` }; }
  }
  if (!catIA.ehPdf(arq.buffer)) return { ok: false, mensagem: 'O atestado precisa ser um PDF.' };
  const id = await require('./agente-vinicius').guardar(user.company_id, { cnpjId, tipo: 'atestados', titulo: limpo(titulo, 200), arquivo: { ...arq, mime: 'application/pdf' } }, user);
  await iniciar(id);
  return { ok: true, id, mensagem: 'Atestado incluído. A IA está lendo (cerca de 1 minuto). Ele também aparece em Documentos › Atestados de clientes.' };
}

module.exports = { configurado: catIA.configurado, ler, iniciar, lendo, enviar, normalizar, ESQUEMA };
