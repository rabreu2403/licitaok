-- Esquema idempotente: pode rodar a cada inicialização.

CREATE TABLE IF NOT EXISTS companies (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  cnpj        TEXT UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  email          TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  active         BOOLEAN NOT NULL DEFAULT true,
  must_change_password BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email));
-- Regra de negócio: no máximo UM administrador por empresa (garantido pelo banco).
CREATE UNIQUE INDEX IF NOT EXISTS users_one_admin_per_company ON users (company_id) WHERE role = 'admin';
CREATE INDEX IF NOT EXISTS users_company_idx ON users (company_id);

-- Licitações agregadas de todas as fontes (dados públicos, compartilhados entre empresas).
CREATE TABLE IF NOT EXISTS licitacoes (
  id                 BIGSERIAL PRIMARY KEY,
  chave              TEXT NOT NULL UNIQUE,      -- numeroControlePNCP quando houver; senão "fonte:id"
  fontes             TEXT[] NOT NULL DEFAULT '{}',
  numero_controle_pncp TEXT,
  numero             TEXT,
  processo           TEXT,
  objeto             TEXT,
  informacao_complementar TEXT,
  modalidade_id      INTEGER,
  modalidade         TEXT,
  modo_disputa       TEXT,
  situacao           TEXT,
  srp                BOOLEAN,
  orgao_cnpj         TEXT,
  orgao_nome         TEXT,
  esfera             TEXT,
  unidade_nome       TEXT,
  uf                 TEXT,
  municipio          TEXT,
  codigo_ibge        TEXT,
  valor_estimado     NUMERIC(18,2),
  data_publicacao    TIMESTAMPTZ,
  data_abertura      TIMESTAMPTZ,
  data_encerramento  TIMESTAMPTZ,
  link               TEXT,
  link_origem        TEXT,
  raw                JSONB,
  busca              TSVECTOR GENERATED ALWAYS AS (
                       to_tsvector('portuguese',
                         coalesce(objeto, '') || ' ' || coalesce(informacao_complementar, '') || ' ' ||
                         coalesce(orgao_nome, '') || ' ' || coalesce(unidade_nome, '') || ' ' || coalesce(municipio, ''))
                     ) STORED,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS licitacoes_busca_idx ON licitacoes USING GIN (busca);
CREATE INDEX IF NOT EXISTS licitacoes_uf_idx ON licitacoes (uf);
CREATE INDEX IF NOT EXISTS licitacoes_pub_idx ON licitacoes (data_publicacao DESC);
CREATE INDEX IF NOT EXISTS licitacoes_enc_idx ON licitacoes (data_encerramento);
CREATE INDEX IF NOT EXISTS licitacoes_created_idx ON licitacoes (created_at);

-- Favoritos / acompanhamento: por EMPRESA (todos os usuários da empresa veem).
CREATE TABLE IF NOT EXISTS favoritos (
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'em_analise'
                CHECK (status IN ('em_analise', 'vai_participar', 'proposta_enviada', 'ganhou', 'perdeu', 'descartada')),
  notas         TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, licitacao_id)
);

-- Buscas salvas (alertas) por empresa.
CREATE TABLE IF NOT EXISTS filtros_salvos (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  nome          TEXT NOT NULL,
  params        JSONB NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS filtros_company_idx ON filtros_salvos (company_id);

-- Histórico de sincronizações.
CREATE TABLE IF NOT EXISTS sync_runs (
  id           SERIAL PRIMARY KEY,
  fonte        TEXT NOT NULL,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  status       TEXT NOT NULL DEFAULT 'running',
  recebidos    INTEGER NOT NULL DEFAULT 0,
  novos        INTEGER NOT NULL DEFAULT 0,
  mensagem     TEXT
);
-- Usado pelo aviso de fonte com problema (src/saude-fontes.js), que lê as últimas coletas de cada fonte.
CREATE INDEX IF NOT EXISTS sync_runs_fonte_idx ON sync_runs (fonte, id DESC);
-- Caminho usado na coleta, quando a fonte tem mais de um (PNCP: API de consulta ou busca do portal).
ALTER TABLE sync_runs ADD COLUMN IF NOT EXISTS caminho TEXT;

-- Sessões (connect-pg-simple)
CREATE TABLE IF NOT EXISTS "session" (
  "sid" varchar NOT NULL COLLATE "default" PRIMARY KEY,
  "sess" json NOT NULL,
  "expire" timestamp(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");

ALTER TABLE users ADD COLUMN IF NOT EXISTS is_platform_admin BOOLEAN NOT NULL DEFAULT false;

-- Fontes de licitações (globais). Novas fontes podem ser cadastradas pela tela "Fontes".
--  tipo = 'pncp'        API do PNCP (base nacional)
--         'comprasgov'  API de dados abertos do Compras.gov.br
--         'plataforma'  identifica registros do PNCP publicados por uma plataforma (ex.: Licitar Digital, Licitações-e)
--                       pelo domínio do link de origem. config: {"dominios": ["licitardigital.com.br"]}
--         'dou'         Diário Oficial da União (seção 3), via INLABS (precisa de INLABS_EMAIL/INLABS_SENHA).
--                       config: {"secao": "do3", "tipos": [...], "termos": ["pregão eletrônico", ...]}
--         'doe'         Diário Oficial de um Estado (adaptador por UF em src/sources/estados/).
--                       config: {"uf": "SP"}  (lê a seção de licitações do dia inteira)
--         'web'         página HTML ou feed RSS/Atom (ex.: diário oficial estadual).
--                       config: {"url": "...", "uf": "SP", "palavras": ["licitação", "pregão"]}
CREATE TABLE IF NOT EXISTS fontes (
  id          SERIAL PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  nome        TEXT NOT NULL,
  tipo        TEXT NOT NULL CHECK (tipo IN ('pncp', 'comprasgov', 'plataforma', 'dou', 'doe', 'web', 'api', 'licitar', 'caixa', 'petronect', 'sebrae', 'paradigma')),
  config      JSONB NOT NULL DEFAULT '{}',
  ativo       BOOLEAN NOT NULL DEFAULT true,
  site        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('pncp', 'PNCP - Portal Nacional de Contratações Públicas', 'pncp', '{}', 'https://pncp.gov.br', true),
  ('comprasgov', 'Compras.gov.br', 'comprasgov', '{}', 'https://www.gov.br/compras', true),
  ('licitardigital', 'Licitar Digital', 'plataforma', '{"dominios": ["licitardigital.com.br"]}', 'https://licitardigital.com.br', true),
  ('licitacoese', 'Licitações-e (Banco do Brasil)', 'plataforma', '{"dominios": ["licitacoes-e.com.br", "licitacoes-e2.bb.com.br", "licitacoes-e.bb.com.br"]}', 'https://www.licitacoes-e.com.br', true),
  ('dou', 'Diário Oficial da União - Seção 3', 'dou',
     '{"termos": ["aviso de licitação", "pregão eletrônico", "concorrência eletrônica", "aviso de dispensa"]}', 'https://www.in.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais dos Estados (começando por SP). Só amplia a regra de tipos e cadastra a fonte nova.
ALTER TABLE fontes DROP CONSTRAINT IF EXISTS fontes_tipo_check;
ALTER TABLE fontes ADD CONSTRAINT fontes_tipo_check CHECK (tipo IN ('pncp', 'comprasgov', 'plataforma', 'dou', 'doe', 'web', 'api', 'licitar', 'caixa', 'petronect', 'sebrae', 'paradigma'));
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-sp', 'Diário Oficial do Estado de São Paulo', 'doe',
     '{"uf": "SP"}', 'https://doe.sp.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- CNPJs que participam das licitações (uma empresa/grupo pode ter vários).
-- Os CNAEs (atividades) de cada CNPJ alimentam o perfil de busca de editais compatíveis.
CREATE TABLE IF NOT EXISTS empresa_cnpjs (
  id                 SERIAL PRIMARY KEY,
  company_id         INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj               TEXT NOT NULL,
  razao_social       TEXT,
  nome_fantasia      TEXT,
  uf                 TEXT,
  municipio          TEXT,
  situacao           TEXT,
  cnaes              JSONB NOT NULL DEFAULT '[]',   -- [{codigo, descricao, principal}]
  consulta_ok        BOOLEAN NOT NULL DEFAULT false,
  consulta_erro      TEXT,
  atualizado_em      TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, cnpj)
);

-- Perfil de interesse da empresa (palavras-chave de produtos/serviços).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS palavras_chave TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE companies ADD COLUMN IF NOT EXISTS palavras_excluir TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE companies ADD COLUMN IF NOT EXISTS ufs_interesse TEXT[] NOT NULL DEFAULT '{}';

-- Palavras-chave próprias de cada CNPJ (produtos/serviços que aquele CNPJ oferece).
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS palavras_chave TEXT[] NOT NULL DEFAULT '{}';
-- Até quando (created/updated_at da licitação) a aderência deste CNPJ já foi calculada.
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS pontuado_ate TIMESTAMPTZ;
-- Assinatura do perfil + palavras genéricas + versão da regra usada no último cálculo (src/aderencia.js).
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS pontuado_assinatura TEXT;

-- Nota de aderência (1 = mínima, 5 = máxima) de cada edital para cada CNPJ participante.
-- Só são gravadas notas >= 2 (ausência de registro = nota 1).
CREATE TABLE IF NOT EXISTS aderencias (
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  cnpj_id       INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  nota          SMALLINT NOT NULL CHECK (nota BETWEEN 1 AND 5),
  termos        TEXT[] NOT NULL DEFAULT '{}',
  calculado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (licitacao_id, cnpj_id)
);
CREATE INDEX IF NOT EXISTS aderencias_company_idx ON aderencias (company_id, nota DESC);

-- WhatsApp do usuário e preferências de alerta.
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS alerta_whatsapp BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS alerta_nota_minima SMALLINT NOT NULL DEFAULT 4;

-- Alertas enviados (evita mandar a mesma oportunidade duas vezes para o mesmo usuário).
CREATE TABLE IF NOT EXISTS notificacoes (
  id            BIGSERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  canal         TEXT NOT NULL DEFAULT 'whatsapp',
  nota          SMALLINT,
  status        TEXT NOT NULL DEFAULT 'enviado',
  erro          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, licitacao_id, canal)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_desde TIMESTAMPTZ;

-- Sessão do WhatsApp conectado por QR code (provedor provisório "wweb").
CREATE TABLE IF NOT EXISTS whatsapp_auth (
  chave  TEXT PRIMARY KEY,
  valor  TEXT NOT NULL
);

-- Catálogo de Materiais (CATMAT) e Serviços (CATSER) do Compras.gov.br (importado por "npm run catalogo"
-- ou pela tela Plataforma > Catálogo). Guardamos as classes/PDMs de material e os itens de serviço.
CREATE TABLE IF NOT EXISTS catalogo (
  tipo        TEXT NOT NULL CHECK (tipo IN ('material', 'servico')),
  codigo      TEXT NOT NULL,
  nome        TEXT NOT NULL,
  classe      TEXT,
  grupo       TEXT,
  busca       TSVECTOR GENERATED ALWAYS AS (
                setweight(to_tsvector('portuguese', coalesce(nome, '')), 'A') ||
                setweight(to_tsvector('portuguese', coalesce(classe, '')), 'B') ||
                setweight(to_tsvector('portuguese', coalesce(grupo, '')), 'C')) STORED,
  PRIMARY KEY (tipo, codigo)
);
CREATE INDEX IF NOT EXISTS catalogo_busca_idx ON catalogo USING GIN (busca);

-- Site da empresa (por CNPJ) e categorias CATMAT/CATSER escolhidas pelo administrador.
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS site TEXT;
CREATE TABLE IF NOT EXISTS cnpj_categorias (
  cnpj_id   INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  tipo      TEXT NOT NULL,
  codigo    TEXT NOT NULL,
  nome      TEXT NOT NULL,
  PRIMARY KEY (cnpj_id, tipo, codigo)
);

-- Índices "simples" sem acento, para busca por prefixo (ex.: "notebo:*", "manuten:*"),
-- tolerante a acentos, plural e palavras estrangeiras que o dicionário português não reduz.
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS busca_simples TSVECTOR GENERATED ALWAYS AS (
  to_tsvector('simple', translate(lower(coalesce(objeto, '') || ' ' || coalesce(informacao_complementar, '')),
    'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'))) STORED;
CREATE INDEX IF NOT EXISTS licitacoes_busca_simples_idx ON licitacoes USING GIN (busca_simples);
ALTER TABLE catalogo ADD COLUMN IF NOT EXISTS busca_simples TSVECTOR GENERATED ALWAYS AS (
  setweight(to_tsvector('simple', translate(lower(coalesce(nome, '')), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn')), 'A') ||
  setweight(to_tsvector('simple', translate(lower(coalesce(classe, '') || ' ' || coalesce(grupo, '')), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn')), 'C')) STORED;
CREATE INDEX IF NOT EXISTS catalogo_busca_simples_idx ON catalogo USING GIN (busca_simples);

-- =====================================================================================
-- Fluxo monitorado das licitações selecionadas (acompanhadas) — 7 etapas (código 0 = Análise Inicial, 1 a 6 = demais)
--  1 Análise do termo de referência        4 Questionamentos (próprios e de terceiros)
--  2 Habilitação econômico-financeira      5 Precificação dos itens (3 cenários)
--  3 Habilitação técnica                   6 Contestações e defesas jurídicas
-- =====================================================================================
CREATE TABLE IF NOT EXISTS processo_etapas (
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  etapa          SMALLINT NOT NULL CHECK (etapa BETWEEN 0 AND 6),
  status         TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'andamento', 'concluida', 'nao_aplica')),
  responsavel_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  prazo          DATE,
  notas          TEXT,
  dados          JSONB NOT NULL DEFAULT '{}',
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, licitacao_id, etapa)
);

CREATE TABLE IF NOT EXISTS processo_checklist (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  etapa         SMALLINT NOT NULL,
  descricao     TEXT NOT NULL,
  situacao      TEXT NOT NULL DEFAULT 'pendente' CHECK (situacao IN ('pendente', 'atendido', 'nao_atendido', 'nao_aplica')),
  observacao    TEXT,
  ordem         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS processo_checklist_idx ON processo_checklist (company_id, licitacao_id, etapa);

-- Repositório de documentos (guardados no próprio PostgreSQL, que é persistente no Replit).
CREATE TABLE IF NOT EXISTS documentos (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  etapa         SMALLINT NOT NULL,
  checklist_id  INTEGER REFERENCES processo_checklist(id) ON DELETE SET NULL,
  registro_id   INTEGER,                 -- questionamento/contestação a que o documento pertence (opcional)
  nome_arquivo  TEXT NOT NULL,
  mime          TEXT,
  tamanho       INTEGER NOT NULL,
  conteudo      BYTEA NOT NULL,
  descricao     TEXT,
  validade      DATE,
  enviado_por   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documentos_idx ON documentos (company_id, licitacao_id, etapa);

CREATE TABLE IF NOT EXISTS questionamentos (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  origem        TEXT NOT NULL CHECK (origem IN ('proprio', 'terceiro')),
  autor         TEXT,
  pergunta      TEXT NOT NULL,
  enviado_em    DATE,
  prazo         DATE,
  resposta      TEXT,
  status        TEXT NOT NULL DEFAULT 'rascunho' CHECK (status IN ('rascunho', 'enviado', 'respondido', 'sem_resposta')),
  impacto       TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Precificação: 2 valores unitários por item: cenário bom e cenário mínimo / sem arrependimento (preco_minimo).
-- (preco_sem_arrependimento não é mais usado; mantido só por compatibilidade.)
CREATE TABLE IF NOT EXISTS precos_itens (
  id                 SERIAL PRIMARY KEY,
  company_id         INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id       BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  numero             TEXT,
  descricao          TEXT NOT NULL,
  unidade            TEXT,
  quantidade         NUMERIC(18,4) NOT NULL DEFAULT 1,
  valor_referencia   NUMERIC(18,4),     -- valor unitário estimado pelo órgão
  custo              NUMERIC(18,4),     -- custo unitário da empresa
  preco_bom          NUMERIC(18,4),
  preco_minimo       NUMERIC(18,4),
  preco_sem_arrependimento NUMERIC(18,4),
  observacao         TEXT,
  ordem              INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS precos_itens_idx ON precos_itens (company_id, licitacao_id);

CREATE TABLE IF NOT EXISTS contestacoes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  tipo          TEXT NOT NULL,
  polo          TEXT NOT NULL DEFAULT 'proprio' CHECK (polo IN ('proprio', 'terceiro')),
  parte         TEXT,
  resumo        TEXT,
  prazo         DATE,
  protocolado_em DATE,
  status        TEXT NOT NULL DEFAULT 'em_elaboracao'
                CHECK (status IN ('em_elaboracao', 'protocolado', 'deferido', 'indeferido', 'parcial', 'arquivado')),
  decisao       TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Aprendizado com "não tem relevância" (por CNPJ).
ALTER TABLE aderencias ADD COLUMN IF NOT EXISTS motivo TEXT;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS termos_fracos TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS palavras_excluir TEXT[] NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS irrelevantes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id       INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  objeto        TEXT,
  nota_anterior SMALLINT,
  motivo_anterior TEXT,
  termos_fracos TEXT[] NOT NULL DEFAULT '{}',
  excluir       TEXT[] NOT NULL DEFAULT '{}',
  comentario    TEXT,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (cnpj_id, licitacao_id)
);
CREATE INDEX IF NOT EXISTS irrelevantes_company ON irrelevantes (company_id, criado_em DESC);

-- Perfil do licitante: classificação de cada órgão (por CNPJ) e preferências da empresa.
CREATE TABLE IF NOT EXISTS orgaos (
  cnpj               TEXT PRIMARY KEY,
  nome               TEXT,
  classificacao      TEXT,
  esfera             TEXT,
  administracao      TEXT,
  fonte              TEXT,               -- receita | nome | manual
  natureza_codigo    TEXT,
  natureza_descricao TEXT,
  consultado_em      TIMESTAMPTZ,
  tentativas         INTEGER NOT NULL DEFAULT 0,
  criado_em          TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS licitacoes_orgao_cnpj ON licitacoes (orgao_cnpj);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS licitante_classificacoes TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE companies ADD COLUMN IF NOT EXISTS licitante_esferas TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE companies ADD COLUMN IF NOT EXISTS licitante_administracoes TEXT[] NOT NULL DEFAULT '{}';
-- Modalidades de interesse (códigos do PNCP). Vazio = todas. Limita o filtro de modalidade da busca.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS licitante_modalidades TEXT[] NOT NULL DEFAULT '{}';

-- Palavras especiais (perfil de oportunidades): estrela azul / "A ser verificado".
ALTER TABLE companies ADD COLUMN IF NOT EXISTS palavras_especiais TEXT[] NOT NULL DEFAULT '{}';
-- Combinações de palavras (uma regra por linha, palavras separadas por &, em qualquer parte do texto).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS palavras_combinadas TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE aderencias ADD COLUMN IF NOT EXISTS especiais TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE aderencias ADD COLUMN IF NOT EXISTS verificar BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS aderencias_verificar_idx ON aderencias (company_id) WHERE verificar;

-- Central de ajuda: dúvidas, sugestões e reporte de erros, respondidos pela equipe de suporte da plataforma.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suporte BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS chamados (
  id               SERIAL PRIMARY KEY,
  company_id       INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  tipo             TEXT NOT NULL CHECK (tipo IN ('duvida', 'sugestao', 'erro')),
  assunto          TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto', 'em_andamento', 'respondido', 'resolvido')),
  pagina           TEXT,
  navegador        TEXT,
  criado_em        TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em    TIMESTAMPTZ NOT NULL DEFAULT now(),
  lido_usuario_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  lido_suporte_em  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS chamados_usuario ON chamados (user_id, atualizado_em DESC);
CREATE INDEX IF NOT EXISTS chamados_fila ON chamados (status, atualizado_em DESC);
CREATE TABLE IF NOT EXISTS chamado_mensagens (
  id          SERIAL PRIMARY KEY,
  chamado_id  INTEGER NOT NULL REFERENCES chamados(id) ON DELETE CASCADE,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  do_suporte  BOOLEAN NOT NULL DEFAULT false,
  texto       TEXT NOT NULL DEFAULT '',
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chamado_mensagens_chamado ON chamado_mensagens (chamado_id, criado_em);
CREATE TABLE IF NOT EXISTS chamado_anexos (
  id           SERIAL PRIMARY KEY,
  chamado_id   INTEGER NOT NULL REFERENCES chamados(id) ON DELETE CASCADE,
  mensagem_id  INTEGER NOT NULL REFERENCES chamado_mensagens(id) ON DELETE CASCADE,
  nome         TEXT NOT NULL,
  tipo         TEXT NOT NULL,
  tamanho      INTEGER NOT NULL,
  dados        BYTEA NOT NULL,
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chamado_anexos_msg ON chamado_anexos (mensagem_id);

-- E-mails enviados pela plataforma (registro; também guarda os que ficaram pendentes sem provedor configurado).
CREATE TABLE IF NOT EXISTS emails_enviados (
  id          SERIAL PRIMARY KEY,
  para        TEXT NOT NULL,
  assunto     TEXT NOT NULL,
  tipo        TEXT,
  status      TEXT NOT NULL,          -- enviado | nao_configurado | erro
  erro        TEXT,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS emails_enviados_data ON emails_enviados (criado_em DESC);

-- Equipes do usuário (marcadas pelo administrador da empresa).
ALTER TABLE users ADD COLUMN IF NOT EXISTS equipe_analise BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS equipe_juridica BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS gerente_bid BOOLEAN NOT NULL DEFAULT false;

-- Gerente do bid de cada licitação acompanhada (pode ser delegado a outro usuário da empresa).
ALTER TABLE favoritos ADD COLUMN IF NOT EXISTS gerente_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

-- Solicitações de avaliação da equipe de Análise Inicial e os pareceres de cada membro.
CREATE TABLE IF NOT EXISTS analises (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  solicitante_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  observacao     TEXT,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  encerrada_em   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS analises_lic ON analises (company_id, licitacao_id, criado_em DESC);
CREATE TABLE IF NOT EXISTS analise_pareceres (
  id                  SERIAL PRIMARY KEY,
  analise_id          INTEGER NOT NULL REFERENCES analises(id) ON DELETE CASCADE,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recomendacao        TEXT CHECK (recomendacao IN ('participar', 'nao_participar', 'precisa_mais_info')),
  parecer             TEXT,
  respondido_em       TIMESTAMPTZ,
  convite_enviado_em  TIMESTAMPTZ,
  urgencia_enviada_em TIMESTAMPTZ,
  UNIQUE (analise_id, user_id)
);
CREATE INDEX IF NOT EXISTS analise_pareceres_pend ON analise_pareceres (respondido_em, urgencia_enviada_em);

-- Quem incluiu cada palavra excluída da empresa, e quando (Perfil → Palavras excluídas).
CREATE TABLE IF NOT EXISTS palavras_excluidas_autoria (
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  palavra       TEXT NOT NULL,           -- em minúsculas
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  licitacao_id  BIGINT REFERENCES licitacoes(id) ON DELETE SET NULL, -- quando veio de "Não tem relevância"
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, palavra)
);

-- "Esqueci minha senha": guarda só o hash (SHA-256) do verificador; o link leva "<id>.<verificador>".
CREATE TABLE IF NOT EXISTS senha_resets (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL,
  expira_em   TIMESTAMPTZ NOT NULL,
  usado_em    TIMESTAMPTZ,
  ip          TEXT,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS senha_resets_user ON senha_resets (user_id) WHERE usado_em IS NULL;

-- Histórico de modificação do Perfil (botão "Histórico de modificação" em cada caixa).
CREATE TABLE IF NOT EXISTS perfil_historico (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  secao         TEXT NOT NULL,           -- cnpjs | especiais | combinacoes | excluidas | marcados | licitante | palavras | ufs
  acao          TEXT NOT NULL,           -- incluido | excluido | modificado
  item          TEXT NOT NULL,
  detalhe       TEXT,
  licitacao_id  BIGINT,                  -- edital relacionado (sem FK: o histórico fica mesmo se o edital sair da base)
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_nome     TEXT,                    -- nome no momento da alteração (vale se o usuário for excluído)
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS perfil_historico_secao ON perfil_historico (company_id, secao, criado_em DESC);
-- Histórico da situação dos editais acompanhados (Em análise, Vai participar... Descartada): quem e quando.
CREATE TABLE IF NOT EXISTS favoritos_status_historico (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id  BIGINT NOT NULL,         -- sem FK: o histórico fica mesmo se o edital deixar de ser acompanhado
  de            TEXT,                    -- situação anterior (NULL = começou a acompanhar ou registro antigo)
  para          TEXT NOT NULL,
  detalhe       TEXT,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_nome     TEXT,                    -- nome no momento da alteração (vale se o usuário for excluído)
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS favoritos_status_historico_lic ON favoritos_status_historico (company_id, licitacao_id, criado_em DESC);
-- Assistente de IA do perfil: conversas (mensagens no formato da API da Anthropic) e sugestões de ajuste.
-- O assistente nunca muda o perfil sozinho: cada mudança é uma sugestão que o usuário aceita ou recusa.
CREATE TABLE IF NOT EXISTS assistente_conversas (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  tipo          TEXT NOT NULL DEFAULT 'chat',   -- chat | revisao
  mensagens     JSONB NOT NULL DEFAULT '[]',
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistente_conversas_emp ON assistente_conversas (company_id, atualizado_em DESC);
CREATE TABLE IF NOT EXISTS perfil_sugestoes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversa_id   INTEGER REFERENCES assistente_conversas(id) ON DELETE SET NULL,
  origem        TEXT NOT NULL DEFAULT 'chat',   -- chat | revisao
  tipo          TEXT NOT NULL,                  -- cnpjs | palavras | categorias | ufs | licitante
  dados         JSONB NOT NULL,
  descricao     TEXT NOT NULL,
  motivo        TEXT,
  status        TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'aceita', 'recusada')),
  resultado     TEXT,
  criado_por    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decidido_por  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decidido_em   TIMESTAMPTZ,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS perfil_sugestoes_pend ON perfil_sugestoes (company_id, status, criado_em DESC);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS assistente_revisao_em TIMESTAMPTZ;

-- Assinatura: plano atual da empresa (por enquanto todas começam no plano Grátis; ver src/planos.js).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS plano TEXT NOT NULL DEFAULT 'gratis';
ALTER TABLE companies ADD COLUMN IF NOT EXISTS plano_desde TIMESTAMPTZ NOT NULL DEFAULT now();

-- Horas de suporte (especialista em licitação e equipe jurídica, por videochamada).
-- Cada linha é um crédito (pacote comprado, horas > 0) ou um consumo (horas < 0). Saldo = soma.
CREATE TABLE IF NOT EXISTS horas_suporte (
  id          SERIAL PRIMARY KEY,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  horas       NUMERIC(6,2) NOT NULL CHECK (horas <> 0),
  descricao   TEXT NOT NULL,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS horas_suporte_company_idx ON horas_suporte (company_id, created_at DESC);
-- CNPJs da empresa em que cada usuário está habilitado (Minha conta; o administrador edita em Usuários).
-- Ao acompanhar um edital, o usuário escolhe um destes CNPJs.
CREATE TABLE IF NOT EXISTS usuario_cnpjs (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cnpj_id    INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, cnpj_id)
);
CREATE INDEX IF NOT EXISTS usuario_cnpjs_cnpj ON usuario_cnpjs (cnpj_id);
-- Nível no CNPJ: com a linha o usuário VÊ os acompanhamentos desse CNPJ; pode_editar = também edita (2026-12-17).
ALTER TABLE usuario_cnpjs ADD COLUMN IF NOT EXISTS pode_editar BOOLEAN NOT NULL DEFAULT true;
-- CNPJ pelo qual a empresa acompanha o edital (pode ser trocado depois).
ALTER TABLE favoritos ADD COLUMN IF NOT EXISTS cnpj_id INTEGER REFERENCES empresa_cnpjs(id) ON DELETE SET NULL;
-- Apelido curto do edital acompanhado, para a equipe se referir a ele (pode ser trocado a qualquer momento).
ALTER TABLE favoritos ADD COLUMN IF NOT EXISTS apelido TEXT;
-- Sigla pela qual o órgão é conhecido no mercado (CAESB, IBGE, ANCINE...). Base da sugestão do apelido.
-- sigla_fonte: tabela (src/siglas-orgaos.js), nome (escrita no nome do órgão), ia (sugerida pela IA) ou manual (Plataforma > Órgãos).
ALTER TABLE orgaos ADD COLUMN IF NOT EXISTS sigla TEXT;
ALTER TABLE orgaos ADD COLUMN IF NOT EXISTS sigla_fonte TEXT;
-- Quando a IA foi perguntada pela sigla (src/siglas-ia.js); sem resposta, pergunta de novo só depois de 60 dias.
ALTER TABLE orgaos ADD COLUMN IF NOT EXISTS sigla_ia_em TIMESTAMPTZ;

-- Parecer de IA do edital (só para licitações acompanhadas; ver src/parecer.js).
CREATE TABLE IF NOT EXISTS pareceres_ia (
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'gerando' CHECK (status IN ('gerando', 'pronto', 'erro')),
  veredito       TEXT,
  conteudo       JSONB,
  arquivos       TEXT[] NOT NULL DEFAULT '{}',
  ignorados      TEXT[] NOT NULL DEFAULT '{}',
  modelo         TEXT,
  erro           TEXT,
  solicitado_por INTEGER REFERENCES users(id) ON DELETE SET NULL,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, licitacao_id)
);

-- Arquivos da licitação no PNCP, guardados quando a empresa começa a acompanhar (ver src/arquivos-licitacao.js).
-- Edital e Termo de Referência com o conteúdo (PDF); demais arquivos (anexos, perguntas e respostas) só com o link.
CREATE TABLE IF NOT EXISTS licitacao_arquivos (
  id           SERIAL PRIMARY KEY,
  licitacao_id BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  tipo         TEXT NOT NULL CHECK (tipo IN ('edital', 'tr', 'qa', 'anexo')),
  titulo       TEXT NOT NULL,
  url_origem   TEXT,
  tamanho      INTEGER,
  conteudo     BYTEA,
  ordem        INTEGER NOT NULL DEFAULT 0,
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS licitacao_arquivos_lic ON licitacao_arquivos (licitacao_id);
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS arquivos_em TIMESTAMPTZ;
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS arquivos_erro TEXT;
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS arquivos_origem TEXT;   -- de onde vieram os arquivos (PNCP, página do DOU...)

-- Análise Inicial virou a etapa 1 do fluxo (código 0). Só amplia a regra (0 a 6) e cria a etapa nova
-- nos fluxos que já existem; nenhum dado existente é alterado ou apagado.
ALTER TABLE processo_etapas DROP CONSTRAINT IF EXISTS processo_etapas_etapa_check;
ALTER TABLE processo_etapas ADD CONSTRAINT processo_etapas_etapa_check CHECK (etapa BETWEEN 0 AND 6);
INSERT INTO processo_etapas (company_id, licitacao_id, etapa, status)
  SELECT DISTINCT e.company_id, e.licitacao_id, 0,
         CASE WHEN EXISTS (SELECT 1 FROM analises a WHERE a.company_id = e.company_id AND a.licitacao_id = e.licitacao_id)
              THEN 'andamento' ELSE 'pendente' END
    FROM processo_etapas e
  ON CONFLICT DO NOTHING;

-- Monitor da marca no INPI (Plataforma → Marca no INPI). Lê a RPI semanal (seção V, Marcas, em XML)
-- e guarda cada despacho publicado para os processos monitorados.
CREATE TABLE IF NOT EXISTS inpi_processos (
  numero        TEXT PRIMARY KEY,                 -- número do processo (9 dígitos)
  marca         TEXT NOT NULL DEFAULT '',
  classe        TEXT NOT NULL DEFAULT '',
  depositado_em DATE,
  rpi_inicial   INTEGER,                          -- primeira RPI a conferir
  situacao      TEXT,                             -- último despacho publicado
  situacao_rpi  INTEGER,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS inpi_movimentos (
  id            SERIAL PRIMARY KEY,
  processo      TEXT NOT NULL REFERENCES inpi_processos(numero) ON DELETE CASCADE,
  rpi           INTEGER NOT NULL,
  data_rpi      DATE,
  codigo        TEXT NOT NULL DEFAULT '',
  nome          TEXT NOT NULL DEFAULT '',
  complemento   TEXT,
  exige_acao    BOOLEAN NOT NULL DEFAULT false,   -- exigência, oposição, indeferimento, sobrestamento...
  ciente_em     TIMESTAMPTZ,
  ciente_por    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (processo, rpi, codigo)
);
CREATE INDEX IF NOT EXISTS inpi_movimentos_pendentes ON inpi_movimentos (processo) WHERE ciente_em IS NULL;
CREATE TABLE IF NOT EXISTS inpi_rpi_lidas (
  numero        INTEGER PRIMARY KEY,
  data_rpi      DATE,
  lida_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
  achados       INTEGER NOT NULL DEFAULT 0,
  erro          TEXT
);
INSERT INTO inpi_processos (numero, marca, classe, depositado_em, rpi_inicial) VALUES
  ('946096538', 'licitaok', '35', '2026-11-30', 2917),
  ('946096619', 'licitaok', '42', '2026-11-30', 2917)
  ON CONFLICT DO NOTHING;
-- Documentos do registro da marca (formulários de depósito, petições, guias), guardados no banco.
CREATE TABLE IF NOT EXISTS inpi_documentos (
  id           SERIAL PRIMARY KEY,
  processo     TEXT REFERENCES inpi_processos(numero) ON DELETE SET NULL,
  nome         TEXT NOT NULL,
  descricao    TEXT,
  tipo         TEXT,
  tamanho      INTEGER,
  conteudo     BYTEA NOT NULL,
  enviado_por  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Catálogo Inteligente (etapa 1): itens concretos de produtos/serviços de cada CNPJ, gerados pela IA
-- a partir dos CNAEs, do perfil e do site da empresa. Item "sugerido" só manda o edital para "A verificar";
-- item "confirmado" conta como produto/serviço confirmado (nota 4/5); "recusado" não volta a ser sugerido.
CREATE TABLE IF NOT EXISTS catalogo_itens (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id       INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  nome          TEXT NOT NULL,
  tipo          TEXT NOT NULL DEFAULT 'servico' CHECK (tipo IN ('produto', 'servico')),
  sinonimos     TEXT[] NOT NULL DEFAULT '{}',
  categorias    JSONB NOT NULL DEFAULT '[]',
  origem        TEXT NOT NULL DEFAULT 'cnae',   -- cnae | site | manual
  evidencia     TEXT,
  status        TEXT NOT NULL DEFAULT 'sugerido' CHECK (status IN ('sugerido', 'confirmado', 'recusado')),
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  decidido_por  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decidido_em   TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS catalogo_itens_nome ON catalogo_itens (cnpj_id, lower(nome));
CREATE INDEX IF NOT EXISTS catalogo_itens_company ON catalogo_itens (company_id, status);
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS catalogo_gerado_em TIMESTAMPTZ;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS catalogo_gerando_desde TIMESTAMPTZ;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS catalogo_erro TEXT;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS catalogo_resumo TEXT;
-- Itens sugeridos do catálogo encontrados no edital (motivo do "A verificar").
ALTER TABLE aderencias ADD COLUMN IF NOT EXISTS catalogo TEXT[] NOT NULL DEFAULT '{}';

-- Catálogo Inteligente, etapa 2: documentos da empresa (apresentações institucionais, portfólio, casos de
-- sucesso) por upload de PDF ou link. A IA lê cada documento e tira itens do catálogo e casos de sucesso.
CREATE TABLE IF NOT EXISTS catalogo_documentos (
  id                 SERIAL PRIMARY KEY,
  company_id         INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id            INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  tipo               TEXT NOT NULL DEFAULT 'apresentacao' CHECK (tipo IN ('apresentacao', 'portfolio', 'caso')),
  titulo             TEXT NOT NULL,
  url                TEXT,
  nome_arquivo       TEXT,
  mime               TEXT,
  tamanho            INTEGER,
  conteudo           BYTEA,
  status             TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'lendo', 'lido', 'erro')),
  lendo_desde        TIMESTAMPTZ,
  erro               TEXT,
  resumo             TEXT,
  lido_em            TIMESTAMPTZ,
  enviado_por        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  criado_em          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS catalogo_documentos_cnpj ON catalogo_documentos (cnpj_id, criado_em DESC);
-- Casos de sucesso: o que a empresa já entregou, para quem. Edital parecido ganha +1 na nota (com motivo)
-- ou vai para "A verificar" quando não há produto/serviço confirmado.
CREATE TABLE IF NOT EXISTS catalogo_casos (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id       INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  documento_id  INTEGER REFERENCES catalogo_documentos(id) ON DELETE SET NULL,
  titulo        TEXT NOT NULL,
  orgao         TEXT,
  objeto        TEXT NOT NULL,
  valor         TEXT,
  ano           INTEGER,
  termos        TEXT[] NOT NULL DEFAULT '{}',
  ativo         BOOLEAN NOT NULL DEFAULT true,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS catalogo_casos_cnpj ON catalogo_casos (cnpj_id) WHERE ativo;

-- Catálogo Inteligente, etapa 3: motivo escolhido ao marcar "Não tem relevância" e revisão semanal do catálogo.
ALTER TABLE irrelevantes ADD COLUMN IF NOT EXISTS motivo_tipo TEXT;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS catalogo_revisao_em TIMESTAMPTZ;

-- Plataforma onde a licitação é disputada (Compras.gov.br, BEC/SP, BLL...), tirada do aviso ou do sistema de origem.
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS plataforma TEXT;

-- Diário Oficial da Cidade de São Paulo (licitações municipais da capital).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doc-sp', 'Diário Oficial da Cidade de São Paulo', 'doe', '{"diario": "SP-SAO-PAULO"}', 'https://diariooficial.prefeitura.sp.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Avisos de licitação dos Diários Oficiais (DOU, DOE-SP, Diário da Cidade de SP...). Não viram licitação própria:
-- servem para localizar o edital na fonte mapeada (licitacao_id) e para apontar plataformas ainda não coletadas.
CREATE TABLE IF NOT EXISTS avisos_diario (
  id              BIGSERIAL PRIMARY KEY,
  chave           TEXT NOT NULL UNIQUE,
  fonte           TEXT NOT NULL,
  numero          TEXT,
  processo        TEXT,
  objeto          TEXT,
  modalidade      TEXT,
  orgao_nome      TEXT,
  unidade_nome    TEXT,
  esfera          TEXT,
  uf              TEXT,
  municipio       TEXT,
  valor_estimado  NUMERIC,
  data_publicacao TIMESTAMPTZ,
  link            TEXT,
  link_origem     TEXT,
  plataforma      TEXT,
  licitacao_id    BIGINT REFERENCES licitacoes(id) ON DELETE SET NULL,
  casado_em       TIMESTAMPTZ,
  tentativa_em    TIMESTAMPTZ,
  raw             JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS avisos_diario_licitacao_idx ON avisos_diario (licitacao_id);
CREATE INDEX IF NOT EXISTS avisos_diario_pendentes_idx ON avisos_diario (data_publicacao DESC) WHERE licitacao_id IS NULL;
-- Licitação que veio só de Diário Oficial (gravada antes desta regra): fica fora das listas e alertas.
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS oculta BOOLEAN NOT NULL DEFAULT false;

-- Contador de perguntas de IA por pessoa/tipo/dia (src/ia-limite.js), à prova de "limpar conversa".
CREATE TABLE IF NOT EXISTS ia_perguntas_dia (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tipo       TEXT NOT NULL,
  dia        DATE NOT NULL DEFAULT current_date,
  n          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, tipo, dia)
);

-- Duplicata de diário que não pôde ser removida (a empresa tinha registros nas duas cópias): fica oculta.
ALTER TABLE avisos_diario ADD COLUMN IF NOT EXISTS duplicata_mantida BOOLEAN NOT NULL DEFAULT false;
-- Índices por licitação nas tabelas ligadas a ela (remoção de duplicatas e exclusões em cascata rápidas).
CREATE INDEX IF NOT EXISTS favoritos_licitacao_idx ON favoritos (licitacao_id);
CREATE INDEX IF NOT EXISTS notificacoes_licitacao_idx ON notificacoes (licitacao_id);
CREATE INDEX IF NOT EXISTS processo_etapas_licitacao_idx ON processo_etapas (licitacao_id);
CREATE INDEX IF NOT EXISTS processo_checklist_licitacao_idx ON processo_checklist (licitacao_id);
CREATE INDEX IF NOT EXISTS documentos_licitacao_idx ON documentos (licitacao_id);
CREATE INDEX IF NOT EXISTS questionamentos_licitacao_idx ON questionamentos (licitacao_id);
CREATE INDEX IF NOT EXISTS precos_itens_licitacao_idx ON precos_itens (licitacao_id);
CREATE INDEX IF NOT EXISTS contestacoes_licitacao_idx ON contestacoes (licitacao_id);
CREATE INDEX IF NOT EXISTS irrelevantes_licitacao_idx ON irrelevantes (licitacao_id);
CREATE INDEX IF NOT EXISTS analises_licitacao_idx ON analises (licitacao_id);
CREATE INDEX IF NOT EXISTS palavras_excluidas_autoria_licitacao_idx ON palavras_excluidas_autoria (licitacao_id);
CREATE INDEX IF NOT EXISTS pareceres_ia_licitacao_idx ON pareceres_ia (licitacao_id);

-- API de diagnóstico somente leitura (src/diag.js): registro de cada consulta feita com o DIAG_API_TOKEN.
CREATE TABLE IF NOT EXISTS diag_consultas (
  id         BIGSERIAL PRIMARY KEY,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  rota       TEXT NOT NULL,
  sql        TEXT,
  linhas     INTEGER,
  ms         INTEGER,
  erro       TEXT,
  ip         TEXT
);
CREATE INDEX IF NOT EXISTS diag_consultas_data ON diag_consultas (criado_em DESC);

-- Mapeamento de plataformas via IA (src/mapeamento-ia.js): o administrador pede, a IA descobre como coletar
-- (API pública, busca, listagem) e cria a fonte. Novo tipo de fonte 'api' (conector genérico de API JSON;
-- a regra fontes_tipo_check lá em cima já inclui 'api').
CREATE TABLE IF NOT EXISTS mapeamentos_ia (
  id             SERIAL PRIMARY KEY,
  plataforma     TEXT NOT NULL UNIQUE,
  status         TEXT NOT NULL DEFAULT 'solicitado' CHECK (status IN ('solicitado', 'mapeando', 'mapeada', 'falha')),
  solicitado_por INTEGER REFERENCES users(id) ON DELETE SET NULL,
  solicitado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  iniciado_em    TIMESTAMPTZ,
  concluido_em   TIMESTAMPTZ,
  fonte_id       INTEGER REFERENCES fontes(id) ON DELETE SET NULL,
  resumo         TEXT,
  erro           TEXT,
  passos         JSONB NOT NULL DEFAULT '[]',
  tentativas     INTEGER NOT NULL DEFAULT 0
);

-- Revisão do modelo de acesso de uma fonte pela IA (src/revisao-acesso-ia.js). Disparada sozinha depois de 4 coletas
-- seguidas com erro (no máximo uma por série de falhas: serie_desde = início da primeira coleta da série) ou pelo
-- botão "Revisar acesso com IA". Guarda a configuração de antes e a de depois, para desfazer pela tela de edição.
CREATE TABLE IF NOT EXISTS revisoes_acesso_ia (
  id              SERIAL PRIMARY KEY,
  fonte_id        INTEGER NOT NULL REFERENCES fontes(id) ON DELETE CASCADE,
  serie_desde     TIMESTAMPTZ,
  falhas          INTEGER NOT NULL DEFAULT 0,
  motivo          TEXT,
  status          TEXT NOT NULL DEFAULT 'solicitado' CHECK (status IN ('solicitado', 'revisando', 'corrigida', 'sem_correcao', 'falha')),
  solicitado_por  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  solicitado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
  iniciado_em     TIMESTAMPTZ,
  concluido_em    TIMESTAMPTZ,
  config_anterior JSONB,
  config_nova     JSONB,
  resumo          TEXT,
  erro            TEXT,
  passos          JSONB NOT NULL DEFAULT '[]',
  UNIQUE (fonte_id, serie_desde)
);

-- Plataforma > Base de Dados (src/base-dados.js): opções de limpeza (todas desligadas por padrão) e o registro de cada limpeza.
CREATE TABLE IF NOT EXISTS base_dados_config (
  id                     INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  excluir_editais        BOOLEAN NOT NULL DEFAULT false,
  excluir_avisos         BOOLEAN NOT NULL DEFAULT false,
  excluir_avisos_casados BOOLEAN NOT NULL DEFAULT false,
  carencia_dias          INTEGER NOT NULL DEFAULT 30,
  avisos_dias            INTEGER NOT NULL DEFAULT 60,
  limite_gb              NUMERIC(10,2) NOT NULL DEFAULT 100,
  atualizado_em          TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_por         INTEGER REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO base_dados_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
-- Plataforma > Fontes (src/dispensa-inexig.js): "Não trazer Dispensa e Inexigibilidade". Começa desligada.
CREATE TABLE IF NOT EXISTS coleta_config (
  id                  INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  sem_dispensa_inexig BOOLEAN NOT NULL DEFAULT false,
  atualizado_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_por      INTEGER REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO coleta_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS base_dados_limpezas (
  id             BIGSERIAL PRIMARY KEY,
  inicio         TIMESTAMPTZ NOT NULL DEFAULT now(),
  fim            TIMESTAMPTZ,
  motivo         TEXT NOT NULL,
  opcoes         JSONB,
  editais        INTEGER NOT NULL DEFAULT 0,
  avisos         INTEGER NOT NULL DEFAULT 0,
  avisos_casados INTEGER NOT NULL DEFAULT 0,
  bytes_antes    BIGINT,
  bytes_depois   BIGINT,
  backup         TEXT,
  erro           TEXT
);

-- Diários Oficiais das capitais pelo Querido Diário (texto já extraído do PDF; src/sources/municipios/querido-diario.js).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doc-boa-vista', 'Diário Oficial de Boa Vista (RR)', 'doe', '{"diario": "RR-BOA-VISTA"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=1400100', true),
  ('doc-palmas', 'Diário Oficial de Palmas (TO)', 'doe', '{"diario": "TO-PALMAS"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=1721000', true),
  ('doc-maceio', 'Diário Oficial de Maceió (AL)', 'doe', '{"diario": "AL-MACEIO"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=2704302', true),
  ('doc-rio-de-janeiro', 'Diário Oficial do Rio de Janeiro (capital)', 'doe', '{"diario": "RJ-RIO-DE-JANEIRO"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=3304557', true),
  ('doc-curitiba', 'Diário Oficial de Curitiba (PR)', 'doe', '{"diario": "PR-CURITIBA"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=4106902', true),
  ('doc-florianopolis', 'Diário Oficial de Florianópolis (SC)', 'doe', '{"diario": "SC-FLORIANOPOLIS"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=4205407', true),
  ('doc-campo-grande', 'Diário Oficial de Campo Grande (MS)', 'doe', '{"diario": "MS-CAMPO-GRANDE"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=5002704', true),
  ('doc-goiania', 'Diário Oficial de Goiânia (GO)', 'doe', '{"diario": "GO-GOIANIA"}', 'https://queridodiario.ok.org.br/pesquisa?territory_id=5208707', true)
ON CONFLICT (slug) DO NOTHING;

-- Sondagem leve das fontes a cada 5 min, separada da coleta (src/sondagem.js): mede se o site/API responde
-- e em quanto tempo. Guardada por 15 dias; alimenta o aviso de fonte com problema e a faixa de 24 h em Fontes.
CREATE TABLE IF NOT EXISTS fonte_sondagens (
  id          BIGSERIAL PRIMARY KEY,
  fonte       TEXT NOT NULL,
  componente  TEXT NOT NULL,
  em          TIMESTAMPTZ NOT NULL DEFAULT now(),
  status      TEXT NOT NULL,           -- ok | lento | fora | erro
  http        INTEGER,
  ms          INTEGER,
  erro        TEXT
);
CREATE INDEX IF NOT EXISTS fonte_sondagens_idx ON fonte_sondagens (fonte, componente, em DESC);
CREATE INDEX IF NOT EXISTS fonte_sondagens_em_idx ON fonte_sondagens (em);

-- Comunicados oficiais do PNCP e do Portal de Compras (indisponibilidades programadas, instabilidades,
-- mudanças técnicas), lidos algumas vezes por dia (src/comunicados.js) e mostrados no aviso da fonte.
CREATE TABLE IF NOT EXISTS comunicados_oficiais (
  id            SERIAL PRIMARY KEY,
  orgao         TEXT NOT NULL,          -- pncp | compras
  numero        TEXT,
  titulo        TEXT NOT NULL,
  url           TEXT NOT NULL UNIQUE,
  publicado_em  TIMESTAMPTZ,
  texto         TEXT,
  categoria     TEXT,                   -- indisponibilidade | tecnica | outro
  datas         DATE[] NOT NULL DEFAULT '{}',
  lido_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
  detalhe_em    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS comunicados_oficiais_pub_idx ON comunicados_oficiais (publicado_em DESC);
-- Diários Oficiais estaduais, lote 2: DF (DODF, vale para Brasília), RS e SC (PDF da edição, lido por src/sources/diario-pdf.js).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-df', 'Diário Oficial do Distrito Federal (DODF)', 'doe', '{"uf": "DF"}', 'https://dodf.df.gov.br', true),
  ('doe-rs', 'Diário Oficial do Estado do Rio Grande do Sul', 'doe', '{"uf": "RS"}', 'https://www.diariooficial.rs.gov.br', true),
  ('doe-sc', 'Diário Oficial do Estado de Santa Catarina', 'doe', '{"uf": "SC"}', 'https://portal.doe.sea.sc.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais estaduais, lote 3: PR, ES, AM e MT (plataforma IONews) e AC (busca por data).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-pr', 'Diário Oficial do Estado do Paraná', 'doe', '{"uf": "PR"}', 'https://www.dioe.pr.gov.br', true),
  ('doe-es', 'Diário Oficial do Estado do Espírito Santo', 'doe', '{"uf": "ES"}', 'https://ioes.dio.es.gov.br', true),
  ('doe-am', 'Diário Oficial do Estado do Amazonas', 'doe', '{"uf": "AM"}', 'https://diario.imprensaoficial.am.gov.br', true),
  ('doe-mt', 'Diário Oficial do Estado de Mato Grosso', 'doe', '{"uf": "MT"}', 'https://www.iomat.mt.gov.br', true),
  ('doe-ac', 'Diário Oficial do Estado do Acre', 'doe', '{"uf": "AC"}', 'https://diario.ac.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diário Oficial de Minas Gerais (Jornal Minas Gerais, caderno "Diário do Executivo").
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-mg', 'Diário Oficial de Minas Gerais', 'doe', '{"uf": "MG"}', 'https://www.jornalminasgerais.mg.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais do RJ (IOERJ, Parte I - Poder Executivo), BA (EGBA, IONews) e PA (IOEPA, PDF do dia).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-rj', 'Diário Oficial do Estado do Rio de Janeiro', 'doe', '{"uf": "RJ"}', 'https://www.ioerj.com.br', true),
  ('doe-ba', 'Diário Oficial do Estado da Bahia', 'doe', '{"uf": "BA"}', 'https://dool.egba.ba.gov.br', true),
  ('doe-pa', 'Diário Oficial do Estado do Pará', 'doe', '{"uf": "PA"}', 'http://www.ioepa.com.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais de PE (CEPE, Poder Executivo) e CE (Casa Civil, cadernos pelo proxy do portal).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-pe', 'Diário Oficial do Estado de Pernambuco', 'doe', '{"uf": "PE"}', 'https://diariooficial.cepe.com.br', true),
  ('doe-ce', 'Diário Oficial do Estado do Ceará', 'doe', '{"uf": "CE"}', 'https://www.ce.gov.br/diario-oficial/', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais da PB (A União, PDFs do Plone) e do RN (PDF do dia, normal e extra).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-pb', 'Diário Oficial do Estado da Paraíba', 'doe', '{"uf": "PB"}', 'https://auniao.pb.gov.br/doe', true),
  ('doe-rn', 'Diário Oficial do Estado do Rio Grande do Norte', 'doe', '{"uf": "RN"}', 'https://www.diariooficial.rn.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais de AL (API de edições) e MA (cadernos Executivo e Extra Executivo).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-al', 'Diário Oficial do Estado de Alagoas', 'doe', '{"uf": "AL"}', 'https://diario.imprensaoficial.al.gov.br', true),
  ('doe-ma', 'Diário Oficial do Estado do Maranhão', 'doe', '{"uf": "MA"}', 'https://www.diariooficial.ma.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários Oficiais de TO, RO e RR (PDF do dia achado na página de edições).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-to', 'Diário Oficial do Estado do Tocantins', 'doe', '{"uf": "TO"}', 'https://diariooficial.to.gov.br', true),
  ('doe-ro', 'Diário Oficial do Estado de Rondônia', 'doe', '{"uf": "RO"}', 'https://diof.ro.gov.br', true),
  ('doe-rr', 'Diário Oficial do Estado de Roraima', 'doe', '{"uf": "RR"}', 'https://www.imprensaoficial.rr.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Diário Oficial do AP (IONews) e diários das capitais por fonte direta (lote 9).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doe-ap', 'Diário Oficial do Estado do Amapá', 'doe', '{"uf": "AP"}', 'https://diofe.portal.ap.gov.br', true),
  ('doc-belo-horizonte', 'Diário Oficial do Município de Belo Horizonte', 'doe', '{"diario": "MG-BELO-HORIZONTE"}', 'https://dom-web.pbh.gov.br', true),
  ('doc-salvador', 'Diário Oficial do Município de Salvador', 'doe', '{"diario": "BA-SALVADOR"}', 'https://dom.salvador.ba.gov.br', true),
  ('doc-porto-alegre', 'Diário Oficial de Porto Alegre', 'doe', '{"diario": "RS-PORTO-ALEGRE"}', 'https://dopa.portoalegre.rs.gov.br', true),
  ('doc-fortaleza', 'Diário Oficial do Município de Fortaleza', 'doe', '{"diario": "CE-FORTALEZA"}', 'https://diariooficial.fortaleza.ce.gov.br', true),
  ('doc-recife', 'Diário Oficial do Recife', 'doe', '{"diario": "PE-RECIFE"}', 'https://diariooficial.recife.pe.gov.br', true),
  ('doc-manaus', 'Diário Oficial do Município de Manaus', 'doe', '{"diario": "AM-MANAUS"}', 'https://dom.manaus.am.gov.br', true),
  ('doc-cuiaba', 'Gazeta Municipal de Cuiabá', 'doe', '{"diario": "MT-CUIABA"}', 'https://gazetamunicipal.cuiaba.mt.gov.br', true),
  ('doc-joao-pessoa', 'Diário Oficial de João Pessoa', 'doe', '{"diario": "PB-JOAO-PESSOA"}', 'https://www.joaopessoa.pb.gov.br/doe-jp/', true)
ON CONFLICT (slug) DO NOTHING;

-- Diários de Teresina (tabela de PDFs) e São Luís (texto da edição pela API) (lote 10).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('doc-teresina', 'Diário Oficial do Município de Teresina', 'doe', '{"diario": "PI-TERESINA"}', 'https://dom.pmt.pi.gov.br', true),
  ('doc-sao-luis', 'Diário Oficial Eletrônico de São Luís', 'doe', '{"diario": "MA-SAO-LUIS"}', 'https://diariooficial.saoluis.ma.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Portal de compras próprio feito na Licitar Digital (tipo 'licitar', src/sources/licitar.js). Primeiro: a Cemig,
-- que compra pelo "Portal de Compras - Cemig" (Lei 13.303 + RILC) e não publica no PNCP. O tipo entra na regra
-- fontes_tipo_check lá em cima (precisa estar lá: ela é recriada a cada migrate e confere as fontes já gravadas).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('cemig', 'Portal de Compras da Cemig', 'licitar', '{"api": "https://api-manager-compras.cemig.com.br", "site": "https://app2-compras.cemig.com.br", "arquivos": "https://arquivos-compras.cemig.com.br", "plataforma": "cemig", "uf": "MG", "municipio": "Belo Horizonte", "codigo_ibge": "3106200", "esfera": "Estadual", "cnpjs": {"Cia Energética de Minas Gerais": "17155730000164", "Cemig Distribuição S/A": "06981180000116", "Cemig Geração e Transm S/A": "06981176000158"}}', 'https://app2-compras.cemig.com.br/pesquisa', true)
ON CONFLICT (slug) DO NOTHING;

-- Licitações CAIXA (tipo 'caixa', src/sources/caixa.js). A Caixa só publica dispensas e inexigibilidades no PNCP; os
-- pregões ficam no portal próprio, que barra robôs. Exceção pedida pelo Roberto (2026-12-03): os avisos da Caixa no
-- DOU viram licitação desta fonte; o Termo de Referência é enviado pelo usuário depois de acompanhar o edital.
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('caixa', 'Licitações CAIXA', 'caixa', '{"dias": 45}', 'https://www.licitacoes.caixa.gov.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Arquivos do edital enviados pelo usuário (ex.: TR das licitações da Caixa): "Baixar de novo" não apaga.
ALTER TABLE licitacao_arquivos ADD COLUMN IF NOT EXISTS enviado_por INTEGER;

-- Estatais que disputam na plataforma geral da Licitar Digital e ficam fora do PNCP (Gasmig e Codemge, dez/2026).
-- Mesmo conector da Cemig (tipo 'licitar'), filtrando MG e só os órgãos listados: o resto da plataforma são
-- prefeituras que já vêm pelo PNCP. Alerta de "sem itens" só depois de 30 dias (as duas publicam pouco).
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('licitardigital-estatais', 'Licitar Digital - estatais de MG (Gasmig e Codemge)', 'licitar', '{"api": "https://manager-api.licitardigital.com.br", "site": "https://app2.licitardigital.com.br", "filtro": {"state": "MG"}, "orgaos": ["gasmig", "gas de minas", "codemge"], "uf": "MG", "esfera": "Estadual", "paginas_abertas": 40, "paginas_recentes": 10, "alerta_horas": 720, "nome_plataforma": "Licitar Digital"}', 'https://app2.licitardigital.com.br/pesquisa', true)
ON CONFLICT (slug) DO NOTHING;

-- Erros da API da Anthropic (assistente, catálogo, mapeamento, revisão de acesso...): o texto real do erro fica
-- aqui para diagnosticar pela API /diag, já que o usuário só vê uma mensagem simples. Sem dados do usuário.
CREATE TABLE IF NOT EXISTS ia_erros (
  id         SERIAL PRIMARY KEY,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  origem     TEXT,
  modelo     TEXT,
  status     INTEGER,
  tipo       TEXT,
  mensagem   TEXT,
  request_id TEXT
);
CREATE INDEX IF NOT EXISTS ia_erros_quando ON ia_erros (criado_em DESC);

-- Canal do Fornecedor Sebrae (tipo 'sebrae', src/sources/sebrae.js): licitações em andamento de todos os Sebrae
-- (Sistema S, fora da obrigação do PNCP; dez/2026: ~290 em andamento, quase nenhuma na base). Os que também estão no
-- PNCP/Compras.gov.br são pulados. Rede Empresas (tipo 'paradigma', src/sources/paradigma.js): portal WBC da Paradigma
-- onde compram Sesc/Senac do Acre, Defensoria de PE e FAMESP (os Sebrae de lá já vêm pela fonte do Sebrae). Só abre
-- por IP do Brasil. Os dois tipos entram na regra fontes_tipo_check lá em cima.
INSERT INTO fontes (slug, nome, tipo, config, site, ativo) VALUES
  ('sebrae', 'Canal do Fornecedor Sebrae', 'sebrae', '{"pular_duplicados": true, "alerta_horas": 168}', 'https://www.scf3.sebrae.com.br/PortalCf/Licitacoes', true),
  ('redeempresas', 'Rede Empresas (Paradigma)', 'paradigma', '{"site": "https://www.redeempresas.com.br", "nome_plataforma": "Rede Empresas", "proxy_br": true, "paginas": 6, "dias": 120, "ignorar": ["sebrae", "servico de apoio as micro"], "ufs": {"acre": "AC", "pernambuco": "PE", "famesp": "SP", "fundacao para o desenvolvimento medico": "SP"}, "alerta_horas": 336}', 'https://www.redeempresas.com.br', true)
ON CONFLICT (slug) DO NOTHING;

-- Time de Licitação: agentes de IA de cada empresa (job description editável, pessoa parceira, ativo/pausado).
-- A definição padrão de cada agente fica em src/time-licitacao.js; a linha só existe quando a empresa mudou algo.
CREATE TABLE IF NOT EXISTS agentes_time (
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  codigo        TEXT NOT NULL,                 -- alana | machado | precificador | juridico | vinicius
  nome          TEXT,
  cargo         TEXT,
  missao        TEXT,
  regras        TEXT,
  gatilhos      TEXT[],
  ativo         BOOLEAN NOT NULL DEFAULT true,
  parceiro_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  parceiro_gestor_bid BOOLEAN,                 -- true = Gestor do Bid de cada edital (padrão do Precificador)
  parceiro_definido BOOLEAN NOT NULL DEFAULT false, -- a pessoa parceira já foi escolhida (mesmo que em branco)
  versao        INTEGER NOT NULL DEFAULT 1,
  alterado_por  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  alterado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, codigo)
);
CREATE TABLE IF NOT EXISTS agentes_time_historico (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  codigo        TEXT NOT NULL,
  acao          TEXT NOT NULL,                 -- job | padrao | ativado | pausado | parceiro
  detalhe       TEXT,
  versao        INTEGER,
  copia         JSONB,                         -- job description salvo nesta versão
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_nome     TEXT,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentes_time_historico_ag ON agentes_time_historico (company_id, codigo, criado_em DESC);
-- Time de Licitação, etapa 2 (Agente Alana): pareceres feitos sozinhos para editais filtrados no Perfil.
ALTER TABLE agentes_time ADD COLUMN IF NOT EXISTS config JSONB NOT NULL DEFAULT '{}';
ALTER TABLE agentes_time ADD COLUMN IF NOT EXISTS aviso_em TIMESTAMPTZ;   -- último e-mail de resumo à pessoa parceira
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS origem TEXT NOT NULL DEFAULT 'manual'; -- manual | alana
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS revisao TEXT;           -- aguardando | aprovado | descartado (pareceres da Alana)
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS revisao_nota TEXT;
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS revisado_por INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS revisado_em TIMESTAMPTZ;
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS faltando TEXT[] NOT NULL DEFAULT '{}'; -- Alana: Edital/TR que não baixaram (pede envio à pessoa parceira)
ALTER TABLE pareceres_ia ADD COLUMN IF NOT EXISTS docs_avisado_em TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS pareceres_ia_origem ON pareceres_ia (company_id, origem, criado_em DESC);

-- Time de Licitação, Agente Vinicius: cofre da documentação padrão de edital, por CNPJ (ver src/agente-vinicius.js).
-- Uma versão nova de um documento arquiva a anterior (ativo = false); nada é apagado.
CREATE TABLE IF NOT EXISTS documentos_empresa (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id        INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  tipo           TEXT NOT NULL,
  titulo         TEXT,
  validade       DATE,
  nome_arquivo   TEXT NOT NULL,
  mime           TEXT,
  tamanho        INTEGER,
  conteudo       BYTEA NOT NULL,
  ativo          BOOLEAN NOT NULL DEFAULT true,
  enviado_por    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documentos_empresa_cnpj ON documentos_empresa (company_id, cnpj_id, tipo) WHERE ativo;
-- Quem cuida de cada tipo de documento (recebe os pedidos do Vinicius); sem linha = pessoa parceira do Vinicius.
CREATE TABLE IF NOT EXISTS documentos_responsaveis (
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  tipo           TEXT NOT NULL,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (company_id, tipo)
);
-- Pedidos de documento feitos pelo Vinicius (para não repetir o mesmo pedido todo dia).
CREATE TABLE IF NOT EXISTS documentos_pedidos (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id        INTEGER REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  tipo           TEXT NOT NULL,
  licitacao_id   BIGINT,
  motivo         TEXT NOT NULL,          -- faltando | vencido | vencendo
  para_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  pedido_por     INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = automático (Vinicius)
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documentos_pedidos_emp ON documentos_pedidos (company_id, criado_em DESC);
ALTER TABLE agentes_time ADD COLUMN IF NOT EXISTS rotina_em TIMESTAMPTZ;  -- última rotina diária do agente

-- Time de Licitação, Agente Machado: revisão de riscos, estratégia de preço e fragilidades da documentação.
CREATE TABLE IF NOT EXISTS revisoes_machado (
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'gerando' CHECK (status IN ('gerando', 'pronto', 'erro')),
  conteudo       JSONB,
  erro           TEXT,
  modelo         TEXT,
  pedido_ajuste  TEXT,                    -- o que a pessoa parceira pediu para ajustar (vai para a próxima versão)
  revisao        TEXT NOT NULL DEFAULT 'aguardando', -- aguardando | aprovado | ajustar
  revisao_nota   TEXT,
  revisado_por   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  revisado_em    TIMESTAMPTZ,
  versao         INTEGER NOT NULL DEFAULT 1,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, licitacao_id)
);

-- Time de Licitação, Agente Precificador: planilha de preços e proposta comercial em rascunho (Gestor do Bid aprova).
CREATE TABLE IF NOT EXISTS propostas_precificador (
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'gerando' CHECK (status IN ('gerando', 'pronto', 'erro')),
  conteudo       JSONB,
  erro           TEXT,
  modelo         TEXT,
  pedido_ajuste  TEXT,
  revisao        TEXT NOT NULL DEFAULT 'aguardando', -- aguardando | aprovado
  revisao_nota   TEXT,
  revisado_por   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  revisado_em    TIMESTAMPTZ,
  aplicado_em    TIMESTAMPTZ,              -- quando os preços foram levados para a etapa Precificação do fluxo
  versao         INTEGER NOT NULL DEFAULT 1,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, licitacao_id)
);

-- Agente Jurídico (Time de Licitação): minutas de impugnação, esclarecimento, defesa, contrarrazões e recurso.
-- Uma minuta por edital e tipo; pedir de novo gera nova versão. O arquivo enviado (ata, proposta do concorrente,
-- decisão do pregoeiro) fica junto para a IA ler. Nada é enviado ao órgão: a pessoa parceira (ou o admin) aprova.
CREATE TABLE IF NOT EXISTS minutas_juridico (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  tipo           TEXT NOT NULL CHECK (tipo IN ('impugnacao', 'esclarecimento', 'defesa', 'contrarrazoes', 'recurso')),
  origem         TEXT NOT NULL DEFAULT 'pedido',   -- pedido | resultado (gerada sozinha quando o edital vira "ganhou")
  status         TEXT NOT NULL DEFAULT 'gerando' CHECK (status IN ('gerando', 'pronto', 'erro')),
  contexto       TEXT,
  arquivo_nome   TEXT,
  arquivo        BYTEA,
  conteudo       JSONB,
  erro           TEXT,
  modelo         TEXT,
  pedido_ajuste  TEXT,
  revisao        TEXT NOT NULL DEFAULT 'aguardando', -- aguardando | aprovado
  revisao_nota   TEXT,
  revisado_por   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  revisado_em    TIMESTAMPTZ,
  versao         INTEGER NOT NULL DEFAULT 1,
  pedido_por     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, licitacao_id, tipo)
);

-- Agentes começam PAUSADOS (Roberto, 2026-12-04). Quem nunca foi ativado de propósito fica pausado.
ALTER TABLE agentes_time ALTER COLUMN ativo SET DEFAULT false;
-- (Os agentes que já existiam foram pausados uma vez pela migração 2026-12-04-agentes-pausados, em src/migracoes.js.)

-- Avatar de pessoa escolhido para cada agente (src/avatares.js; vazio = só o ícone). Aprovado pelo Roberto em 2026-12-04.
ALTER TABLE agentes_time ADD COLUMN IF NOT EXISTS avatar TEXT;


-- Chat com cada agente do Time de Licitação (cartão em /time). Uma conversa por pessoa e agente.
CREATE TABLE IF NOT EXISTS agentes_chat (
  id          SERIAL PRIMARY KEY,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  codigo      TEXT NOT NULL,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = conversa limpa pela pessoa
  papel       TEXT NOT NULL CHECK (papel IN ('pessoa', 'agente')),
  texto       TEXT NOT NULL,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentes_chat_idx ON agentes_chat (company_id, codigo, user_id, id);
-- Plataforma > Aparência (src/marca.js): logo do tema claro e do tema escuro. Sem logo, o topo mostra a marca em texto;
-- com um só, ele vale para os dois temas.
CREATE TABLE IF NOT EXISTS marca_config (
  id                INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  logo_claro        BYTEA,
  logo_claro_tipo   TEXT,
  logo_escuro       BYTEA,
  logo_escuro_tipo  TEXT,
  atualizado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_por    INTEGER REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO marca_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Sala do Time (pedido do Roberto, 2026-12-07): uma conversa por pessoa com o time inteiro. O Gerente do Bid
-- recebe e passa a palavra ao agente certo; `agente` = quem respondeu (codigo do agente).
CREATE TABLE IF NOT EXISTS sala_time (
  id          SERIAL PRIMARY KEY,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = conversa limpa pela pessoa
  papel       TEXT NOT NULL CHECK (papel IN ('pessoa', 'agente')),
  agente      TEXT,
  texto       TEXT NOT NULL,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sala_time_idx ON sala_time (company_id, user_id, id);

-- Ações pedidas na Sala do Time: a IA só propõe; a pessoa confirma (ou cancela) e a ação roda em nome dela.
CREATE TABLE IF NOT EXISTS sala_time_acoes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  mensagem_id   INTEGER REFERENCES sala_time(id) ON DELETE SET NULL,
  agente        TEXT NOT NULL,
  tipo          TEXT NOT NULL,
  licitacao_id  BIGINT REFERENCES licitacoes(id) ON DELETE CASCADE,
  parametros    JSONB NOT NULL DEFAULT '{}',
  resumo        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'feita', 'cancelada', 'erro')),
  resultado     TEXT,
  link          TEXT,
  decidido_por  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decidido_em   TIMESTAMPTZ,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sala_time_acoes_idx ON sala_time_acoes (company_id, user_id, status);

-- Filtro por significado (etapas 1 e 2, dez/2026; src/semantica.js). Sem extensão do PostgreSQL: o vetor fica em BYTEA
-- (512 números float32) e a comparação é feita no Node. Vetores do texto de cada edital, gerados pela Voyage AI
-- (secret VOYAGE_API_KEY); seq aumenta a cada vetor novo ou refeito, para pontuar só o que mudou.
CREATE TABLE IF NOT EXISTS licitacoes_vetor (
  licitacao_id  BIGINT PRIMARY KEY REFERENCES licitacoes(id) ON DELETE CASCADE,
  seq           BIGSERIAL,
  modelo        TEXT NOT NULL,
  vetor         BYTEA NOT NULL,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS licitacoes_vetor_seq ON licitacoes_vetor (seq);
-- Hash do texto que gerou o vetor (modelo|dimensão|texto): refaz o vetor só quando o texto muda, não a cada
-- updated_at. NULL nos vetores antigos (serão refeitos uma vez quando o edital for selecionado de novo).
ALTER TABLE licitacoes_vetor ADD COLUMN IF NOT EXISTS texto_hash TEXT;
-- Vetores de textos curtos usados como referência (itens confirmados do catálogo, casos de sucesso, comentários
-- de "sem relevância"), pela impressão digital do texto.
CREATE TABLE IF NOT EXISTS textos_vetor (
  hash          TEXT PRIMARY KEY,
  modelo        TEXT NOT NULL,
  vetor         BYTEA NOT NULL,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Editais que o significado aponta como parecidos com o que o CNPJ acompanha (e não com o que marcou sem relevância).
-- Sinal à parte: não muda a nota do Perfil, só leva o edital para "A verificar" quando o Perfil não o achou.
CREATE TABLE IF NOT EXISTS aderencias_semantica (
  licitacao_id  BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  cnpj_id       INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  semelhanca    REAL NOT NULL,
  contraria     REAL,
  parecido      TEXT,
  calculado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (licitacao_id, cnpj_id)
);
CREATE INDEX IF NOT EXISTS aderencias_semantica_company ON aderencias_semantica (company_id);
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS semantica_assinatura TEXT;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS semantica_ate BIGINT NOT NULL DEFAULT 0;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS semantica_calibracao JSONB;
ALTER TABLE empresa_cnpjs ADD COLUMN IF NOT EXISTS semantica_em TIMESTAMPTZ;

-- Desempenho (20/12/2026): casar aviso de Diário Oficial com o edital (diarios.procurar) lia a tabela licitacoes
-- inteira para cada aviso (~0,4 s; até 3000 avisos por coleta). Com estes dois índices, as três formas de achar
-- o edital (processo, número/ano e palavras do objeto) usam índice.
CREATE INDEX IF NOT EXISTS licitacoes_processo_digitos_idx ON licitacoes ((regexp_replace(coalesce(processo, ''), '\D', '', 'g')));
-- Números "N/ANO" do campo número (sem zeros à esquerda), todos os pares: "PE 0366/26/2026" -> {366/26, 26/2026}.
-- Coluna comum, preenchida pelo app (numerosAno em src/diarios.js, na coleta e numa migração de dados). Não usar
-- função própria em índice: o Publish do Replit copia índices do banco de desenvolvimento para a produção, mas
-- não as funções, e a publicação falhou com "function licitaok_numeros_ano(text) does not exist" (20/12/2026).
-- As duas linhas DROP tiram do banco de desenvolvimento o índice e a função criados pela versão anterior.
DROP INDEX IF EXISTS licitacoes_numeros_ano_idx;
DROP FUNCTION IF EXISTS licitaok_numeros_ano(text);
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS numeros_ano TEXT[];
CREATE INDEX IF NOT EXISTS licitacoes_numeros_ano_gin ON licitacoes USING GIN (numeros_ano);

-- Monitor de desempenho por componente (Plataforma > Desempenho, src/componentes.js): uma linha por componente,
-- item e quarto de hora. f0..f15 = quantas medidas caíram em cada faixa de tempo (FAIXAS em src/componentes.js).
-- Guarda 35 dias; não tem dados de usuários (só nomes de rota, tabela e atividade).
CREATE TABLE IF NOT EXISTS desempenho_componentes (
  em          TIMESTAMPTZ NOT NULL,
  componente  TEXT NOT NULL,
  item        TEXT NOT NULL,
  n           INTEGER NOT NULL DEFAULT 0,
  erros       INTEGER NOT NULL DEFAULT 0,
  soma_ms     DOUBLE PRECISION NOT NULL DEFAULT 0,
  max_ms      DOUBLE PRECISION NOT NULL DEFAULT 0,
  f0 INTEGER NOT NULL DEFAULT 0, f1 INTEGER NOT NULL DEFAULT 0, f2 INTEGER NOT NULL DEFAULT 0, f3 INTEGER NOT NULL DEFAULT 0,
  f4 INTEGER NOT NULL DEFAULT 0, f5 INTEGER NOT NULL DEFAULT 0, f6 INTEGER NOT NULL DEFAULT 0, f7 INTEGER NOT NULL DEFAULT 0,
  f8 INTEGER NOT NULL DEFAULT 0, f9 INTEGER NOT NULL DEFAULT 0, f10 INTEGER NOT NULL DEFAULT 0, f11 INTEGER NOT NULL DEFAULT 0,
  f12 INTEGER NOT NULL DEFAULT 0, f13 INTEGER NOT NULL DEFAULT 0, f14 INTEGER NOT NULL DEFAULT 0, f15 INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (em, componente, item)
);
-- Sinais vitais do Node.js, um registro por minuto e processo (site ou coleta), por 35 dias (src/vitais.js).
CREATE TABLE IF NOT EXISTS desempenho_minutos (
  em            TIMESTAMPTZ NOT NULL DEFAULT now(),
  processo      TEXT NOT NULL,
  requisicoes   INTEGER NOT NULL DEFAULT 0,
  erros_5xx     INTEGER NOT NULL DEFAULT 0,
  latencia_p95  REAL,
  atraso_p99    REAL,
  atraso_max    REAL,
  cpu_pct       REAL,          -- do processo, sobre todos os núcleos
  thread_pct    REAL,          -- ocupação da thread principal
  rss_mb        INTEGER,
  heap_mb       INTEGER,
  gc_ms         REAL,
  gc_max_ms     REAL
);
CREATE INDEX IF NOT EXISTS desempenho_minutos_em_idx ON desempenho_minutos (em);
-- Alertas de desempenho: fim vazio = ainda acontecendo.
CREATE TABLE IF NOT EXISTS desempenho_alertas (
  id       BIGSERIAL PRIMARY KEY,
  tipo     TEXT NOT NULL,
  nivel    TEXT NOT NULL,      -- atencao | critico
  detalhe  TEXT NOT NULL,
  inicio   TIMESTAMPTZ NOT NULL DEFAULT now(),
  fim      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS desempenho_alertas_inicio_idx ON desempenho_alertas (inicio DESC);
CREATE TABLE IF NOT EXISTS desempenho_config (
  id              INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  alerta_email    BOOLEAN NOT NULL DEFAULT false,
  atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_por  INTEGER REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO desempenho_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
-- Saúde do Postgres, um registro por minuto, por 35 dias (src/postgres-saude.js). Contadores = diferença no minuto.
CREATE TABLE IF NOT EXISTS desempenho_postgres (
  em            TIMESTAMPTZ NOT NULL DEFAULT now(),
  conexoes      INTEGER,
  maximo        INTEGER,
  ativas        INTEGER,
  esperando     INTEGER,        -- consultas esperando uma trava
  mais_longa_s  REAL,
  transacoes    DOUBLE PRECISION,
  desfeitas     DOUBLE PRECISION,
  blocos_cache  DOUBLE PRECISION,
  blocos_disco  DOUBLE PRECISION,
  deadlocks     DOUBLE PRECISION,
  temp_bytes    DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS desempenho_postgres_em_idx ON desempenho_postgres (em);

-- Revisão de segurança (dez/2026).
-- Cadastro novo só entra depois de confirmar o e-mail (src/confirmarEmail.js). Quem já existia continua confirmado.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_confirmado BOOLEAN NOT NULL DEFAULT true;
-- Validade da senha temporária enviada pelo administrador (vazio = sem prazo, contas de antes desta regra).
ALTER TABLE users ADD COLUMN IF NOT EXISTS senha_temporaria_ate TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS email_confirmacoes (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expira_em  TIMESTAMPTZ NOT NULL,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_confirmacoes_user_idx ON email_confirmacoes (user_id);
-- Empresa que enviou o arquivo do edital: só ela vê e remove (os baixados da fonte são públicos e continuam de todos).
ALTER TABLE licitacao_arquivos ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS licitacao_arquivos_company_idx ON licitacao_arquivos (company_id) WHERE company_id IS NOT NULL;

-- Edital republicado (src/situacao-edital.js): o órgão publicou outro com o mesmo processo e objeto (21/12/2026).
-- Sem chave estrangeira de propósito: a limpeza da base (Base de Dados) apaga editais antigos sem tocar nesta coluna.
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS republicada_por BIGINT;
-- Última conferência da situação do edital no PNCP (src/situacao-edital.js, conferirRelevantes).
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS situacao_conferida_em TIMESTAMPTZ;

-- Edições de diário já lidas (src/sources/edicoes-lidas.js), para não reler o mesmo PDF a cada coleta (22/12/2026).
CREATE TABLE IF NOT EXISTS diario_edicoes (
  fonte        TEXT NOT NULL,
  chave        TEXT NOT NULL,          -- dia + endereço da edição (hash)
  dia          DATE NOT NULL,
  digital      TEXT NOT NULL,          -- SHA-256 do arquivo
  avisos       INTEGER NOT NULL DEFAULT 0,
  lida_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  conferida_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (fonte, chave)
);
-- Tempo por minuto em que a hospedagem segurou o processador do app (src/cgroup.js).
ALTER TABLE desempenho_minutos ADD COLUMN IF NOT EXISTS contido_ms REAL;

-- Decisões da aba "Fiquei na dúvida" (src/duvida.js): deslizar para a esquerda = 'desconsiderar', para a direita =
-- 'avaliar'. Uma linha por CNPJ que apontava o edital. aprendido_em: quando a marcação entrou num grupo de 5 que
-- ensinou a pontuação daquele CNPJ (nulo = ainda contando) (22/12/2026).
CREATE TABLE IF NOT EXISTS duvida_decisoes (
  id           SERIAL PRIMARY KEY,
  company_id   INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  cnpj_id      INTEGER NOT NULL REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  licitacao_id BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decisao      TEXT NOT NULL CHECK (decisao IN ('desconsiderar', 'avaliar')),
  aprendido_em TIMESTAMPTZ,
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (cnpj_id, licitacao_id)
);
CREATE INDEX IF NOT EXISTS duvida_decisoes_empresa_idx ON duvida_decisoes (company_id, licitacao_id);
CREATE INDEX IF NOT EXISTS duvida_decisoes_licitacao_idx ON duvida_decisoes (licitacao_id);

-- Dispensa eletrônica já calculada (src/dispensa-eletronica.js); vazio = calcular na consulta. (22/12/2026)
ALTER TABLE licitacoes ADD COLUMN IF NOT EXISTS dispensa_eletronica BOOLEAN;
CREATE INDEX IF NOT EXISTS licitacoes_dispensa_pendente_idx ON licitacoes (id) WHERE modalidade_id = 8 AND dispensa_eletronica IS NULL;
-- Busca pelo nome do órgão e pelo número do PNCP sem ler a tabela inteira (src/busca.js usa estas mesmas expressões).
CREATE INDEX IF NOT EXISTS licitacoes_orgao_palavras_idx ON licitacoes USING GIN (to_tsvector('simple',
  regexp_replace(translate(lower(coalesce(orgao_nome, '')), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'), '[^a-z0-9]+', ' ', 'g')));
CREATE INDEX IF NOT EXISTS licitacoes_numero_pncp_idx ON licitacoes (numero_controle_pncp);

-- Verificação em duas etapas, opcional por usuário (src/duas-etapas.js). (22/12/2026)
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_segredo TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_desde TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_ultimo BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_reserva_hash TEXT[] NOT NULL DEFAULT '{}';

-- A pós-coleta pergunta a toda hora "o que mudou desde a última rodada?" (republicados, notas). Sem este índice cada
-- pergunta lia a tabela licitacoes inteira (270 MB) e tirava do cache o que as telas usam (24/12/2026).
CREATE INDEX IF NOT EXISTS licitacoes_updated_idx ON licitacoes (updated_at);

-- Gestão de documentos (menu Documentos): certidões e atestados ficam na mesma tabela do cofre do Vinicius, para o
-- checklist de cada edital, o Machado e a Alana enxergarem os mesmos documentos. Cadastro sem arquivo: tamanho 0. (24/12/2026)
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS descricao TEXT;
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS emissao_automatica BOOLEAN NOT NULL DEFAULT false; -- true = não pede renovação
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS renovacao_pedida_em TIMESTAMPTZ;
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS renovacao_pedida_para TEXT;
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS cliente TEXT;      -- atestados
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS objeto TEXT;       -- atestados
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS emitido_em DATE;   -- atestados
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS termos TEXT[] NOT NULL DEFAULT '{}'; -- atestados: o que ele comprova
-- Quem emite as certidões na empresa (pode não ser usuário do LicitaOK) e com quantos dias de antecedência avisar.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS certidoes_dias_antes INTEGER NOT NULL DEFAULT 15;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS certidoes_responsavel_nome TEXT;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS certidoes_responsavel_email TEXT;
-- Conferência da IA: os atestados do CNPJ atendem às exigências técnicas do edital? (src/atestados.js)
CREATE TABLE IF NOT EXISTS atestados_verificacoes (
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  licitacao_id   BIGINT NOT NULL REFERENCES licitacoes(id) ON DELETE CASCADE,
  cnpj_id        INTEGER REFERENCES empresa_cnpjs(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'gerando' CHECK (status IN ('gerando', 'pronto', 'erro')),
  conteudo       JSONB,
  erro           TEXT,
  atestados      TEXT,          -- retrato dos atestados conferidos (avisa quando mudaram)
  modelo         TEXT,
  solicitado_por INTEGER REFERENCES users(id) ON DELETE SET NULL,
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, licitacao_id)
);

-- Leitura do atestado pela IA (serviços prestados -> Catálogo Inteligente; cliente, objeto e emissão em branco). (25/12/2026)
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS leitura_status TEXT;       -- lendo | lido | erro (vazio = nunca lido)
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS leitura_desde TIMESTAMPTZ;
ALTER TABLE documentos_empresa ADD COLUMN IF NOT EXISTS leitura_msg TEXT;

-- Layout do app escolhido por cada usuário, separado para computador e celular (src/layout.js). NULL = padrão. (25/12/2026)
ALTER TABLE users ADD COLUMN IF NOT EXISTS layout JSONB;

-- Entrar com Google, Apple e LinkedIn (src/login-social.js). sub = identificador fixo da pessoa no provedor. (26/12/2026)
CREATE TABLE IF NOT EXISTS login_social (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provedor   TEXT NOT NULL,
  sub        TEXT NOT NULL,
  email      TEXT,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ultimo_uso TIMESTAMPTZ,
  UNIQUE (provedor, sub)
);
CREATE INDEX IF NOT EXISTS login_social_user_idx ON login_social (user_id);
-- true = a pessoa só entra pelo provedor; password_hash guarda uma senha aleatória que ninguém conhece.
ALTER TABLE users ADD COLUMN IF NOT EXISTS sem_senha BOOLEAN NOT NULL DEFAULT false;
