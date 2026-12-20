'use strict';
/**
 * Ferramentas que o assistente de IA pode usar.
 *   - Consulta (rodam na hora): ver_perfil, ver_historico, consultar_cnpj, buscar_catalogo, analisar_site, testar_palavra.
 *   - Sugestão (NÃO mudam o perfil): sugerir_* gravam uma sugestão pendente que o usuário aceita ou recusa na tela.
 */
const db = require('../db');
const { MODALIDADES_FILTRO: MODALIDADES } = require('../sources/modalidades'); // com a Dispensa Eletrônica ('8E')
const licitante = require('../licitante');
const aplicar = require('./aplicar');

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const arr = (description, items = { type: 'string' }) => ({ type: 'array', items, description });
const MOTIVO = str('Por que esta mudança ajuda (1 ou 2 frases, em português, para o usuário ler no cartão).');
const catItem = obj({ tipo: { type: 'string', enum: ['material', 'servico'] }, codigo: str('Código no catálogo') }, ['tipo', 'codigo']);

const DEFINICOES = [
  {
    name: 'ver_perfil',
    description: 'Mostra o perfil atual da empresa: CNPJs (com id, razão social, CNAEs, site, produtos/serviços, categorias CATMAT/CATSER, termos fracos), produtos da empresa, palavras especiais, combinações, palavras excluídas, UFs, perfil do licitante, sugestões pendentes e as recusadas recentemente. Use antes de sugerir qualquer mudança.',
    input_schema: obj({}),
  },
  {
    name: 'ver_historico',
    description: 'Mostra o que a empresa fez nas licitações nos últimos dias: editais marcados como "sem relevância" (com objeto, palavras excluídas e comentário), editais acompanhados (com status e nota) e a distribuição das notas de aderência por CNPJ. Base para sugerir ajustes do perfil.',
    input_schema: obj({ dias: { type: 'integer', description: 'Quantos dias para trás (padrão 30, máximo 180).' } }),
  },
  {
    name: 'consultar_cnpj',
    description: 'Consulta um CNPJ na Receita Federal (razão social, situação, município/UF, natureza jurídica e CNAEs). Não grava nada.',
    input_schema: obj({ cnpj: str('CNPJ com ou sem pontuação') }, ['cnpj']),
  },
  {
    name: 'buscar_catalogo',
    description: 'Busca categorias no catálogo oficial CATMAT (materiais) / CATSER (serviços) do Compras.gov.br. Use para achar o código certo antes de sugerir categorias.',
    input_schema: obj({ termo: str('Palavras a procurar (todas precisam aparecer), ex.: "notebook" ou "manutenção predial"'), tipo: { type: 'string', enum: ['material', 'servico'] } }, ['termo']),
  },
  {
    name: 'analisar_site',
    description: 'Lê o site da empresa (página inicial e até 4 páginas de produtos/serviços) e devolve os termos mais frequentes e um trecho do texto.',
    input_schema: obj({ url: str('Endereço do site') }, ['url']),
  },
  {
    name: 'testar_palavra',
    description: 'Conta quantas licitações da base contêm uma palavra ou expressão (todas as palavras) e mostra exemplos recentes de objetos. Use para ver se um termo é específico demais, genérico demais ou traz editais sem relação.',
    input_schema: obj({ palavra: str('Palavra ou expressão') }, ['palavra']),
  },
  {
    name: 'sugerir_cnpjs',
    description: 'Sugere incluir CNPJs participantes (só o administrador pode aceitar).',
    input_schema: obj({ cnpjs: arr('CNPJs'), motivo: MOTIVO }, ['cnpjs', 'motivo']),
  },
  {
    name: 'sugerir_palavras',
    description: `Sugere incluir e/ou remover palavras em uma das listas do perfil. alvo:
- "cnpj": produtos/serviços de UM CNPJ (precisa cnpj_id). É a lista principal: dá nota 4 (uma palavra específica) ou 5 (expressão de 2+ palavras ou 2+ produtos) quando aparece no objeto.
- "empresa": produtos/serviços que valem para todos os CNPJs.
- "especiais": palavras que, junto com um produto confirmado, dão nota 5+ (estrela) e alerta; sozinhas mandam o edital para "Fiquei na dúvida".
- "combinacoes": regras com & (ex.: "locação & veículos"): o edital precisa ter todas as partes, perto umas das outras (até 10 palavras); prevalece sobre palavras excluídas.
- "excluidas": edital com essa palavra recebe nota 1 (valem para a empresa toda).
- "termos_fracos": palavras de um CNPJ (precisa cnpj_id) que sozinhas não bastam para nota alta.`,
    input_schema: obj({
      alvo: { type: 'string', enum: Object.keys(aplicar.ALVOS) },
      cnpj_id: { type: 'integer', description: 'id do CNPJ (de ver_perfil); obrigatório para alvo cnpj e termos_fracos' },
      adicionar: arr('Palavras/expressões a incluir'),
      remover: arr('Palavras/expressões a remover (exatamente como estão no perfil)'),
      motivo: MOTIVO,
    }, ['alvo', 'motivo']),
  },
  {
    name: 'sugerir_categorias',
    description: 'Sugere incluir e/ou remover categorias CATMAT/CATSER de um CNPJ. Ao incluir, o nome da categoria também vira produto/serviço do CNPJ. Use códigos achados com buscar_catalogo.',
    input_schema: obj({ cnpj_id: { type: 'integer' }, adicionar: arr('Categorias a incluir', catItem), remover: arr('Categorias a remover', catItem), motivo: MOTIVO }, ['cnpj_id', 'motivo']),
  },
  {
    name: 'sugerir_ufs',
    description: 'Sugere a lista completa de UFs de interesse (substitui a atual). Lista vazia = todo o Brasil. Fora das UFs de interesse a nota cai 1 ponto.',
    input_schema: obj({ ufs: arr('Siglas das UFs, ex.: ["SP","RJ"]'), motivo: MOTIVO }, ['ufs', 'motivo']),
  },
  {
    name: 'sugerir_licitante',
    description: `Sugere o perfil do licitante (órgãos que interessam). Cada campo informado substitui o atual; lista vazia = aceita todos; campo omitido = não muda. Licitante fora do perfil recebe nota 1.
classificacoes: ${licitante.CLASSIFICACOES.join(' | ')}
esferas: ${licitante.ESFERAS.join(' | ')}
administracoes: ${licitante.ADMINISTRACOES.join(' | ')}
modalidades (código: nome): ${Object.entries(MODALIDADES).map(([k, v]) => `${k}: ${v}`).join(' | ')}`,
    input_schema: obj({
      classificacoes: arr('Classificações jurídicas'), esferas: arr('Esferas'), administracoes: arr('Administração'),
      modalidades: arr('Códigos das modalidades, ex.: ["6","8"]'), motivo: MOTIVO,
    }, ['motivo']),
  },
];

const TIPO_DA_SUGESTAO = { sugerir_cnpjs: 'cnpjs', sugerir_palavras: 'palavras', sugerir_categorias: 'categorias', sugerir_ufs: 'ufs', sugerir_licitante: 'licitante' };
const fmtCnpj = (c) => String(c || '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');

async function verPerfil(companyId) {
  const perfil = require('../perfil');
  const { rows: [c] } = await db.query('SELECT * FROM companies WHERE id = $1', [companyId]);
  const { rows: cnpjs } = await db.query('SELECT * FROM empresa_cnpjs WHERE company_id = $1 ORDER BY id', [companyId]);
  const { rows: cats } = await db.query('SELECT cnpj_id, tipo, codigo, nome FROM cnpj_categorias WHERE cnpj_id = ANY($1)', [cnpjs.map((x) => x.id)]);
  const { rows: itensCat } = await db.query('SELECT cnpj_id, nome, sinonimos, status FROM catalogo_itens WHERE company_id = $1 ORDER BY nome', [companyId]);
  const doCatalogo = (id, st) => itensCat.filter((i) => i.cnpj_id === id && i.status === st).map((i) => (i.sinonimos.length ? `${i.nome} (${i.sinonimos.join(', ')})` : i.nome));
  const { rows: sug } = await db.query(
    `SELECT id, status, descricao, motivo, criado_em FROM perfil_sugestoes
      WHERE company_id = $1 AND (status = 'pendente' OR (status = 'recusada' AND decidido_em > now() - interval '90 days'))
      ORDER BY criado_em DESC LIMIT 60`, [companyId]);
  return {
    empresa: c.name,
    cnpjs: cnpjs.map((x) => ({
      cnpj_id: x.id, cnpj: fmtCnpj(x.cnpj), razao_social: x.razao_social, nome_fantasia: x.nome_fantasia,
      local: [x.municipio, x.uf].filter(Boolean).join('/'), situacao: x.situacao, site: x.site,
      consulta_receita: x.atualizado_em ? (x.consulta_ok ? 'ok' : `falhou: ${x.consulta_erro}`) : 'em andamento',
      cnaes: (x.cnaes || []).map((a) => `${a.principal ? '(principal) ' : ''}${a.codigo} ${a.descricao}`),
      sugestoes_das_atividades_nao_confirmadas: perfil.sugerirPalavras(x.cnaes || []).slice(0, 25),
      produtos_servicos: x.palavras_chave, termos_fracos: x.termos_fracos,
      categorias: cats.filter((k) => k.cnpj_id === x.id).map((k) => `${k.tipo} ${k.codigo} ${k.nome}`),
      catalogo_inteligente: {
        confirmados: doCatalogo(x.id, 'confirmado'),
        sugeridos_nao_revisados: doCatalogo(x.id, 'sugerido'),
        recusados: doCatalogo(x.id, 'recusado'),
      },
    })),
    produtos_servicos_empresa: c.palavras_chave,
    palavras_especiais: c.palavras_especiais,
    combinacoes: c.palavras_combinadas,
    palavras_excluidas: c.palavras_excluir,
    ufs_interesse: c.ufs_interesse.length ? c.ufs_interesse : 'todas',
    perfil_licitante: {
      classificacoes: c.licitante_classificacoes.length ? c.licitante_classificacoes : 'todas',
      esferas: c.licitante_esferas.length ? c.licitante_esferas : 'todas',
      administracoes: c.licitante_administracoes.length ? c.licitante_administracoes : 'todas',
      modalidades: c.licitante_modalidades.length ? c.licitante_modalidades.map((m) => `${m}: ${MODALIDADES[m]}`) : 'todas',
    },
    sugestoes_pendentes: sug.filter((s) => s.status === 'pendente').map((s) => ({ id: s.id, descricao: s.descricao })),
    sugestoes_recusadas_recentes: sug.filter((s) => s.status === 'recusada').map((s) => s.descricao),
  };
}

async function verHistorico(companyId, dias) {
  dias = Math.min(Math.max(Number(dias) || 30, 1), 180);
  const { rows: irr } = await db.query(
    `SELECT i.objeto, coalesce(e.razao_social, e.cnpj) AS cnpj, i.nota_anterior, i.motivo_anterior, i.excluir, i.termos_fracos, i.comentario, i.motivo_tipo, i.criado_em::date AS data
       FROM irrelevantes i JOIN empresa_cnpjs e ON e.id = i.cnpj_id
      WHERE i.company_id = $1 AND i.criado_em > now() - make_interval(days => $2) ORDER BY i.criado_em DESC LIMIT 80`, [companyId, dias]);
  const { rows: fav } = await db.query(
    `SELECT l.objeto, l.orgao_nome, l.modalidade, l.uf, f.status, f.created_at::date AS data,
            (SELECT coalesce(e.razao_social, e.cnpj) FROM empresa_cnpjs e WHERE e.id = f.cnpj_id) AS cnpj_acompanhamento,
            (SELECT max(a.nota) FROM aderencias a WHERE a.licitacao_id = f.licitacao_id AND a.company_id = f.company_id) AS nota
       FROM favoritos f JOIN licitacoes l ON l.id = f.licitacao_id
      WHERE f.company_id = $1 AND f.updated_at > now() - make_interval(days => $2) ORDER BY f.updated_at DESC LIMIT 80`, [companyId, dias]);
  const { rows: notas } = await db.query(
    `SELECT coalesce(e.razao_social, e.cnpj) AS cnpj, a.nota, count(*)::int AS editais
       FROM aderencias a JOIN empresa_cnpjs e ON e.id = a.cnpj_id JOIN licitacoes l ON l.id = a.licitacao_id
      WHERE a.company_id = $1 AND l.updated_at > now() - make_interval(days => $2)
      GROUP BY 1, 2 ORDER BY 1, 2 DESC`, [companyId, dias]);
  const corta = (s) => String(s || '').slice(0, 400);
  return {
    periodo_dias: dias,
    marcados_sem_relevancia: irr.map((r) => ({ ...r, objeto: corta(r.objeto), motivo_tipo: require('../catalogo-inteligente').MOTIVOS_IRRELEVANTE[r.motivo_tipo] || null })),
    acompanhados: fav.map((r) => ({ ...r, objeto: corta(r.objeto) })),
    notas_por_cnpj: notas,
    observacao: 'Notas 1 não são gravadas (ausência = nota 1). "acompanhados" = editais que a empresa decidiu seguir (sinal forte de interesse; status descartada/perdeu também é informativo).',
  };
}

async function testarPalavra(palavra) {
  const { prefixQuery, tokens } = require('../aderencia');
  const q = prefixQuery(tokens(palavra), '&');
  if (!q) return { erro: 'Palavra muito curta ou genérica demais para testar.' };
  const { rows: [{ n }] } = await db.query("SELECT count(*)::int AS n FROM licitacoes WHERE busca_simples @@ to_tsquery('simple', $1)", [q]);
  const { rows: [{ total }] } = await db.query('SELECT count(*)::int AS total FROM licitacoes');
  const { rows } = await db.query(
    "SELECT left(objeto, 220) AS objeto, uf FROM licitacoes WHERE busca_simples @@ to_tsquery('simple', $1) ORDER BY data_publicacao DESC NULLS LAST LIMIT 8", [q]);
  return { palavra, licitacoes_com_a_palavra: n, total_na_base: total, exemplos: rows };
}

/** Executa uma ferramenta. ctx = { companyId, userId, conversaId, origem }. Retorna { texto, sugestao? }. */
async function executar(nome, input, ctx) {
  input = input || {};
  const json = (v) => JSON.stringify(v);
  try {
    if (nome === 'ver_perfil') return { texto: json(await verPerfil(ctx.companyId)) };
    if (nome === 'ver_historico') return { texto: json(await verHistorico(ctx.companyId, input.dias)) };
    if (nome === 'consultar_cnpj') {
      const perfil = require('../perfil');
      const c = String(input.cnpj || '').replace(/\D/g, '');
      if (!perfil.cnpjValido(c)) return { texto: 'CNPJ inválido (dígitos verificadores não conferem).', erro: true };
      return { texto: json(await perfil.consultarCnpj(c)) };
    }
    if (nome === 'buscar_catalogo') {
      const r = await require('../catalogo').buscar(input.termo, { tipo: input.tipo || null, limite: 15 });
      const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM catalogo');
      if (!n) return { texto: 'O catálogo CATMAT/CATSER ainda não foi importado nesta instalação (Plataforma → Catálogo). Sugira palavras-chave em vez de categorias.' };
      return { texto: json(r.map((x) => ({ tipo: x.tipo, codigo: x.codigo, nome: x.nome, classe: x.classe }))) };
    }
    if (nome === 'analisar_site') {
      const catalogo = require('../catalogo');
      const texto = await catalogo.lerSite(String(input.url || ''));
      return { texto: json({ termos_frequentes: catalogo.termosFrequentes(texto, 40), trecho: texto.replace(/\s+/g, ' ').slice(0, 3000) }) };
    }
    if (nome === 'testar_palavra') return { texto: json(await testarPalavra(String(input.palavra || ''))) };
    const tipo = TIPO_DA_SUGESTAO[nome];
    if (tipo) {
      const { motivo, ...dados } = input;
      const s = await aplicar.registrar({ companyId: ctx.companyId, conversaId: ctx.conversaId, origem: ctx.origem, tipo, dados, motivo, userId: ctx.userId });
      return { texto: `Sugestão nº ${s.id} registrada: "${s.descricao}". Ela aparece para o usuário com os botões Aceitar e Recusar; o perfil só muda se ele aceitar.`, sugestao: s };
    }
    return { texto: `Ferramenta desconhecida: ${nome}`, erro: true };
  } catch (e) {
    if (!(e instanceof aplicar.ErroSugestao)) console.error(`[assistente] ${nome}:`, e.message);
    return { texto: `Erro: ${e.message}`, erro: true };
  }
}

module.exports = { DEFINICOES, executar, verPerfil, verHistorico };
