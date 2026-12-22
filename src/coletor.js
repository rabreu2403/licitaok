'use strict';
/**
 * Processo separado que faz a COLETA das fontes (baixar, ler PDFs e diários, gravar no banco).
 *
 * Por quê (dez/2026): com a coleta no mesmo processo do site, o Node ficava ocupado por 0,5 a 3,5 s seguidos
 * várias vezes por minuto durante as coletas dos diários (medido em /diag/processo), e cada página (que faz
 * 10–20 consultas em sequência) esperava atrás disso: edital levando 2 a 15 s, lista de acompanhamento 9 s.
 * Aqui o trabalho pesado roda num processo próprio (outro núcleo do processador, outra memória); o site
 * só manda "colete a fonte X" e recebe o resultado. O que vem depois da coleta (aderência, alertas por
 * WhatsApp) continua no processo do site, porque o WhatsApp está conectado lá.
 *
 * Mensagens: pai -> { id, fonteId }   filho -> { id, log } | { id, resultado } | { id, erro }
 */
// Prioridade baixa (nice 19): na produção o Replit dá pouco processador (medido em dez/2026: com a coleta
// num processo separado, o site continuava 0,5–3,7 s atrasado durante os diários, porque os dois disputavam
// o mesmo núcleo). Assim o sistema operacional atende o site primeiro e a coleta usa o que sobrar.
// As threads abertas depois (leitura de PDF) herdam essa prioridade.
try { require('os').setPriority(0, 19); } catch { /* sem permissão: segue com a prioridade normal */ }
const db = require('./db');
// Saída pelo Brasil: a mesma que o site abriu (VPN WireGuard em 127.0.0.1 ou proxy do secret).
require('./sources/proxy-br').iniciarNoColetor();
const sync = require('./sync');
require('./componentes').iniciar({ coleta: true });
require('./vitais').iniciar({ coleta: true }); // memória, CPU e exceções deste processo
require('./desempenho').iniciar();

// Testes: um módulo pode trocar conectores neste processo (COLETOR_TESTE_MODULO=caminho).
if (process.env.COLETOR_TESTE_MODULO) require(process.env.COLETOR_TESTE_MODULO);

process.on('message', async (m) => {
  if (!m || !m.id || !m.fonteId) return;
  const log = (texto) => process.send({ id: m.id, log: String(texto) });
  try {
    const { rows: todas } = await db.query('SELECT * FROM fontes ORDER BY id');
    const fonte = todas.find((f) => f.id === m.fonteId);
    if (!fonte) throw new Error('fonte não encontrada');
    const resultado = await sync.coletarFonte(fonte, { tag: sync.plataformaTagger(todas), log });
    process.send({ id: m.id, resultado });
  } catch (e) {
    process.send({ id: m.id, erro: String((e && e.message) || e) });
  }
});

// O pai caiu ou fechou o canal: este processo não tem mais para quem trabalhar.
process.on('disconnect', () => process.exit(0));
