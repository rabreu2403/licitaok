'use strict';
const test = require('node:test');
const assert = require('node:assert');
const pncp = require('../src/sources/pncp');
const { tempoEsgotado, ymd } = require('../src/sources/http');

// Item real da busca do portal (pncp.gov.br/api/search), resumido.
const daBusca = (over = {}) => ({
  numero_controle_pncp: '10693916000128-1-000003/2025', ano: '2025', numero_sequencial: '3', numero: '28',
  description: 'Aquisição de material', informacao_complementar: '', orgao_cnpj: '10693916000128', orgao_nome: 'PREFEITURA X',
  esfera_id: 'M', unidade_nome: 'UNIDADE', uf: 'MG', municipio_nome: 'Cidade', codigo_ibge: '3158300',
  modalidade_licitacao_id: '6', modalidade_licitacao_nome: 'Pregão - Eletrônico', modo_disputa_nome: 'Aberto',
  situacao_nome: 'Divulgada no PNCP', srp: false, valor_total_estimado: 135913.32,
  data_publicacao_pncp: '2025-12-12T18:02:27.944659', data_atualizacao_pncp: '2026-12-02T10:57:20.282190662',
  data_inicio_vigencia: '2025-12-15T07:00', data_fim_vigencia: '2026-12-15T07:00',
  data_inicio_recebimento_propostas: '', data_fim_recebimento_propostas: '',
  link_sistema_origem: '', usuario_nome: 'Betha Sistemas',
  ...over,
});

test('item da busca vira o mesmo registro da API de consulta (mesma chave, mesmas datas)', () => {
  const n = pncp.normalize(pncp.deBusca(daBusca()));
  assert.equal(n.chave, '10693916000128-1-000003/2025');
  assert.equal(n.numero_controle_pncp, '10693916000128-1-000003/2025');
  assert.equal(n.numero, '28/2025');
  assert.equal(n.modalidade_id, 6);
  assert.equal(n.modalidade, 'Pregão - Eletrônico');
  assert.equal(n.esfera, 'Municipal');
  assert.equal(n.uf, 'MG');
  assert.equal(n.valor_estimado, 135913.32);
  assert.equal(n.link, 'https://www.pncp.gov.br/app/editais/10693916000128/2025/3');
  assert.equal(n.link_origem, null);
  assert.equal(n.processo, null);
  // Mesmo formato de data da API de consulta ("2025-12-15T07:00:00")
  assert.equal(n.data_abertura.getTime(), new Date('2025-12-15T07:00:00-03:00').getTime());
  assert.equal(n.data_encerramento.getTime(), new Date('2026-12-15T07:00:00-03:00').getTime());
  assert.equal(n.data_publicacao.getTime(), new Date('2025-12-12T18:02:27-03:00').getTime());
  // raw no formato da API de consulta, sem campos vazios (é somado ao raw que já existe)
  assert.equal(n.raw.orgaoEntidade.cnpj, '10693916000128');
  assert.equal(n.raw.sequencialCompra, 3);
  assert.equal(n.raw._origem, 'busca');
  assert.ok(!('informacaoComplementar' in n.raw));
  assert.ok(!('linkSistemaOrigem' in n.raw));
});

test('API de consulta sem resposta: troca para a busca do portal e conta o caminho', async () => {
  const urls = [];
  const info = {};
  const logs = [];
  const itens = [];
  const hoje = ymd(new Date(), '-');
  for await (const b of pncp.fetchAll({
    maxPages: 100, log: (m) => logs.push(m), info,
    getPagina: async (url) => {
      urls.push(url);
      if (url.includes('/api/consulta/')) throw tempoEsgotado(url, 150000);
      const u = new URL(url);
      if (u.searchParams.get('status') === 'recebendo_proposta') {
        return u.searchParams.get('ufs') === 'MG' ? { items: [daBusca()], total: 1 } : { items: [], total: 0 };
      }
      // status=todos: um publicado hoje, um antigo atualizado hoje (só atualiza a situação), e um atualizado há tempo (para)
      if (u.searchParams.get('ufs') !== 'SP') return { items: [], total: 0 };
      return {
        total: 3,
        items: [
          daBusca({ numero_controle_pncp: 'novo-1', data_publicacao_pncp: `${hoje}T09:00:00`, data_atualizacao_pncp: `${hoje}T09:00:00` }),
          daBusca({ numero_controle_pncp: 'velho-1', data_publicacao_pncp: '2020-01-01T09:00:00', data_atualizacao_pncp: `${hoje}T08:00:00` }),
          daBusca({ numero_controle_pncp: 'velho-2', data_publicacao_pncp: '2020-01-01T09:00:00', data_atualizacao_pncp: '2020-01-02T08:00:00' }),
        ],
      };
    },
  })) itens.push(...b);
  assert.deepEqual(itens.map((i) => i.chave).sort(), ['10693916000128-1-000003/2025', 'novo-1', 'velho-1']);
  assert.deepEqual(itens.filter((i) => i.so_atualizar).map((i) => i.chave), ['velho-1'], 'o antigo só corrige a situação (src/situacao-edital.js)');
  assert.equal(urls.filter((u) => u.includes('/api/consulta/')).length, 3, 'desiste da API depois de 3 páginas ruins');
  assert.match(info.caminho, /API de consulta → Busca do portal/);
  assert.ok(logs.some((m) => /usando a busca do portal/.test(m)));
  assert.ok(urls.every((u) => !u.includes('/api/search/') || Number(new URL(u).searchParams.get('pagina')) * Number(new URL(u).searchParams.get('tam_pagina')) <= 10000));
});

test('API de consulta boa: não usa a busca', async () => {
  const info = {};
  const urls = [];
  for await (const _ of pncp.fetchAll({ maxPages: 2, log: () => {}, info, getPagina: async (url) => { urls.push(url); return { data: [] }; } })) { /* nada */ }
  assert.equal(info.caminho, 'API de consulta');
  assert.ok(urls.every((u) => u.includes('/api/consulta/')));
});

test('fonte configurada para a busca vai direto para ela', async () => {
  const info = {};
  const urls = [];
  for await (const _ of pncp.fetchAll({ fonte: { slug: 'pncp', config: { caminho: 'busca' } }, maxPages: 1, log: () => {}, info,
    getPagina: async (url) => { urls.push(url); return { items: [daBusca()], total: 1 }; } })) { /* nada */ }
  assert.match(info.caminho, /^Busca do portal/);
  assert.ok(urls.every((u) => u.includes('/api/search/')));
});
