'use strict';
// Os agentes respondiam "não sei se permite consórcio" com o edital enviado e guardado (edital da Celesc, 2026-12-22).
const test = require('node:test');
const assert = require('node:assert');
const BANCO = process.env.TEST_DATABASE_URL;
process.env.DATABASE_URL = BANCO || process.env.DATABASE_URL || 'postgres://localhost/nao-usado';
const D = require('../src/documentos-texto');

// PDF mínimo com texto: uma lista de linhas por página.
function pdf(paginas) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
  const kids = [];
  for (const linhas of paginas) {
    const s = `BT /F1 12 Tf 14 TL 50 750 Td ${linhas.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objs.length} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`;
  let t = '%PDF-1.4\n'; const pos = [];
  objs.forEach((o, i) => { pos.push(t.length); t += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = t.length;
  t += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${pos.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(t, 'latin1');
}

test('procurar: ignora acentos, junta palavra cortada no fim da linha e põe o trecho com mais termos primeiro', () => {
  const { limpar } = D._internos;
  assert.strictEqual(limpar('reunidas em con-\nsórcio  de\nempresas'), 'reunidas em consórcio de empresas');
  const docs = [{ documento: 1, paginas: [{ n: 1, texto: 'Fica a empresa ciente.' }, { n: 2, texto: 'É vedada a participação de empresas em CONSÓRCIO.' }, { n: 3, texto: 'O consórcio citado antes.' }] }];
  const r = D.procurar(docs, ['consorcio', 'participação']);
  assert.strictEqual(r.total, 2);
  assert.deepStrictEqual(r.trechos.map((t) => t.pagina), [2, 3]);
  assert.match(r.trechos[0].trecho, /vedada a participação/);
  assert.strictEqual(D.procurar(docs, ['garantia']).total, 0);
});

test('banco: a consulta lê o PDF enviado pela empresa, só dela, e os dois chats a usam', { skip: !BANCO && 'defina TEST_DATABASE_URL para rodar' }, async () => {
  const db = require('../src/db');
  await db.migrate();
  const A = require('../src/assistente');
  const S = require('../src/sala-time');
  const Chat = require('../src/agente-chat');
  const s = Date.now();
  const empresa = async (nome) => {
    const { rows: [c] } = await db.query('INSERT INTO companies (name) VALUES ($1) RETURNING id', [nome]);
    const { rows: [u] } = await db.query("INSERT INTO users (company_id, name, email, password_hash, role) VALUES ($1, $2, $3, 'x', 'admin') RETURNING id, name, role, company_id", [c.id, nome, `${nome}${s}@x.com`]);
    return { c, u };
  };
  const a = await empresa('DocA'); const b = await empresa('DocB');
  const { rows: [l] } = await db.query("INSERT INTO licitacoes (chave, fontes, objeto, orgao_nome) VALUES ($1, '{pncp}', 'Consultoria', 'Celesc') RETURNING id", [`doc-${s}`]);
  for (const x of [a, b]) await db.query("INSERT INTO favoritos (company_id, licitacao_id, created_by, apelido) VALUES ($1, $2, $3, 'Celesc')", [x.c.id, l.id, x.u.id]);
  assert.match(await D.consultar(a.c.id, a.u, { id: l.id, termos: ['consórcio'] }), /Enviar arquivo/);
  const inserir = (titulo, buf, x) => db.query("INSERT INTO licitacao_arquivos (licitacao_id, tipo, titulo, conteudo, tamanho, ordem, enviado_por, company_id) VALUES ($1, 'edital', $2, $3, $4, 0, $5, $6)", [l.id, titulo, buf, buf.length, x ? x.u.id : null, x ? x.c.id : null]);
  await inserir('endereco.web.pdf', pdf([['Baixe o edital no site.']]), null);
  await inserir('Edital.pdf', pdf([['Capa do edital'], ['3.2 Nao podem participar empresas', 'reunidas em cons\xf3rcio.']]), a);

  const r = JSON.parse(await D.consultar(a.c.id, a.u, { id: l.id, termos: ['consórcio'] }));
  assert.deepStrictEqual(r.documentos.map((d) => [d.titulo, d.paginas]), [['Edital.pdf', 2], ['endereco.web.pdf', 1]]);
  assert.strictEqual(r.trechos.length, 1);
  assert.strictEqual(r.trechos[0].pagina, 2);
  assert.match(r.trechos[0].trecho, /empresas reunidas em consórcio/);
  assert.match(JSON.parse(await D.consultar(a.c.id, a.u, { id: l.id, documento: 1, pagina: 2 })).texto, /^\[página 2\] 3\.2/);
  // O arquivo enviado pela empresa A não chega à empresa B.
  const rb = JSON.parse(await D.consultar(b.c.id, b.u, { id: l.id, termos: ['consórcio'] }));
  assert.deepStrictEqual([rb.documentos.length, rb.trechos_encontrados], [1, 0]);
  // Edital de CNPJ em que a pessoa não está habilitada: nada é aberto.
  const { rows: [e] } = await db.query("INSERT INTO empresa_cnpjs (company_id, cnpj, razao_social) VALUES ($1, '11222333000181', 'DocB') RETURNING id", [b.c.id]);
  await db.query('UPDATE favoritos SET cnpj_id = $2 WHERE company_id = $1', [b.c.id, e.id]);
  const { rows: [comum] } = await db.query("INSERT INTO users (company_id, name, email, password_hash) VALUES ($1, 'Caio', $2, 'x') RETURNING id, name, role, company_id", [b.c.id, `caio${s}@x.com`]);
  assert.match((await D.consultar(b.c.id, comum, { id: l.id, termos: ['consórcio'] })).texto, /SEM ACESSO/);

  // O parecer completo (condições) chega ao time.
  await db.query("INSERT INTO pareceres_ia (company_id, licitacao_id, status, conteudo) VALUES ($1, $2, 'pronto', $3)", [a.c.id, l.id, JSON.stringify({ veredito: 'nao', condicoes: [{ item: 'Participação', valor: 'Consórcio vedado.' }], exigencias: [{ tipo: 'tecnica', descricao: 'Atestado', onde: 'item 8' }] })]);
  const ver = JSON.parse(await S.verEdital(a.c.id, a.u, { id: l.id }));
  assert.deepStrictEqual(ver.parecer_alana.condicoes, ['Participação: Consórcio vedado.']);
  assert.match(ver.documentos_guardados[0], /^Edital\.pdf \(enviado pela equipe em /);

  const chave = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'teste';
  const pedidos = []; let n = 0;
  A._definirCliente({ beta: { messages: { create: async (p) => { pedidos.push(JSON.parse(JSON.stringify(p))); return n++ % 2 ? { stop_reason: 'end_turn', content: [{ type: 'text', text: '[alana] Não permite (Edital, p. 2).' }] }
    : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${n}`, name: 'consultar_documentos', input: { id: Number(l.id), termos: ['consórcio'] } }] }; } } } });
  try {
    assert.match((await S.conversar(a.c.id, a.u, 'permite consórcio?'))[0].texto, /Não permite/);
    assert.match(await Chat.conversar(a.c.id, 'alana', a.u, 'permite consórcio?'), /Não permite/);
    assert.deepStrictEqual(pedidos[2].tools.map((t) => t.name), ['ver_edital', 'consultar_documentos']);
    for (const p of [pedidos[1], pedidos[3]]) assert.match(p.messages[p.messages.length - 1].content[0].content, /reunidas em consórcio/);
  } finally {
    A._definirCliente(null);
    if (chave === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = chave;
  }
});

test('fim', { skip: !BANCO && 'sem banco' }, async () => { await require('../src/db').pool.end(); });
