'use strict';
/**
 * Modelo de IA de cada atividade do LicitaOK, escolhido pelo melhor custo-benefício (pedido do Roberto,
 * 2026-12-04). Preços por milhão de tokens (entrada / saída), dez/2026:
 *   Haiku 5.5  US$ 0,10 / 0,50  · tarefas curtas e repetitivas
 *   Sonnet 5.5 US$ 2 / 10       · leitura de editais, conversa e tarefas com ferramentas
 *   Opus 5.5   US$ 4 / 20       · julgamento de risco e peças jurídicas, onde errar custa caro
 * Cada um pode ser trocado por uma variável nos Secrets (ex.: JURIDICO_MODELO=claude-sonnet-5-5).
 */
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

const PADRAO = {
  assistente: SONNET,   // chat do Perfil, Catálogo Inteligente, mapeamento e revisão de fontes
  parecer: SONNET,      // Agente Alana: muitos editais por dia, leitura longa de PDFs
  precificador: SONNET, // planilha e proposta seguindo a estratégia já aprovada
  machado: OPUS,        // riscos, estratégia de preço e fragilidades: poucas por dia, alto impacto
  juridico: OPUS,       // minutas com base legal: precisão importa mais que custo
  atestados: SONNET,    // confere os atestados do CNPJ com as exigências técnicas do edital (lê PDFs; só quando alguém pede)
  apelido: HAIKU,       // apelidos e siglas de órgãos
  marcacao: HAIKU,      // comentário do "Não tem relevância" vira sugestão de ajuste do Perfil
  chat_time: SONNET,    // chat com cada agente no cartão: respostas curtas sobre o trabalho do agente (esforço baixo)
  sala_time: SONNET,    // Sala do Time: perguntas sobre editais com consultas ao banco e pedidos de ação (esforço baixo)
};
const VARIAVEL = { assistente: 'ASSISTENTE_MODELO', parecer: 'PARECER_MODELO', precificador: 'PRECIFICADOR_MODELO', machado: 'MACHADO_MODELO', juridico: 'JURIDICO_MODELO', atestados: 'ATESTADOS_MODELO', apelido: 'APELIDO_MODELO', marcacao: 'MARCACAO_MODELO', chat_time: 'TIME_CHAT_MODELO', sala_time: 'SALA_TIME_MODELO' };

const modelo = (tarefa) => process.env[VARIAVEL[tarefa]] || PADRAO[tarefa];

module.exports = { modelo, PADRAO, HAIKU, SONNET, OPUS };
