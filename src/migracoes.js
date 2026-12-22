'use strict';
// Migrações de dados que rodam uma única vez (registradas na tabela migracoes_dados).
// REGRA (proteção de dados): uma migração pode recalcular ou completar dados, mas nunca apagar dados de
// usuários: nada de DELETE, TRUNCATE ou DROP aqui (o teste test/protecao-dados.test.js confere).
// Antes da primeira migração pendente é feito um backup do banco (src/backup.js).
const db = require('./db');
const { sugerirPalavras } = require('./perfil');
const { sem } = require('./sources/text');

const MIGRACOES = {
  // O nome do órgão escrito dentro do objeto deixou de contar para as regras: recalcula todas as notas.
  async '2026-11-28-nome-orgao-no-objeto'() {
    await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
    require('./aderencia').pontuar({ log: console.log }).catch((e) => console.error('[aderencia]', e.message));
    return 'recálculo iniciado';
  },
  // As palavras passaram a casar só inteiras ("SAP" não casa mais "SAPATO"): recalcula todas as notas.
  async '2026-11-28-palavra-inteira'() {
    await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
    require('./aderencia').pontuar({ log: console.log }).catch((e) => console.error('[aderencia]', e.message));
    return 'recálculo iniciado';
  },
  // Versões anteriores preenchiam as palavras-chave do CNPJ automaticamente com sugestões dos CNAEs,
  // o que dava nota alta a editais sem relação. Remove essas palavras não confirmadas e recalcula.
  async '2026-11-28-palavras-cnae-nao-confirmadas'() {
    const { rows } = await db.query('SELECT id, company_id, cnaes, palavras_chave FROM empresa_cnpjs WHERE cardinality(palavras_chave) > 0');
    const empresas = new Set();
    for (const r of rows) {
      const auto = new Set(sugerirPalavras(r.cnaes || []).slice(0, 15).map(sem));
      const { rows: cats } = await db.query('SELECT nome FROM cnpj_categorias WHERE cnpj_id = $1', [r.id]);
      const deCategorias = new Set(cats.map((c) => sem(String(c.nome).toLowerCase().replace(/[,;].*$/, '').trim())));
      const ficam = r.palavras_chave.filter((p) => !auto.has(sem(p)) || deCategorias.has(sem(p)));
      if (ficam.length !== r.palavras_chave.length) {
        await db.query('UPDATE empresa_cnpjs SET palavras_chave = $2, pontuado_ate = NULL WHERE id = $1', [r.id, ficam]);
        empresas.add(r.company_id);
      }
    }
    return `${empresas.size} empresa(s) ajustada(s)`;
  },
  // A regra de aderência mudou: recalcula todas as notas.
  async '2026-11-28-recalcular-aderencia'() {
    await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
    require('./aderencia').pontuar({ log: console.log }).catch((e) => console.error('[aderencia]', e.message));
    return 'recálculo iniciado';
  },
};

MIGRACOES['2026-11-28-perfil-licitante'] = async () => {
  const r = await require('./licitante').enriquecer({ limite: 0 });
  await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
  return `${r.novos} órgão(s) classificado(s) pelo nome`;
};

MIGRACOES['2026-11-28-palavras-especiais'] = async () => {
  await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
  return 'notas serão recalculadas (CNAE não seleciona mais; palavras especiais)';
};

MIGRACOES['2026-11-29-especiais-delimitadas-sem-links'] = async () => {
  await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
  require('./aderencia').pontuar({ log: console.log }).catch((e) => console.error('[aderencia]', e.message));
  return 'recálculo iniciado (palavras especiais só entre espaço/vírgula/ponto; links ignorados)';
};

MIGRACOES['2026-11-29-combinacao-prevalece-exclusao'] = async () => {
  await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
  require('./aderencia').pontuar({ log: console.log }).catch((e) => console.error('[aderencia]', e.message));
  return 'recálculo iniciado (combinação de palavras prevalece sobre palavras excluídas)';
};

MIGRACOES['2026-11-29-historico-perfil'] = async () => require('./historico').importarAnteriores();

// CNPJs por usuário: quem já usava o app fica habilitado em todos os CNPJs da empresa (pode ajustar em Minha conta),
// e acompanhamentos de empresas com um único CNPJ ficam vinculados a ele.
MIGRACOES['2026-11-29-cnpjs-por-usuario'] = async () => {
  const r1 = await db.query(
    `INSERT INTO usuario_cnpjs (user_id, cnpj_id)
     SELECT u.id, e.id FROM users u JOIN empresa_cnpjs e ON e.company_id = u.company_id ON CONFLICT DO NOTHING`);
  const r2 = await db.query(
    `UPDATE favoritos f SET cnpj_id = (SELECT min(e.id) FROM empresa_cnpjs e WHERE e.company_id = f.company_id)
      WHERE f.cnpj_id IS NULL AND (SELECT count(*) FROM empresa_cnpjs e WHERE e.company_id = f.company_id) = 1`);
  return `${r1.rowCount} habilitação(ões) de CNPJ; ${r2.rowCount} acompanhamento(s) vinculado(s) ao único CNPJ`;
};

// O Compras.gov.br gravava o próprio código de modalidade (6 = Dispensa) no lugar do código do PNCP
// (6 = Pregão Eletrônico), e editais de Dispensa passavam pelo filtro de modalidades do perfil.
// Corrige o código pelo nome da modalidade gravado no edital (só o modalidade_id muda; nada é apagado).
MIGRACOES['2026-12-01-modalidade-id-pelo-nome'] = async () => {
  const { modalidadePorNome } = require('./sources/modalidades');
  const { rows } = await db.query('SELECT DISTINCT modalidade, modalidade_id FROM licitacoes WHERE modalidade IS NOT NULL');
  let n = 0;
  for (const r of rows) {
    const certo = modalidadePorNome(r.modalidade);
    if (!certo || certo === r.modalidade_id) continue;
    const u = await db.query('UPDATE licitacoes SET modalidade_id = $3 WHERE modalidade = $1 AND modalidade_id IS NOT DISTINCT FROM $2',
      [r.modalidade, r.modalidade_id, certo]);
    n += u.rowCount;
  }
  return `${n} edital(is) com o código de modalidade corrigido`;
};

// Regra do Roberto: aviso de Diário Oficial não é licitação própria (duplicava o edital da fonte original, ex.: o
// pregão de TI da ANS). As licitações que vieram só de diário são copiadas para avisos_diario e ficam ocultas
// (nada é apagado; as que alguma empresa acompanha continuam visíveis). Depois, cada aviso procura o edital nas fontes mapeadas.
MIGRACOES['2026-12-01-diarios-so-localizam-edital'] = async () => {
  const { rows } = await db.query("SELECT slug, tipo FROM fontes WHERE tipo IN ('dou', 'doe', 'plataforma')");
  const diarios = rows.filter((r) => r.tipo !== 'plataforma').map((r) => r.slug);
  const auxiliares = rows.map((r) => r.slug);
  if (!diarios.length) return 'nenhuma fonte de diário';
  const soDiario = `l.fontes && $1::text[] AND NOT EXISTS (SELECT 1 FROM unnest(l.fontes) s WHERE NOT (s = ANY($2::text[])))`;
  const ins = await db.query(
    `INSERT INTO avisos_diario (chave, fonte, numero, processo, objeto, modalidade, orgao_nome, unidade_nome, esfera, uf, municipio,
                                valor_estimado, data_publicacao, link, link_origem, plataforma, raw)
     SELECT l.chave, (SELECT s FROM unnest(l.fontes) s WHERE s = ANY($1::text[]) LIMIT 1), l.numero, l.processo, l.objeto, l.modalidade,
            l.orgao_nome, l.unidade_nome, l.esfera, l.uf, l.municipio, l.valor_estimado, l.data_publicacao, l.link, l.link_origem, l.plataforma, l.raw
       FROM licitacoes l WHERE ${soDiario}
     ON CONFLICT (chave) DO NOTHING`, [diarios, auxiliares]);
  const upd = await db.query(
    `UPDATE licitacoes l SET oculta = true
      WHERE ${soDiario} AND NOT EXISTS (SELECT 1 FROM favoritos f WHERE f.licitacao_id = l.id)`, [diarios, auxiliares]);
  // Plataforma da disputa dos avisos gravados antes da coluna existir.
  const plataformas = require('./plataformas');
  const { rows: semPlat } = await db.query('SELECT id, objeto, link_origem, raw FROM avisos_diario WHERE plataforma IS NULL');
  for (const a of semPlat) {
    const p = plataformas.detectar({ ...a, fontes: [] });
    if (p) await db.query('UPDATE avisos_diario SET plataforma = $2 WHERE id = $1', [a.id, p]);
  }
  const r = await require('./diarios').casarPendentes({ dias: 3650, limite: 100000 });
  return `${ins.rowCount} aviso(s) de diário separados; ${upd.rowCount} licitação(ões) só de diário ocultadas; ${r.casados} localizada(s) nas fontes mapeadas`;
};

// Avisos de diário eram ligados por engano a licitações de outro órgão só pelo número ("2/2026") e por
// palavras comuns do órgão ("Fundo Municipal de Saúde"). Na remoção de duplicatas, a nota da duplicata
// (calculada com o texto do aviso) era passada para a licitação errada: na lista aparecia nota 5, no
// detalhe nota 1. Desfaz as ligações erradas e recalcula todas as notas do zero.
MIGRACOES['2026-12-02-desfaz-casamentos-errados-e-recalcula'] = async () => {
  const r = await require('./diarios').revisarCasamentos({ log: console.log });
  await db.query('UPDATE empresa_cnpjs SET pontuado_ate = NULL');
  require('./aderencia').pontuar({ log: console.log }).catch((e) => console.error('[aderencia]', e.message));
  return `${r.desfeitos} de ${r.conferidos} ligação(ões) de aviso desfeita(s); recálculo das notas iniciado`;
};

// Sigla dos órgãos (Plataforma > Órgãos): preenche os já cadastrados pela tabela de siglas conhecidas e pelo nome.
MIGRACOES['2026-12-03-siglas-orgaos'] = async () => {
  const { siglaDeduzida } = require('./apelido');
  const { rows } = await db.query('SELECT cnpj, nome FROM orgaos WHERE sigla IS NULL');
  let n = 0;
  for (const o of rows) {
    const d = siglaDeduzida(o.nome);
    if (!d) continue;
    await db.query('UPDATE orgaos SET sigla = $2, sigla_fonte = $3 WHERE cnpj = $1 AND sigla IS NULL', [o.cnpj, d.sigla, d.fonte]);
    n++;
  }
  return `${n} de ${rows.length} órgão(s) ganharam sigla`;
};

// Regra do Roberto: município/prefeitura/câmara não viram sigla ("PMJATAI", "PM Piracanjuba" vieram da IA).
// Passa a "Mun. de Jataí" / "Pref. de X" / "Câm. de X" em todos os órgãos assim, menos os corrigidos à mão.
MIGRACOES['2026-12-03-siglas-municipios'] = async () => {
  const { siglaDeduzida } = require('./apelido');
  const { rows } = await db.query(
    "SELECT cnpj, nome FROM orgaos WHERE nome ~* '^(munic[ií]pio|prefeitura|c[aâ]mara municipal) ' AND sigla_fonte IS DISTINCT FROM 'manual'");
  let n = 0;
  for (const o of rows) {
    const d = siglaDeduzida(o.nome);
    if (!d || d.fonte !== 'regra') continue;
    await db.query("UPDATE orgaos SET sigla = $2, sigla_fonte = 'regra' WHERE cnpj = $1 AND sigla_fonte IS DISTINCT FROM 'manual'", [o.cnpj, d.sigla]);
    n++;
  }
  return `${n} órgão(s) municipais com a sigla trocada por "Mun./Pref./Câm. de <cidade>"`;
};

// Ministério também (Roberto): "Min. da Saúde" em vez de MS. Refaz municípios para pegar os acentos ("Mun. de Jataí").
MIGRACOES['2026-12-03-siglas-ministerios'] = async () => {
  const { siglaDeduzida } = require('./apelido');
  const { rows } = await db.query(
    "SELECT cnpj, nome FROM orgaos WHERE nome ~* '^(munic[ií]pio|prefeitura|c[aâ]mara municipal|minist[eé]rio) ' AND sigla_fonte IS DISTINCT FROM 'manual'");
  let n = 0;
  for (const o of rows) {
    const d = siglaDeduzida(o.nome);
    if (!d || d.fonte !== 'regra') continue;
    await db.query("UPDATE orgaos SET sigla = $2, sigla_fonte = 'regra' WHERE cnpj = $1 AND sigla_fonte IS DISTINCT FROM 'manual'", [o.cnpj, d.sigla]);
    n++;
  }
  return `${n} órgão(s) (ministérios e municipais) com "Min./Mun./Pref./Câm. de ..."`;
};

// Petronect (fonte ia-petronect, tipo api): a esfera vinha "federal" (minúsculo) e os editais ficavam fora do
// perfil de licitante de quem marcou "Federal" (nota 1: a oportunidade 7004690144, de fábrica de software, não
// aparecia para a Blend IT). Também passa a ler a família/descrição dos itens como informação complementar
// ("Fábrica de software TI"), que entra na nota. Corrige a configuração, regrava os editais já coletados e
// marca as licitações com esfera fora do padrão para a nota ser recalculada.
MIGRACOES['2026-12-03-petronect-esfera-e-itens'] = async () => {
  const api = require('./sources/api');
  const { rows: fontes } = await db.query(
    "SELECT id, slug, config FROM fontes WHERE tipo = 'api' AND (slug = 'ia-petronect' OR config->>'url' ILIKE '%petronect.com.br%')");
  let editais = 0;
  for (const f of fontes) {
    const cfg = { ...(f.config || {}) };
    cfg.campos = { ...(cfg.campos || {}) };
    if (cfg.campos.informacao_complementar === undefined) {
      cfg.campos.informacao_complementar = ['DESC_DETAIL', 'ITEMS.*.FAMILY_DESCR', 'ITEMS.*.ITEM_DESC'];
    }
    if (cfg.campos.data_encerramento === undefined) cfg.campos.data_encerramento = 'END_DATE';
    cfg.esfera = 'Federal';
    if (api.validar(cfg)) continue; // configuração estranha: não mexe
    await db.query('UPDATE fontes SET config = $2 WHERE id = $1', [f.id, cfg]);
    const fonte = { slug: f.slug, config: cfg };
    const { rows } = await db.query('SELECT id, raw FROM licitacoes WHERE fontes @> ARRAY[$1]::text[] AND raw IS NOT NULL', [f.slug]);
    for (const r of rows) {
      const n = api.normalizar(r.raw, fonte);
      if (!n) continue;
      await db.query(
        `UPDATE licitacoes SET esfera = $2, informacao_complementar = coalesce($3, informacao_complementar),
           data_encerramento = coalesce(data_encerramento, $4), updated_at = now() WHERE id = $1`,
        [r.id, n.esfera, n.informacao_complementar, n.data_encerramento]);
      editais++;
    }
  }
  // Outras fontes com a esfera escrita fora do padrão do Perfil (ex.: "municipal").
  const { rowCount } = await db.query(
    `UPDATE licitacoes SET esfera = initcap(esfera), updated_at = now()
      WHERE esfera IS NOT NULL AND esfera <> initcap(esfera)
        AND lower(esfera) IN ('federal', 'estadual', 'distrital', 'municipal', 'paraestatal')`);
  return `${fontes.length} fonte(s) Petronect ajustada(s), ${editais} edital(is) regravado(s), ${rowCount} esfera(s) corrigida(s)`;
};

// Petronect ganha conector próprio (tipo 'petronect', src/sources/petronect.js) no lugar da fonte genérica criada
// pela IA: link que funciona (lista pública; a busca por número do portal não acha nada), horários, CNPJ da
// empresa, modalidade da Lei 13.303, itens e nomes dos anexos. Mesmo slug, então a chave dos editais não muda.
MIGRACOES['2026-12-03-petronect-conector-proprio'] = async () => {
  const PN = require('./sources/petronect');
  const { rows: fontes } = await db.query(
    "SELECT id, slug FROM fontes WHERE slug = 'ia-petronect' OR (tipo = 'api' AND config->>'url' ILIKE '%petronect.com.br%')");
  let editais = 0;
  for (const f of fontes) {
    await db.query("UPDATE fontes SET tipo = 'petronect', nome = 'Petronect', site = $2, config = $3 WHERE id = $1",
      [f.id, PN.LISTA, { max_cabecalhos: 60, plataforma: PN.PLATAFORMA }]);
    const { rows } = await db.query('SELECT id, raw FROM licitacoes WHERE fontes @> ARRAY[$1]::text[] AND raw IS NOT NULL', [f.slug]);
    for (const r of rows) {
      const n = PN.normalizar(r.raw, { slug: f.slug });
      if (!n) continue;
      await db.query(
        `UPDATE licitacoes SET link = $2, link_origem = $2, informacao_complementar = $3, orgao_cnpj = coalesce($4, orgao_cnpj),
           data_abertura = coalesce($5, data_abertura), data_encerramento = coalesce($6, data_encerramento),
           plataforma = $7, updated_at = now() WHERE id = $1`,
        [r.id, n.link, n.informacao_complementar, n.orgao_cnpj, n.data_abertura, n.data_encerramento, n.plataforma]);
      editais++;
    }
  }
  // Editais da Petronect já acompanhados: lista os anexos pelo nome (download manual, o portal pede reCAPTCHA).
  const { rows: acomp } = await db.query(
    `SELECT DISTINCT l.id FROM licitacoes l JOIN favoritos f ON f.licitacao_id = l.id
      WHERE l.plataforma = 'Petronect' OR l.fontes && ARRAY['ia-petronect']::text[]`);
  for (const a of acomp) {
    try { await require('./arquivos-licitacao').guardar(a.id, { forcar: true }); } catch (e) { console.error('[petronect]', e.message); }
  }
  return `${fontes.length} fonte(s) Petronect com conector próprio, ${editais} edital(is) atualizado(s), ${acomp.length} acompanhado(s) com a lista de anexos`;
};

// Datas de abertura e encerramento das fontes mapeadas pela IA (dez/2026): BBMNET e Portal de Compras Públicas
// gravavam como "abertura" a hora da disputa e não tinham o fim das propostas, embora a API traga os dois; a
// leitura de "2026-12-23T08:30:00" (sem fuso) virava hora UTC. Ajusta os mapeamentos e regrava as datas dos editais
// já coletados a partir do item guardado (raw). Licitar Digital (Cemig etc.): abertura cai no início do certame.
MIGRACOES['2026-12-04-datas-abertura-encerramento'] = async () => {
  const API = require('./sources/api');
  const LICITAR = require('./sources/licitar');
  const DATAS = [
    { url: 'jornaldolicitante.com.br', abertura: ['inicioRecebimentoPropostas', 'inicioLances'], encerramento: ['terminoRecebimentoPropostas', 'inicioAnalisePropostas', 'inicioLances'] },
    { url: 'portaldecompraspublicas.com.br', abertura: ['dataHoraInicioPropostas', 'dataHoraInicioLances'], encerramento: ['dataHoraFinalPropostas', 'dataHoraInicioLances'] },
  ];
  let ajustadas = 0;
  const { rows: apis } = await db.query("SELECT id, slug, config FROM fontes WHERE tipo = 'api'");
  for (const f of apis) {
    const d = DATAS.find((x) => String(f.config?.url || '').includes(x.url));
    if (!d || f.config?.campos?.data_encerramento) continue;
    f.config.campos = { ...f.config.campos, data_abertura: d.abertura, data_encerramento: d.encerramento };
    await db.query('UPDATE fontes SET config = $2 WHERE id = $1', [f.id, f.config]);
    ajustadas++;
  }
  const { rows: licitar } = await db.query("SELECT id, slug, config FROM fontes WHERE tipo = 'licitar'");
  let editais = 0;
  for (const [mod, fontes] of [[API, apis], [LICITAR, licitar]]) {
    for (const f of fontes) {
      const { rows } = await db.query('SELECT id, raw FROM licitacoes WHERE fontes[1] = $1 AND raw IS NOT NULL', [f.slug]);
      for (const r of rows) {
        let n = null;
        try { n = mod.normalizar(r.raw, f); } catch { /* item antigo em outro formato */ }
        if (!n || (!n.data_abertura && !n.data_encerramento)) continue;
        const { rowCount } = await db.query(
          `UPDATE licitacoes SET data_abertura = coalesce($2, data_abertura), data_encerramento = coalesce($3, data_encerramento), updated_at = now()
            WHERE id = $1 AND (data_abertura IS DISTINCT FROM coalesce($2, data_abertura) OR data_encerramento IS DISTINCT FROM coalesce($3, data_encerramento))`,
          [r.id, n.data_abertura, n.data_encerramento]);
        editais += rowCount;
      }
    }
  }
  return `${ajustadas} mapeamento(s) de fonte ajustado(s), ${editais} edital(is) com datas regravadas`;
};

// Time de Licitação: os agentes começam pausados (Roberto, 2026-12-04). Pausa uma vez os que nunca foram
// ativados de propósito (sem "ativado" no histórico).
MIGRACOES['2026-12-04-agentes-pausados'] = async () => {
  const { rowCount } = await db.query(
    `UPDATE agentes_time a SET ativo = false WHERE ativo
        AND NOT EXISTS (SELECT 1 FROM agentes_time_historico h WHERE h.company_id = a.company_id AND h.codigo = a.codigo AND h.acao = 'ativado')`);
  return `${rowCount} agente(s) pausado(s)`;
};

// Agente Alana analisa TODOS os editais selecionados pelo Perfil e pelo Catálogo (Roberto, 2026-12-05):
// a nota mínima salva antes (4 ou 5) volta ao padrão (3).
MIGRACOES['2026-12-05-alana-todos-selecionados'] = async () => {
  const { rowCount } = await db.query("UPDATE agentes_time SET config = config - 'nota_minima' WHERE codigo = 'alana' AND config ? 'nota_minima'");
  return `${rowCount} empresa(s) com a Alana em todos os selecionados`;
};

// Histórico da situação dos editais acompanhados (2026-12-07): importa o que já dá para saber.
MIGRACOES['2026-12-07-historico-status'] = async () => require('./status-historico').importarAnteriores();

// pncp.gov.br (sem www) passou a ter certificado só para www.pncp.gov.br (17/12/2026): o navegador recusa o link.
// Troca o endereço nos links já gravados (os novos já saem com www).
MIGRACOES['2026-12-20-pncp-www'] = async () => {
  const { rowCount } = await db.query(
    `UPDATE licitacoes SET link = replace(link, 'https://pncp.gov.br/', 'https://www.pncp.gov.br/'),
            link_origem = replace(link_origem, 'https://pncp.gov.br/', 'https://www.pncp.gov.br/')
      WHERE link LIKE 'https://pncp.gov.br/%' OR link_origem LIKE 'https://pncp.gov.br/%'`);
  return `${rowCount} link(s) do PNCP com www`;
};

// Dispensa Eletrônica virou opção própria ('8E') no perfil e nos filtros, separada da Dispensa ('8'). Quem já
// tinha a Dispensa marcada continua vendo as eletrônicas: ganha o '8E' junto (só acrescenta; nada é apagado).
MIGRACOES['2026-12-20-dispensa-eletronica'] = async () => {
  const c = await db.query(`UPDATE companies SET licitante_modalidades = array_append(licitante_modalidades, '8E')
      WHERE '8' = ANY(licitante_modalidades) AND NOT ('8E' = ANY(licitante_modalidades))`);
  const f = await db.query(`UPDATE filtros_salvos SET params = jsonb_set(params, '{modalidade}', (params->'modalidade') || '["8E"]'::jsonb)
      WHERE jsonb_typeof(params->'modalidade') = 'array' AND params->'modalidade' ? '8' AND NOT (params->'modalidade' ? '8E')`);
  return `${c.rowCount} perfil(is) e ${f.rowCount} filtro(s) salvo(s) com a Dispensa Eletrônica junto da Dispensa`;
};

// Avisos de diário casam pelo número do edital via índice (coluna numeros_ano, 20/12/2026): preenche os editais
// que já estavam na base. Os novos já chegam preenchidos pela coleta (sync.upsertBatch).
MIGRACOES['2026-12-20-numeros-ano'] = async () => {
  const { numerosAno } = require('./diarios');
  let total = 0;
  let ultimo = 0;
  for (;;) {
    const { rows } = await db.query(
      'SELECT id, numero FROM licitacoes WHERE id > $1 AND numero IS NOT NULL AND numeros_ano IS NULL ORDER BY id LIMIT 2000', [ultimo]);
    if (!rows.length) break;
    const dados = rows.map((r) => ({ id: String(r.id), n: numerosAno(r.numero) }));
    await db.query(
      `UPDATE licitacoes l SET numeros_ano = ARRAY(SELECT jsonb_array_elements_text(x.n))
         FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, n jsonb) WHERE l.id = x.id`, [JSON.stringify(dados)]);
    total += rows.length;
    ultimo = rows[rows.length - 1].id;
  }
  return `${total} edital(is) com o número N/ANO preenchido`;
};

// O PNCP e o Compras.gov mandam data e hora sem fuso ("2026-12-21T09:00"), no horário de Brasília. O servidor roda em UTC,
// então essas horas eram gravadas 3 h adiantadas e apareciam 3 h mais cedo (09:00 virava 06:00). toDate (sources/http.js)
// agora lê como Brasília; aqui corrigem-se os editais já gravados, só onde o valor gravado é exatamente a leitura antiga.
MIGRACOES['2026-12-21-datas-sem-fuso-sao-brasilia'] = async () => {
  const SEM_FUSO = '^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?)?$';
  const COLUNAS = {
    data_publicacao: ['dataPublicacaoPncp', 'dataInclusaoPncp', 'dataInclusao'],
    data_abertura: ['dataAberturaPropostaPncp', 'dataAberturaProposta'],
    data_encerramento: ['dataEncerramentoPropostaPncp', 'dataEncerramentoProposta'],
  };
  const { rows: [{ max }] } = await db.query('SELECT coalesce(max(id), 0) AS max FROM licitacoes');
  const total = {};
  for (const [col, chaves] of Object.entries(COLUNAS)) {
    const v = `coalesce(${chaves.map((k) => `nullif(raw->>'${k}', '')`).join(', ')})`;
    total[col] = 0;
    for (let de = 0; de <= Number(max); de += 5000) {
      try {
        const r = await db.query(
          `UPDATE licitacoes SET ${col} = (${v})::timestamp AT TIME ZONE 'America/Sao_Paulo'
            WHERE id > $1 AND id <= $1 + 5000 AND raw IS NOT NULL AND ${v} ~ $2
              AND ${col} = (${v})::timestamp AT TIME ZONE 'UTC'`, [de, SEM_FUSO]);
        total[col] += r.rowCount;
      } catch (e) { console.error(`[migracao datas] ${col} ids ${de + 1}-${de + 5000}: ${e.message}`); } // data inválida no raw: pula o lote
    }
  }
  return Object.entries(total).map(([c, n]) => `${c}: ${n}`).join(', ');
};

// Arquivo de edital enviado por alguém passa a ser só da empresa de quem enviou (antes, todas as empresas que
// acompanhavam o edital viam). Se o usuário não existe mais, vale a única empresa que acompanha o edital.
MIGRACOES['2026-12-22-arquivos-por-empresa'] = async () => {
  const a = await db.query(`UPDATE licitacao_arquivos a SET company_id = u.company_id FROM users u
    WHERE u.id = a.enviado_por AND a.company_id IS NULL`);
  const b = await db.query(`UPDATE licitacao_arquivos a SET company_id = f.company_id
     FROM (SELECT licitacao_id, min(company_id) AS company_id FROM favoritos GROUP BY licitacao_id HAVING count(DISTINCT company_id) = 1) f
    WHERE f.licitacao_id = a.licitacao_id AND a.enviado_por IS NOT NULL AND a.company_id IS NULL`);
  return `${a.rowCount + b.rowCount} arquivo(s) enviado(s) vinculados à empresa`;
};

async function rodar() {
  await db.query('CREATE TABLE IF NOT EXISTS migracoes_dados (nome TEXT PRIMARY KEY, executada_em TIMESTAMPTZ NOT NULL DEFAULT now(), resultado TEXT)');
  let backupFeito = false;
  for (const [nome, fn] of Object.entries(MIGRACOES)) {
    const { rows } = await db.query('SELECT 1 FROM migracoes_dados WHERE nome = $1', [nome]);
    if (rows.length) continue;
    if (!backupFeito) {
      backupFeito = true;
      // Banco novo (sem empresas) não precisa de backup.
      const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM companies');
      if (n > 0) {
        console.log('[backup] copiando o banco antes das migrações de dados…');
        const b = await require('./backup').fazerAsync({ motivo: 'antes-migracao' });
        console.log(b.ok ? `[backup] banco salvo em ${b.arquivo}` : `[aviso] backup antes da migração falhou: ${b.erro}`);
      }
    }
    const resultado = await fn();
    await db.query('INSERT INTO migracoes_dados (nome, resultado) VALUES ($1, $2)', [nome, resultado]);
    console.log(`[migração] ${nome}: ${resultado}`);
  }
}

module.exports = { rodar };
