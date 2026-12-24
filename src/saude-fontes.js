'use strict';
// Saúde das fontes de licitações: descobre quais fontes estão com problema olhando o histórico
// de sincronizações (tabela sync_runs) e acende o aviso vermelho no menu "Plataforma".
//
// Uma fonte ativa está com problema quando:
//  - a última coleta terminou em erro (ex.: login do INLABS recusado, site fora do ar);
//  - a última coleta terminou sem nenhuma licitação e registrou falhas no caminho;
//  - passou tempo demais sem trazer nenhuma licitação (padrão: 24 h para as APIs,
//    72 h para diários e páginas web; ajustável com "alerta_horas" na configuração da fonte);
//  - a coleta está parada (nenhuma tentativa há muito tempo) ou travada em andamento.
// Fontes do tipo 'plataforma' não coletam sozinhas e ficam de fora.
const config = require('./config');
const { horasDeEspera, falhasSeguidas } = require('./espera-falhas');
// db é carregado sob demanda (o módulo também é usado nos testes, sem banco).
const db = { query: (...a) => require('./db').query(...a) };

const HORA = 3600 * 1000;
const HORAS_SEM_ITENS = { pncp: 24, comprasgov: 24, dou: 72, doe: 72, web: 72, api: 72, licitar: 72, caixa: 240 };
const HORAS_TRAVADA = 3;

const fmt = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
const quando = (d) => fmt.format(new Date(d));
function ha(ms) {
  const h = Math.round(ms / HORA);
  if (h < 1) return 'menos de 1 hora';
  if (h < 48) return `${h} hora${h > 1 ? 's' : ''}`;
  return `${Math.round(h / 24)} dias`;
}

/** Sugere o que fazer a partir da mensagem de erro. */
function dica(msg, fonte) {
  const m = String(msg || '').toLowerCase();
  if (/inlabs/.test(m) && /credencia|não definid|login/.test(m)) return 'Confira INLABS_EMAIL e INLABS_SENHA nos Secrets do Replit e reinicie o app.';
  if (/login|senha|credencia|401|unauthori/.test(m)) return 'O site recusou o login. Confira o usuário e a senha cadastrados para esta fonte.';
  if (/403|forbidden|rejected|bloque/.test(m)) return `O site está recusando o acesso do robô (bloqueio). Tente "Testar" mais tarde; se continuar, o site pode ter mudado as regras de acesso${require('./sources/proxy-br').disponivel() ? '' : ' ou estar recusando quem está fora do Brasil (ligue a "Saída pelo Brasil" no topo desta página)'}.`;
  if (/404|not found/.test(m)) return 'O endereço não existe mais. O site pode ter mudado; revise a configuração da fonte.';
  if (/\b429\b|limite de acessos/.test(m)) return 'O site está limitando os acessos do robô (HTTP 429). Costuma passar sozinho; se repetir muito, aumente o intervalo da sincronização.';
  if (/tempo esgotado|timeout|abort|econnreset|enotfound|eai_again|socket|fetch failed|http 5\d\d|50[0-4]/.test(m)) return 'O site parece fora do ar ou lento. Costuma voltar sozinho; o robô tenta de novo a cada sincronização.';
  if (/json|unexpected token|inválid|formato/.test(m)) return 'O site mudou o formato das respostas. O conector precisa de ajuste.';
  if (fonte && fonte.tipo === 'api') return 'Fonte de API (geralmente criada pela IA): use "Testar"; se continuar falhando, desative-a e peça o mapeamento de novo em Plataforma > Fontes.';
  if (fonte && fonte.tipo === 'web') return 'Revise a URL e as palavras da configuração e use "Testar" para ver o que vem.';
  return 'Use "Testar" para ver o que a fonte responde agora.';
}

/**
 * Avalia uma fonte. `runs` são as últimas sincronizações dela, da mais nova para a mais antiga
 * ({status, started_at, finished_at, recebidos, mensagem}). Em `fonte`, além dos campos da tabela:
 * ult_com_itens (início da última coleta que trouxe licitações) e primeira_coleta. Devolve null se estiver tudo bem, ou
 * { nivel: 'erro'|'aviso', titulo, detalhe, dica, desde }.
 */
function avaliar(fonte, runs, { agora = Date.now(), intervaloMin = config.sync.intervalMinutes } = {}) {
  if (!fonte || !fonte.ativo || fonte.tipo === 'plataforma') return null;
  const cfg = fonte.config || {};
  const limiteItens = (Number(cfg.alerta_horas) > 0 ? Number(cfg.alerta_horas) : HORAS_SEM_ITENS[fonte.tipo] || 72) * HORA;
  const ts = (d) => (d ? new Date(d).getTime() : null);
  runs = runs || [];
  const criada = ts(fonte.created_at) || agora;
  const ultComItens = fonte.ult_com_itens;

  // Travada: uma coleta "em andamento" há horas.
  const ultima = runs[0];
  if (ultima && ultima.status === 'running' && agora - ts(ultima.started_at) > HORAS_TRAVADA * HORA) {
    return { nivel: 'erro', titulo: 'Coleta travada', detalhe: `A coleta começou em ${quando(ultima.started_at)} e não terminou.`, dica: 'Reinicie o app no Replit; a próxima sincronização começa sozinha.', desde: ultima.started_at };
  }

  // Parada: nenhuma tentativa de coleta há muito tempo (só se a sincronização automática estiver ligada).
  if (intervaloMin > 0) {
    // Diário que falha sempre é tentado menos vezes (src/espera-falhas.js): a espera não conta como coleta parada.
    const limiteParada = Math.max(3 * intervaloMin * 60000, 3 * HORA) + horasDeEspera(fonte, falhasSeguidas(runs)) * HORA;
    const ultTentativa = ultima ? ts(ultima.started_at) : null;
    if (ultTentativa ? agora - ultTentativa > limiteParada : agora - criada > limiteParada) {
      return {
        nivel: 'aviso', titulo: 'Coleta parada',
        detalhe: ultTentativa ? `Nenhuma tentativa de coleta há ${ha(agora - ultTentativa)} (última em ${quando(ultTentativa)}).` : 'Esta fonte ainda não foi coletada nenhuma vez.',
        dica: 'Verifique se o app está rodando no Replit e use "Sincronizar agora" na aba Sincronização.', desde: ultTentativa,
      };
    }
  }

  // Última coleta concluída (ignora as interrompidas por reinício do servidor).
  const concluidas = runs.filter((r) => r.status === 'ok' || r.status === 'erro');
  const fim = concluidas[0];
  if (fim && fim.status === 'erro') {
    const n = falhasSeguidas(runs);
    const espera = horasDeEspera(fonte, n);
    const primeira = concluidas[n - 1];
    return {
      nivel: 'erro', titulo: n > 1 ? `Falhou nas últimas ${n} coletas` : 'A última coleta falhou',
      detalhe: `${String(fim.mensagem || 'erro sem mensagem')}${espera ? ` · Como falha sempre, agora é tentada a cada ${espera} horas.` : ''}`, dica: dica(fim.mensagem, fonte), desde: primeira.started_at, falhas: n,
    };
  }
  if (fim && fim.status === 'ok' && !Number(fim.recebidos) && fim.mensagem) {
    return { nivel: 'erro', titulo: 'Coleta sem resultado, com falhas', detalhe: String(fim.mensagem), dica: dica(fim.mensagem, fonte), desde: fim.started_at };
  }

  // Tempo demais sem nenhuma licitação.
  const ultItens = ts(ultComItens);
  if (ultItens) {
    if (agora - ultItens > limiteItens) {
      return {
        nivel: 'aviso', titulo: 'Sem licitações novas',
        detalhe: `Nenhuma licitação recebida há ${ha(agora - ultItens)} (última vez em ${quando(ultItens)}), embora a coleta rode sem erro.`,
        dica: dica(fim && fim.mensagem, fonte), desde: ultItens,
      };
    }
  } else if (concluidas.length) {
    const inicio = ts(fonte.primeira_coleta) || ts(concluidas[concluidas.length - 1].started_at);
    if (agora - inicio > limiteItens) {
      return {
        nivel: 'aviso', titulo: 'Nunca trouxe licitações',
        detalhe: `A coleta roda há ${ha(agora - inicio)} sem nenhuma licitação.`,
        dica: dica(fim && fim.mensagem, fonte), desde: new Date(inicio),
      };
    }
  }
  return null;
}

const SQL = `
  SELECT f.id, f.slug, f.nome, f.tipo, f.config, f.ativo, f.created_at,
         COALESCE((SELECT json_agg(r) FROM (SELECT status, started_at, finished_at, recebidos, mensagem
                     FROM sync_runs s WHERE s.fonte = f.slug ORDER BY s.id DESC LIMIT 15) r), '[]') AS runs,
         (SELECT max(started_at) FROM sync_runs s WHERE s.fonte = f.slug AND s.status = 'ok' AND s.recebidos > 0) AS ult_com_itens,
         (SELECT min(started_at) FROM sync_runs s WHERE s.fonte = f.slug) AS primeira_coleta,
         (SELECT max(started_at) FROM sync_runs s WHERE s.fonte = f.slug AND s.status = 'ok') AS ult_ok
    FROM fontes f
   WHERE f.ativo AND f.tipo <> 'plataforma'
   ORDER BY f.id`;

let cache = null; // { em, lista }
const VALIDADE = 60 * 1000;

/** Lista as fontes com problema: [{ id, slug, nome, tipo, nivel, titulo, detalhe, dica, desde }]. */
async function problemas({ fresco = false } = {}) {
  if (!fresco && cache && Date.now() - cache.em < VALIDADE) return cache.lista;
  const { rows } = await db.query(SQL);
  // Sondagem a cada 5 min (src/sondagem.js) e comunicados oficiais (src/comunicados.js): se falharem, o aviso
  // continua só com as coletas.
  const sondas = await require('./sondagem').resumo().catch((e) => { console.warn('[saude-fontes] sondagem:', e.message); return {}; });
  const comunicados = require('./comunicados');
  const avisosOficiais = await comunicados.recentes().catch((e) => { console.warn('[saude-fontes] comunicados:', e.message); return []; });
  // Revisão do modelo de acesso pela IA (src/revisao-acesso-ia.js): depois de 4 falhas seguidas, o aviso diz que a IA vai revisar.
  const revisaoIa = require('./revisao-acesso-ia');
  const revisoes = await revisaoIa.porFonte().catch((e) => { console.warn('[saude-fontes] revisões IA:', e.message); return {}; });
  const lista = [];
  for (const f of rows) {
    const p = combinar(avaliar(f, f.runs), require('./sondagem').avaliar(sondas[f.slug]));
    if (!p) continue;
    const ia = revisaoIa.linhaAviso(p.falhas || 0, revisoes[f.id], { ultimoOk: f.ult_ok });
    lista.push({ id: f.id, slug: f.slug, nome: f.nome, tipo: f.tipo, ...p, revisaoIa: ia, comunicados: comunicados.paraFonte(avisosOficiais, f.tipo) });
  }
  lista.sort((a, b) => (a.nivel === b.nivel ? 0 : a.nivel === 'erro' ? -1 : 1));
  cache = { em: Date.now(), lista };
  return lista;
}

/**
 * Junta o aviso das coletas com o da sondagem. A sondagem vê o problema em minutos; a coleta diz o efeito
 * (o que deixou de chegar). Quando os dois existem, fica o mais grave como título e o outro como "agora".
 */
function combinar(coleta, sonda) {
  if (!sonda) return coleta;
  if (!coleta) return { ...sonda, dica: sonda.dica || dica(sonda.detalhe) };
  const sondaPior = sonda.nivel === 'erro' && coleta.nivel !== 'erro';
  const base = sondaPior ? { ...sonda, dica: dica(sonda.detalhe) } : coleta;
  const outro = sondaPior ? coleta : sonda;
  return { ...base, nivel: sondaPior || coleta.nivel === 'erro' ? 'erro' : base.nivel, agora: { titulo: outro.titulo, detalhe: outro.detalhe } };
}

const limpar = () => { cache = null; };

/** Middleware: conta as fontes com problema para o aviso no menu (só administradores da plataforma). */
async function contador(req, res, next) {
  res.locals.fontesProblema = 0;
  if (!req.user || !req.user.is_platform_admin || !require('./middleware').ehPagina(req)) return next();
  try {
    const lista = await problemas();
    res.locals.fontesProblema = lista.length;
    res.locals.fontesProblemaErro = lista.some((p) => p.nivel === 'erro');
  } catch (e) { console.warn('[saude-fontes] contador:', e.message); }
  next();
}

// Linhas de log da coleta que indicam falha parcial (a coleta segue, mas algo não veio).
const FALHA_LOG = /falhou|n[ãa]o definid|bloquead|recusad|\berro\b/i;

module.exports = { avaliar, combinar, problemas, contador, limpar, dica, FALHA_LOG, HORAS_SEM_ITENS };
