'use strict';
/**
 * Molde para diários oficiais que só publicam a edição em PDF (a maioria dos estados).
 * O adaptador informa só como achar os PDFs de um dia; aqui se baixa, extrai o texto e separa os avisos.
 *
 *   criarDiarioPdf({ uf, nome, site, esfera?, municipio?, edicoes: async (dia, { cfg, log }) => [{ url, rotulo?, link?, baixar? }] })
 *
 * Dia sem edição: edicoes() devolve []. Falha de um PDF fica no log como "falhou" (o aviso de fonte com
 * problema percebe); se nenhum PDF do período puder ser lido, a coleta dá erro.
 */
const http = require('./http');
const { avisosDoPdf } = require('./pdf-texto');
const { digital } = require('./edicoes-lidas');

const pad = (n) => String(n).padStart(2, '0');
const dataBr = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
const dataIso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function criarDiarioPdf({ uf, nome, site, esfera = 'Estadual', municipio = null, edicoes, maxBytes = 150 * 1024 * 1024, orgaoPadrao = null }) {
  // memoria (./edicoes-lidas.js): edições já lidas em coletas anteriores; sem ela (testar, testes), lê tudo.
  async function* publicacoes({ de, ate, cfg = {}, log = () => {}, memoria = null }) {
    const hoje = dataIso(new Date());
    let lidos = 0;
    let repetidas = 0;
    let falhas = 0;
    let primeiraFalha = '';
    for (let dia = new Date(de); dia <= ate; dia = http.addDays(dia, 1)) {
      let lista;
      try {
        lista = await edicoes(new Date(dia), { cfg, log });
      } catch (e) {
        falhas++;
        if (!primeiraFalha) primeiraFalha = e.message;
        log(`  ${dataBr(dia)}: falhou ao localizar a edição (${e.message})`);
        continue;
      }
      if (!lista || !lista.length) { log(`  ${dataBr(dia)}: sem edição`); continue; }
      for (const ed of lista) {
        const rotulo = ed.rotulo || 'edição';
        let lido;
        let impressao = null;
        try {
          if (memoria && await memoria.recente(dataIso(dia), ed, hoje)) { lidos++; repetidas++; continue; }
          // ed.baixar(): o adaptador baixa sozinho (ex.: PDF assinado dentro de JSON, como no MG)
          const buf = ed.baixar ? await ed.baixar() : (await http.getBuffer(ed.url, { timeoutMs: 5 * 60 * 1000, maxBytes })).buf;
          if (memoria && await memoria.igual(dataIso(dia), ed, buf)) { lidos++; repetidas++; continue; }
          if (memoria) impressao = digital(buf); // antes da leitura, que pode ficar com a memória do arquivo
          // Leitura do PDF e separação dos avisos numa thread separada (não trava o site).
          lido = await avisosDoPdf(buf, { base: `${uf}|${municipio || ''}|${dataIso(dia)}` });
        } catch (e) {
          if (e.semEdicao) { log(`  ${dataBr(dia)} (${rotulo}): sem edição`); continue; }
          falhas++;
          if (!primeiraFalha) primeiraFalha = e.message;
          log(`  ${dataBr(dia)} (${rotulo}): falhou (${e.message})`);
          continue;
        }
        lidos++;
        if (!lido.temTexto) { log(`  ${dataBr(dia)} (${rotulo}): PDF sem texto (escaneado?)`); if (memoria) await memoria.registrar(dataIso(dia), ed, impressao, 0); continue; }
        const avisos = lido.avisos.map((a) => ({
          id: a.id,
          title: a.titulo,
          excerpt: a.texto,
          date: `${dataIso(dia)}T12:00:00-03:00`,
          orgao: a.orgao,
          link: ed.link || ed.url,
        }));
        log(`  ${dataBr(dia)} (${rotulo}): ${avisos.length} avisos`);
        if (memoria) memoria.aceitos = 0;
        if (avisos.length) yield avisos; // volta daqui só depois de os avisos terem sido gravados
        if (memoria) await memoria.registrar(dataIso(dia), ed, impressao, memoria.aceitos);
      }
    }
    if (repetidas) log(`  ${repetidas} edição(ões) já lida(s) antes, sem mudança`);
    // o motivo da primeira falha vai junto, para a tela Fontes mostrar o porquê (ex.: falha de conexão / certificado)
    if (falhas && !lidos) throw new Error(`nenhuma edição pôde ser lida (${falhas} falha(s))${primeiraFalha ? `: ${String(primeiraFalha).slice(0, 300)}` : ''}`);
  }
  return {
    uf,
    nome,
    site,
    esfera,
    municipio,
    publicacoes,
    link: (it) => it.link || null,
    orgaos: (it) => ({ orgao: it.orgao || orgaoPadrao, unidade: null }),
  };
}

// Diário cujo PDF do dia fica num endereço previsível; 404 = sem edição.
// url(dia, cfg) pode devolver um endereço ou uma lista ({ url, rotulo } ou texto), ex.: edição normal + extra.
function criarPdfFixo({ url, rotulo = 'edição', ...resto }) {
  return criarDiarioPdf({
    ...resto,
    async edicoes(dia, { cfg }) {
      const lista = [].concat(url(dia, cfg)).map((x) => (typeof x === 'string' ? { url: x, rotulo } : x));
      return lista.map((ed) => ({
        ...ed,
        async baixar() {
          try {
            const { buf } = await http.getBuffer(ed.url, { timeoutMs: 5 * 60 * 1000, maxBytes: 150 * 1024 * 1024 });
            // alguns sites respondem 200 com uma página HTML quando o dia não tem edição (ex.: MA)
            if (buf.subarray(0, 1024).indexOf('%PDF') < 0) { const s = new Error('sem edição'); s.semEdicao = true; throw s; }
            return buf;
          } catch (e) {
            if (e.semEdicao) throw e;
            if (/^HTTP 404\b/.test(e.message)) { const s = new Error('sem edição'); s.semEdicao = true; throw s; }
            throw e;
          }
        },
      }));
    },
  });
}

module.exports = { criarDiarioPdf, criarPdfFixo, dataBr, dataIso };
