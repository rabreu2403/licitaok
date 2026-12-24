'use strict';
/**
 * Parecer de IA do edital em PDF (botão "Baixar em PDF" do parecer).
 *
 * Traz o mesmo conteúdo de views/partials/parecer-ia.ejs: ao mudar uma seção lá, mude aqui também.
 * As fontes são as Liberation Sans que já vêm no pdfjs-dist: as fontes padrão do PDF não têm sinais como "≥" e "≤".
 */
const path = require('path');
const PDFDocument = require('pdfkit');
const db = require('./db');
const F = require('./format');
const parecerIA = require('./parecer');

const FONTES = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
const COR = { txt: '#10201c', muted: '#66706a', borda: '#e2dccd', creme: '#f5f1e8', marca: '#0e3b32', lima: '#c8f169', ok: '#1e7a4c', warn: '#9a5a00', danger: '#b3261e' };
const COR_VEREDITO = { vale: COR.ok, talvez: COR.warn, nao: COR.danger };
const COR_GRAVIDADE = { alta: COR.danger, media: COR.warn, baixa: COR.muted };
const REVISAO = { aprovado: 'aprovado', descartado: 'descartado', aguardando: 'aguardando revisão' };
const MARGEM = 50;

/** Monta o PDF. `l` = licitação, `p` = linha de pareceres_ia já pronta. Retorna uma Promise<Buffer>. */
function montar(l, p) {
  return new Promise((ok, falha) => {
    const doc = new PDFDocument({
      size: 'A4', bufferPages: true, lang: 'pt-BR', font: path.join(FONTES, 'LiberationSans-Regular.ttf'),
      margins: { top: MARGEM, left: MARGEM, right: MARGEM, bottom: 60 },
      info: { Title: 'Parecer de IA do edital', Author: 'LicitaOK', Subject: F.resumo(l.objeto, 200) },
    });
    const partes = [];
    doc.on('data', (b) => partes.push(b));
    doc.on('end', () => ok(Buffer.concat(partes)));
    doc.on('error', falha);
    doc.registerFont('normal', path.join(FONTES, 'LiberationSans-Regular.ttf'));
    doc.registerFont('negrito', path.join(FONTES, 'LiberationSans-Bold.ttf'));

    const c = p.conteudo;
    const larg = doc.page.width - 2 * MARGEM;
    const fundo = () => doc.page.height - doc.page.margins.bottom;
    const alturaUtil = fundo() - MARGEM;
    // Tira o que a fonte não desenha (emojis, controles): sairia como um quadradinho.
    const limpo = (s) => [...String(s ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ')]
      .filter((ch) => ch === '\n' || doc._font.font.hasGlyphForCodePoint(ch.codePointAt(0))).join('').trim();
    const fonte = (nome, tam, cor = COR.txt) => doc.font(nome).fontSize(tam).fillColor(cor);
    const cabe = (altura) => { if (doc.y + Math.min(altura, alturaUtil) > fundo()) doc.addPage(); };
    const texto = (s, { nome = 'normal', tam = 10, cor, recuo = 0, depois = 5 } = {}) => {
      fonte(nome, tam, cor);
      doc.text(limpo(s), MARGEM + recuo, doc.y, { width: larg - recuo, lineGap: 2 });
      doc.y += depois;
    };
    const secao = (titulo) => {
      cabe(60); // o título não fica sozinho no fim da página
      doc.y += 9;
      texto(titulo, { nome: 'negrito', tam: 12.5, cor: COR.marca, depois: 2 });
      doc.moveTo(MARGEM, doc.y).lineTo(MARGEM + larg, doc.y).lineWidth(0.7).strokeColor(COR.borda).stroke();
      doc.y += 7;
    };
    const item = (s, { onde, prefixo, corPrefixo } = {}) => {
      cabe(16);
      doc.circle(MARGEM + 4, doc.y + 6, 1.6).fill(COR.marca);
      const op = { width: larg - 14, lineGap: 2 };
      doc.x = MARGEM + 14;
      if (prefixo) fonte('negrito', 10, corPrefixo).text(`${prefixo}: `, { ...op, continued: true });
      fonte('normal', 10).text(limpo(s), { ...op, continued: !!onde });
      if (onde) fonte('normal', 9, COR.muted).text(` (${limpo(onde)})`, op);
      doc.y += 3;
    };
    // Rótulo à esquerda e valor à direita.
    const LARG_ROTULO = 150;
    const linhas = (pares) => {
      for (const [rotulo, valor] of pares) {
        const [r, v] = [limpo(rotulo), limpo(valor)];
        const opV = { width: larg - LARG_ROTULO - 10, lineGap: 2 };
        const opR = { width: LARG_ROTULO, lineGap: 2 };
        fonte('negrito', 9.5, COR.muted);
        const hR = doc.heightOfString(r, opR);
        fonte('normal', 10);
        const h = Math.max(hR, doc.heightOfString(v, opV));
        if (h > alturaUtil) { texto(r, { nome: 'negrito', tam: 9.5, cor: COR.muted, depois: 1 }); texto(v); continue; }
        cabe(h);
        const y = doc.y;
        fonte('negrito', 9.5, COR.muted).text(r, MARGEM, y, opR);
        fonte('normal', 10).text(v, MARGEM + LARG_ROTULO + 10, y, opV);
        doc.y = y + h + 4;
      }
    };

    // Faixa do topo
    doc.rect(0, 0, doc.page.width, 46).fill(COR.marca);
    fonte('negrito', 15, '#ffffff').text('Licita', MARGEM, 15, { continued: true }).fillColor(COR.lima).text('OK');
    fonte('normal', 9.5, '#ffffff').text('Parecer de IA do edital', MARGEM, 19, { width: larg, align: 'right' });
    doc.y = 64;

    texto(l.objeto || 'Licitação', { nome: 'negrito', tam: 13, cor: COR.marca, depois: 8 });
    linhas([
      ['Órgão', l.orgao_nome],
      ['Número', l.numero],
      ['Modalidade', l.modalidade],
      ['Local', [l.municipio, l.uf].filter(Boolean).join(' / ')],
      ['Abertura', l.data_abertura && F.dataHora(l.data_abertura)],
      ['Propostas até', l.data_encerramento && F.dataHora(l.data_encerramento)],
      ['Valor estimado', l.valor_estimado && F.moeda(l.valor_estimado)],
      ['Revisão da equipe', p.origem === 'alana' && REVISAO[p.revisao]],
    ].filter(([, v]) => v));

    // Veredito em destaque
    const rot = parecerIA.VEREDITOS[c.veredito] || 'Sem veredito';
    const opVer = { width: larg - 28, lineGap: 2 };
    fonte('normal', 10.5);
    const hCaixa = doc.heightOfString(limpo(c.motivo_veredito), opVer) + 42;
    if (hCaixa <= alturaUtil) {
      doc.y += 6; cabe(hCaixa);
      const y = doc.y;
      doc.rect(MARGEM, y, larg, hCaixa).fill(COR.creme);
      doc.rect(MARGEM, y, 4, hCaixa).fill(COR_VEREDITO[c.veredito] || COR.muted);
      fonte('negrito', 13, COR_VEREDITO[c.veredito] || COR.muted).text(rot, MARGEM + 16, y + 10, opVer);
      fonte('normal', 10.5).text(limpo(c.motivo_veredito), MARGEM + 16, y + 29, opVer);
      doc.y = y + hCaixa + 4;
    } else { texto(rot, { nome: 'negrito', tam: 13, cor: COR_VEREDITO[c.veredito] }); texto(c.motivo_veredito); }

    const tr = c.termo_referencia;
    secao('Resumo');
    texto(c.resumo);
    if (tr) {
      const faltou = tr.situacao === 'nao_encontrado';
      texto(faltou ? 'Termo de Referência não encontrado: a análise técnica ficou incompleta.' : 'Termo de Referência analisado', { nome: 'negrito', cor: faltou ? COR.danger : COR.ok, depois: 1 });
      if (tr.observacao) texto(tr.observacao, { tam: 9, cor: COR.muted });
    }

    const lista = (v) => (Array.isArray(v) ? v : []);
    if (lista(c.itens_tecnicos).length) {
      secao('Especificações técnicas (Termo de Referência)');
      for (const x of c.itens_tecnicos) {
        cabe(45);
        texto(x.item, { nome: 'negrito', depois: 1 });
        if (x.quantidade) texto(`Quantidade: ${x.quantidade}`, { tam: 9.5, cor: COR.muted, depois: 1 });
        texto(x.especificacao, { depois: x.onde ? 1 : 8 });
        if (x.onde) texto(x.onde, { tam: 9, cor: COR.muted, depois: 8 });
      }
    }
    if (lista(c.condicoes).length) { secao('Condições principais'); linhas(c.condicoes.map((x) => [x.item, x.valor])); }
    if (lista(c.prazos).length) { secao('Prazos'); linhas(c.prazos.map((x) => [x.evento, x.quando])); }
    if (lista(c.exigencias).length) {
      secao('O que o edital exige');
      for (const [tipo, nome] of Object.entries(parecerIA.TIPOS_EXIGENCIA)) {
        const itens = c.exigencias.filter((x) => x.tipo === tipo);
        if (!itens.length) continue;
        cabe(40);
        texto(nome, { nome: 'negrito', tam: 10.5, depois: 3 });
        for (const x of itens) item(x.descricao, { onde: x.onde });
        doc.y += 4;
      }
    }
    if (lista(c.riscos).length) {
      secao('Riscos');
      for (const x of c.riscos) item(x.descricao, { prefixo: `Risco ${x.gravidade === 'media' ? 'médio' : x.gravidade === 'alta' ? 'alto' : 'baixo'}`, corPrefixo: COR_GRAVIDADE[x.gravidade] || COR.muted });
    }
    if (lista(c.pontos_atencao).length) { secao('Pontos de atenção'); for (const x of c.pontos_atencao) item(x); }
    if (lista(c.perguntas).length) { secao('Esclarecimentos sugeridos'); for (const x of c.perguntas) item(x); }

    secao('Documentos analisados');
    if (lista(p.arquivos).length) for (const a of p.arquivos) item(a);
    else texto('Nenhum arquivo do edital pôde ser lido; o parecer usou só os dados publicados da licitação.', { cor: COR.muted });
    if (lista(p.ignorados).length) texto(`Não lidos: ${p.ignorados.join('; ')}.`, { tam: 9, cor: COR.muted });
    if (c.base) texto(`Base: ${c.base}`, { tam: 9, cor: COR.muted });

    // Rodapé de todas as páginas (sem a margem de baixo, senão o pdfkit abriria outra página)
    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      const y = doc.page.height - 38;
      fonte('normal', 8, COR.muted).text(`Gerado por IA em ${F.dataHora(p.atualizado_em)}. A IA pode errar: confira sempre no edital oficial.`, MARGEM, y, { width: larg - 80, lineBreak: false });
      doc.text(`Página ${i + 1} de ${count}`, MARGEM, y, { width: larg, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

const nomeArquivo = (l) => `${['Parecer', l.orgao_nome, l.numero].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\s]+/g, ' ').slice(0, 120).trim()}.pdf`;

/** Responde com o PDF do parecer. Quem chama já conferiu a permissão por CNPJ (router.param 'lid'). */
async function enviar(req, res, licitacaoId) {
  const p = await parecerIA.obter(req.user.company_id, licitacaoId);
  const { rows: [l] } = await db.query(
    `SELECT l.objeto, l.orgao_nome, l.numero, l.uf, l.municipio, l.valor_estimado, l.data_abertura, l.data_encerramento,
            ${require('./sources/modalidades').rotuloModalidadeSql('l')} AS modalidade FROM licitacoes l WHERE l.id = $1`, [licitacaoId]);
  if (!l || !p || p.status !== 'pronto' || !p.conteudo) {
    return res.status(404).render('erro', { titulo: 'Parecer não disponível', mensagem: 'O parecer deste edital ainda não está pronto. Gere o parecer e baixe o PDF em seguida.' });
  }
  const pdf = await montar(l, p);
  res.set('Content-Type', 'application/pdf');
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Disposition', `attachment; filename="parecer.pdf"; filename*=UTF-8''${encodeURIComponent(nomeArquivo(l))}`);
  res.send(pdf);
}

module.exports = { montar, enviar, nomeArquivo };
