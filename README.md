# LicitaOK

> Antigo nome: licitahoje. O banco de dados de produção, os secrets e as tabelas não mudaram (não dependem do nome do app).

Portal **multiempresa** de busca de licitações públicas. Ele reúne editais de várias fontes e dá a cada edital uma **nota de aderência de 1 a 5** para cada CNPJ da empresa. Quando surge uma oportunidade nova com nota 4 ou 5, o usuário recebe um aviso **por WhatsApp**.

- **Empresas e usuários:** cada empresa tem vários usuários e **um único administrador**. Quem cadastra a empresa vira o administrador. Ele adiciona e desativa usuários, gera senhas temporárias e pode transferir a administração para outra pessoa. O banco de dados garante que nunca exista mais de um administrador por empresa.
- **CNPJs participantes:** no cadastro, o administrador informa os CNPJs que vão disputar as licitações. As atividades de cada um (CNAEs) são consultadas na Receita Federal (BrasilAPI / Minha Receita).
- **Produtos e serviços (CATMAT/CATSER):** para cada CNPJ, o app lê o **site da empresa** e os CNAEs e sugere categorias do [Catálogo de Materiais e Serviços do Compras.gov.br](https://catalogo.compras.gov.br/cnbs-web/busca). O usuário refina a lista: inclui categorias pesquisando no catálogo, remove as que não servem e edita as palavras-chave livremente.
- **Nota de aderência (1 a 5)** de cada edital para cada CNPJ:

  | Nota | Significado |
  |---|---|
  | 5 | O objeto do edital cita um produto/serviço do CNPJ descrito com 2 ou mais palavras (ex.: "manutenção predial") ou cita 2 ou mais produtos/serviços |
  | 4 | O objeto cita um produto/serviço de uma palavra específica (ex.: "notebook") |
  | 3 | O produto/serviço aparece só nas informações complementares, ou parte relevante dele aparece no objeto |
  | ★ 5+ | O edital tem uma **palavra especial** da empresa e um produto/serviço confirmado (nota 3 ou mais): estrela azul, topo da lista e alerta |
  | 2 | Só palavras genéricas em comum (ex.: "desenvolvimento", "oficinas") |
  | 1 | Sem relação, contém uma palavra de exclusão, ou é parecida com uma licitação marcada como sem relevância |

  Só contam os produtos/serviços **confirmados** pelo usuário (categorias CATMAT/CATSER e palavras-chave). As sugestões dos CNAEs aparecem na página do CNPJ para confirmação, mas não entram sozinhas. Palavras genéricas (lista fixa, mais as que aparecem em mais de 2% dos editais da base) não dão nota alta sozinhas. Fora das UFs de interesse da empresa, a nota cai 1 ponto. A página de cada licitação explica **por que** ela recebeu a nota.
- **Perfil do licitante:** cada órgão que publica editais é classificado por **classificação jurídica** (Órgão Público, Autarquia, Fundação Pública, Empresa Pública, Sociedade de Economia Mista, Consórcio Público, Fundo Público, Serviço Social Autônomo/Sistema S, OS/OSCIP), **esfera** (Federal, Estadual, Distrital, Municipal, Paraestatal) e **administração** (Direta, Indireta, Não integra/Terceiro Setor). A classificação vem da natureza jurídica do CNPJ do órgão na Receita; antes disso, uma regra pelo nome dá uma classificação provisória. No cadastro e em Perfil, a empresa escolhe os tipos de órgão de que quer participar: os de fora recebem nota 1 e não geram alerta. Há filtros na busca, e o administrador da plataforma pode corrigir a classificação em Plataforma → Órgãos licitantes.
- **Palavras especiais e "A ser verificado":** em Perfil de oportunidades, a empresa cadastra palavras de grande interesse. Palavras das atividades (CNAE) sozinhas não selecionam editais. Um edital com palavra especial mas sem produto/serviço confirmado vai para a lista **A verificar**.
- **Combinações de palavras:** em Perfil → Combinações de palavras, cada linha é uma regra independente com palavras separadas por `&` (ex.: `switch & gerenciável & PoE`). Quando todas as partes aparecem no texto do edital, em qualquer posição, ele recebe **nota 5**, mesmo sem produto/serviço confirmado (palavras excluídas e perfil do licitante continuam valendo). A explicação da nota mostra a linha que casou.
- **Palavra inteira:** todas as regras (produtos/serviços, palavras especiais, combinações, exclusões) e a busca livre casam só palavras inteiras, sem acento e tolerando plural/gênero: "SAP" acha "Sistema SAP." mas não "SAPATO"; "notebook" acha "notebooks".
- **"Não tem relevância":** na página da licitação, o botão mostra por que o sistema a selecionou e pede a confirmação do usuário. O sistema aprende por CNPJ: licitações parecidas passam a ter nota 1, os termos apontados deixam de dar nota alta sozinhos e as palavras escolhidas viram exclusões. Tudo pode ser revisado em Perfil → CNPJ → Aprendizado.
- **Alertas por WhatsApp:** cada usuário cadastra o próprio número em "Minha conta" e escolhe receber avisos de notas 4 e 5 ou só de nota 5. Cada oportunidade nova e ainda aberta é enviada uma única vez, com o link para abri-la no app.
- **Busca:** texto livre, UF, modalidade, fonte, esfera, faixa de valor, data e "somente propostas abertas", com abas "Compatíveis com o perfil" e "Todas".
- **Acompanhamento:** a empresa marca licitações e define uma situação (em análise, vai participar, proposta enviada, ganhou, perdeu, descartada), com anotações visíveis para toda a equipe.
- **Fluxo monitorado** de cada licitação acompanhada, em 7 etapas. Cada etapa tem situação, responsável, prazo e anotações, e uma barra mostra o progresso:
  1. **Análise Inicial:** pedido de parecer à equipe (Vai para), com a situação atualizada sozinha: em andamento ao pedir e concluída quando todos respondem.
  2. **Análise do termo de referência:** checklist de entendimento, resumo, pontos de atenção, riscos e decisão de participar.
  3. **Habilitação econômico-financeira:** checklist de atendimento (balanço, índices, certidões...) e repositório de documentos com validade.
  4. **Habilitação técnica:** checklist (atestados, CAT, registros, certificações...) e repositório de documentos.
  5. **Questionamentos próprios e de terceiros:** pergunta, prazo, resposta do órgão e impacto na proposta.
  6. **Precificação dos itens:** itens importados do PNCP ou colados de planilha, com custo e 2 preços unitários (cenário bom e cenário mínimo / sem arrependimento), margens e totais. Exporta para CSV (Excel).
  7. **Contestações e defesas jurídicas:** impugnações, recursos e contrarrazões, com prazo, protocolo, decisão e documentos.

  Os documentos ficam no próprio PostgreSQL, com até 15 MB por arquivo, porque o disco de um app publicado no Replit não é permanente.
- **Buscas salvas:** compartilhadas pela empresa, mostram quantas licitações novas entraram desde o último acesso.

## Fontes de licitações

| Fonte | Como é coletada |
|---|---|
| **PNCP**, [Editais do Portal Nacional de Contratações Públicas](https://pncp.gov.br/app/editais) | API oficial de consulta do PNCP: contratações com propostas abertas e publicações recentes de todas as modalidades. Desde a Lei 14.133/2021, União, estados e municípios são obrigados a publicar no PNCP. |
| **Compras.gov.br** | API de Dados Abertos (módulo de contratações, Lei 14.133). Registros repetidos com o PNCP são unificados. |
| **Licitar Digital** | Processos publicados no PNCP cujo sistema de origem é `licitardigital.com.br`. A plataforma não tem API pública aberta. |
| **Licitações-e (Banco do Brasil)** | Mesmo método da Licitar Digital, pelo domínio `licitacoes-e.com.br` / `bb.com.br`. |
| **Diário Oficial da União** (seção 3) | Edição completa do dia pelo **INLABS** (dados abertos da Imprensa Nacional), filtrando os avisos de licitação, dispensa, chamamento etc. Precisa de `INLABS_EMAIL` e `INLABS_SENHA` nos Secrets (cadastro gratuito em https://inlabs.in.gov.br). O www.in.gov.br bloqueia acesso automático. |
| **Diários oficiais estaduais e municipais** | Conector genérico do tipo "web": lê um feed RSS/Atom ou uma página HTML e filtra os links por palavras-chave. Cadastre um por diário. |

### Sites que recusam acesso de fora do Brasil (saída pelo Brasil)

O Replit sai por endereços dos EUA, e alguns portais (ex.: Licitações CAIXA) recusam quem está fora do Brasil. O LicitaOK
pode sair por um endereço brasileiro só para esses sites. Configure **um** destes Secrets (Replit → Secrets, e também nos
Secrets do Deploy):

- `WIREGUARD_BR_CONF`: o arquivo WireGuard de um servidor da sua VPN **no Brasil**, colado inteiro. Ex.: Proton VPN Plus →
  account.protonvpn.com → Downloads → WireGuard configuration → plataforma Linux, país Brasil → Create → copie o texto.
  O app baixa o `wireproxy` (WireGuard sem precisar de administrador; versão fixa e conferida por sha256) e liga a VPN só para ele.
- `PROXY_BR_URL`: um proxy brasileiro comprado, no formato `http://usuario:senha@host:porta` ou `socks5://usuario:senha@host:porta`.

Opcionais: `PROXY_BR_HOSTS` (sites que sempre saem pelo Brasil, separados por vírgula) e `PROXY_BR_AUTO=0` (desliga a
tentativa automática). Quando um site responde 403/451 ou derruba a conexão, o robô tenta de novo pelo Brasil e, se der certo,
passa a usar essa saída para ele. Em **Plataforma → Fontes**, a faixa "Saída pelo Brasil" mostra se está ligada, o IP de saída
(botão "Testar saída") e quais sites só abriram por ela; em **Editar** de cada fonte há a caixa "Acessar sempre por um
endereço no Brasil". Pela API: `GET /diag/saida-br`.

### Cadastrar novas fontes

Em **Plataforma → Fontes**, o administrador da plataforma cadastra novas fontes sem mexer no código. Ele escolhe o tipo e preenche a configuração em JSON:

```json
// tipo "web": diário oficial estadual, página de licitações de uma prefeitura...
{ "url": "https://www.exemplo.sp.gov.br/licitacoes/rss", "uf": "SP", "orgao": "Diário Oficial do Estado", "palavras": ["licitação", "pregão", "edital"] }

// tipo "plataforma": identifica pelo domínio do link de origem dos registros do PNCP
{ "dominios": ["bll.org.br"] }

// tipo "dou": seção do Diário Oficial da União lida pelo INLABS. Cobre sempre os últimos "dias" (padrão 7)
// e não baixa de novo dias já lidos. "tipos" troca a lista padrão de tipos
// de matéria aceitos (aviso de licitação, dispensa, inexigibilidade, chamamento, credenciamento...);
// "termos" aceita também matérias genéricas ("Aviso", "Edital") cujo título cite um dos termos
{ "secao": "do3", "dias": 7, "termos": ["aviso de licitação", "pregão eletrônico"] }
```

O botão **Testar** mostra os primeiros itens que a fonte retornaria, sem gravar nada. Para criar um **novo tipo** de conector (por exemplo, a API de um portal estadual), crie um arquivo em `src/sources/` seguindo o modelo de `pncp.js` e registre-o em `src/sources/index.js`.

## Como rodar no Replit

1. **Importe o projeto.** Crie um Repl com "Import from GitHub" (se o código estiver num repositório) ou envie o `.zip` em "Upload". O Replit reconhece o `.replit` e usa Node.js 20.
2. **Adicione o banco.** Abra a aba **Database** e crie um PostgreSQL. O Replit preenche o `DATABASE_URL` sozinho.
3. **Cadastre os Secrets** (ícone de cadeado):
   - `SESSION_SECRET`: um texto longo e aleatório. Sem ele, em produção, todas as pessoas precisam entrar de novo a cada reinício.
   - `PLATFORM_ADMIN_EMAILS`: seu e-mail, para administrar fontes, catálogo e sincronização.
   - Os demais itens são opcionais e estão explicados em `.env.example`.
4. **Clique em Run.** As tabelas são criadas automaticamente na primeira execução.
5. **Cadastre a sua empresa** em `/cadastro`. O primeiro usuário da instalação também vira administrador da plataforma.
6. **Importe o catálogo CATMAT/CATSER** em **Plataforma → Catálogo → Importar** (leva alguns minutos). Pelo Shell, o comando é `npm run catalogo`.
7. **Aguarde a primeira sincronização.** Ela começa 15 segundos depois que o servidor sobe e se repete a cada 60 minutos (`SYNC_INTERVAL_MINUTES`). Para forçar, use **Plataforma → Sincronização → Sincronizar agora** ou rode `npm run sync` no Shell.

### Publicar (Deploy)

Use **Deploy → Reserved VM**, já configurado no `.replit`. Esse modo mantém o servidor sempre ligado, então a sincronização automática e os alertas de WhatsApp continuam rodando. O modo *Autoscale* desliga o servidor quando não há acessos. Se preferir Autoscale, crie um **Scheduled Deployment** com o comando `npm run sync` (por exemplo, a cada hora) e defina `SYNC_INTERVAL_MINUTES=0` no app.

## WhatsApp

Escolha o provedor em `WHATSAPP_PROVIDER`:

| Provedor | Quando usar | Variáveis |
|---|---|---|
| `wweb` | **Provisório e não oficial**: seu número conectado por QR code (veja abaixo) | — |
| `log` | Testes: a mensagem só aparece no console | — |
| `meta` | API oficial do WhatsApp (Meta Cloud API). Mensagens iniciadas pela empresa exigem um **modelo aprovado** com 5 variáveis: `{{1}}` nota, `{{2}}` empresa/CNPJ, `{{3}}` objeto, `{{4}}` órgão, local e prazo, `{{5}}` link | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE` |
| `twilio` | Twilio WhatsApp (há sandbox para testes) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` |
| `zapi` | Z-API, provedor brasileiro sem necessidade de modelo aprovado | `ZAPI_INSTANCE`, `ZAPI_TOKEN`, `ZAPI_CLIENT_TOKEN` |

### Provisório: usar o seu próprio WhatsApp (QR code)

Enquanto não houver uma conta oficial, dá para usar um número comum, do mesmo jeito que o WhatsApp Web:

1. Entre como administrador da plataforma e abra **Plataforma → WhatsApp → Gerar QR code**.
2. No celular, abra **Configurações → Aparelhos conectados → Conectar um aparelho** e leia o QR code.
3. Use **Enviar teste** para conferir.

Com `WHATSAPP_PROVIDER` vazio, os alertas passam a sair por esse número automaticamente. A sessão fica salva no banco e reconecta sozinha quando o servidor reinicia.

> ⚠️ **Não oficial.** Esse modo usa a biblioteca Baileys, que imita o WhatsApp Web. O WhatsApp não autoriza envio automatizado por números comuns e **pode bloquear o número**. Para reduzir o risco, use de preferência um número exclusivo para o LicitaOK e mantenha o volume baixo (as mensagens já saem com intervalo de alguns segundos entre si). Funciona só com o deploy **Reserved VM**, porque apenas um processo pode manter a sessão aberta. Migre para Meta, Twilio ou Z-API quando puder.

Os alertas saem ao fim de cada sincronização. Cada usuário recebe até 10 mensagens por rodada; o que passar disso chega num resumo com link para a lista completa.

## Rodar localmente

```bash
npm install
cp .env.example .env        # ajuste DATABASE_URL (PostgreSQL 14+)
npm run seed:demo           # opcional: licitações e categorias FICTÍCIAS para testar a interface
npm start                   # http://localhost:3000
npm test                    # testes automáticos
```

Para remover os dados de demonstração, rode `npm run seed:demo -- --remover`.

## Estrutura

```
src/
  server.js            servidor Express
  schema.sql           tabelas (criadas/atualizadas automaticamente)
  sync.js              coleta das fontes, aderência e alertas (agendados)
  aderencia.js         nota de aderência 1 a 5
  alertas.js           alertas por WhatsApp       whatsapp.js  provedores
  perfil.js            CNPJs (Receita) e palavras-chave
  catalogo.js          CATMAT/CATSER e leitura do site da empresa
  sources/             conectores: pncp, comprasgov, dou, web
  routes/              telas: login/cadastro, licitações, empresa, plataforma
views/                 telas (EJS)       public/  estilo
scripts/               sync, catalogo, migrate, seed-demo
```

## Observações

- As APIs públicas (PNCP, Compras.gov.br, in.gov.br) oscilam bastante. Os conectores tentam de novo automaticamente, e o histórico fica em **Plataforma → Sincronização**.
- Os nomes de campos da API do catálogo CATMAT/CATSER variam entre versões. Se a importação vier vazia, veja o console do Replit e ajuste os campos em `src/catalogo.js`.
- Sempre confira o edital na fonte oficial antes de participar.

## Atualizar no Replit

No Replit, abra **Tools → Shell** e rode:

```
npm run atualizar
```

O comando baixa a versão mais recente do GitHub, descartando alterações locais (`git fetch` + `git reset --hard origin/main`), reinstala as dependências (`npm ci`) e atualiza as tabelas do banco de desenvolvimento (`npm run migrate`). **Depois, pare e rode o app de novo (Stop/Run)**. Sem reiniciar, o servidor continua com o código antigo, enquanto as telas já usam o novo, e aparecem erros como "Página não encontrada" ou "Erro inesperado".

### Seus dados ficam protegidos nas atualizações

- **O banco não é apagado.** O `npm run atualizar` só troca o código e as dependências. Os dados (empresas, usuários, perfis, acompanhamentos e todos os documentos enviados, que ficam guardados no próprio PostgreSQL) continuam lá.
- **Os Secrets do Replit e o arquivo `.env` não são tocados.** Eles não fazem parte do Git, e o `git reset --hard` não mexe em arquivos ignorados (`.env`, `backups/`).
- **Backup automático.** Antes de baixar a versão nova, o `npm run atualizar` salva uma cópia do banco em `backups/` (ficam as 5 mais recentes). O app também faz uma cópia antes de rodar qualquer migração de dados nova. Para fazer uma cópia a qualquer momento: `npm run backup`. Se o backup falhar (por exemplo, `pg_dump` indisponível), aparece um aviso e a atualização continua.
- **Migrações só acrescentam.** O `src/schema.sql` roda a cada inicialização e só cria o que ainda não existe (`CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `INSERT ... ON CONFLICT DO NOTHING`). Se alguém colocar ali um `DROP`, `DELETE`, `TRUNCATE`, `UPDATE` ou mudança de tipo de coluna, o app se recusa a migrar (`src/seguranca-sql.js`) e o teste `test/protecao-dados.test.js` falha. Migrações de dados (`src/migracoes.js`) rodam uma vez só e também não podem apagar nada.
- **Dados de demonstração** (`npm run seed:demo`) só entram ou saem se você rodar o comando de propósito.
- **Restaurar um backup** (só em caso de emergência; substitui o conteúdo atual do banco): `pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" backups/NOME-DO-ARQUIVO.dump`

### Publicar (Republish) sem apagar dados de produção

O Replit tem dois bancos: o de **desenvolvimento** (o do Shell e do botão Run) e o de **produção** (o do app publicado). Ao publicar, ele compara os dois e propõe o SQL para deixar a produção **igual ao desenvolvimento**. Se o banco de desenvolvimento estiver atrasado, essa proposta tem `DROP TABLE` / `DROP COLUMN` e apagaria dados reais.

- Antes de publicar, rode `npm run migrate` no Shell (o `npm run atualizar` já faz isso). Assim o banco de desenvolvimento fica com todas as tabelas do `src/schema.sql`.
- Na tela de publicação, leia o SQL. **Se aparecer `DROP`, cancele** ("Cancel deployment…") e rode `npm run migrate` de novo.
- **Nunca escolha "Copy your development database"**: ela troca os dados de produção pelos de desenvolvimento.
- O app publicado cria sozinho o que faltar ao iniciar, então a publicação não precisa aplicar nada no banco de produção.


## Ajuda e suporte

- O ícone **?** no canto inferior direito (em todas as telas) abre: tirar dúvida, sugerir funcionalidade, reportar erro e "Meus chamados".
- O chamado aceita texto e prints colados com Ctrl+V (ou arquivos escolhidos/arrastados): até 6 arquivos de 8 MB, guardados no PostgreSQL.
- A conversa de cada chamado fica em **Ajuda**. Quando o suporte responde, o menu Ajuda e o ícone **?** mostram um contador vermelho.
- **Suporte** (menu visível para a equipe): fila com filtros por situação e tipo, chamados com mensagem nova no topo, resposta com prints e mudança de situação (Aberto, Em andamento, Respondido, Resolvido).
- Administradores da plataforma fazem parte do suporte e podem incluir outras pessoas pelo e-mail em Suporte → Equipe de suporte.
- Na tela "Erro inesperado" há o link "Reportar este erro ao suporte", que já leva o código do erro e a página.

## Coleta sem repetir leitura

- **Diários em PDF:** cada edição é lida uma vez. A do dia é conferida a cada 3 horas e as anteriores a cada 12, pela impressão digital do arquivo; só é lida de novo se mudou. "Testar" sempre lê.
- **PNCP:** a coleta completa roda a cada 8 horas. Entre uma e outra, a coleta busca só o que foi publicado ou atualizado desde a última coleta sem falhas, com 6 horas de folga. Em Plataforma > Fontes, o caminho mostra qual das duas rodou.
- **Processador:** Plataforma > Desempenho mostra quanto tempo a hospedagem segurou o processador do app.

## Equipes, gerente do bid e Análise Inicial

- **Equipes:** em Usuários, o administrador marca para cada pessoa: Análise Inicial, Jurídica e/ou Gerente do bid. Cada usuário vê as próprias equipes em Minha conta.
- **Gerente do bid:** quem começa a acompanhar um edital e é "Gerente do bid" vira o gerente dele. No fluxo do edital, o gerente (ou o administrador) pode delegar a gerência a outro usuário da empresa.
- **Análise Inicial:** no fluxo do edital, o botão "Solicitar avaliação da Análise Inicial" manda um e-mail para cada membro da equipe (menos quem pediu), com o resumo do edital e o link para registrar a opinião (Participar / Não participar / Precisa de mais informações + parecer). Quem não responder em 24h recebe um e-mail de urgência (uma vez).
- **Novo usuário:** recebe por e-mail a senha temporária e troca no primeiro acesso. Sem e-mail configurado, a senha aparece na tela para o administrador repassar.
- **Cadastro de empresa:** quem cadastra precisa confirmar o e-mail (link de 24 horas) antes de entrar. Sem e-mail configurado, entra direto. Os endereços de `PLATFORM_ADMIN_EMAILS` só viram administradores da plataforma com o e-mail confirmado. São aceitos 5 cadastros por hora por IP.
- **Senhas:** mínimo de 10 caracteres com 3 tipos diferentes. A senha temporária vale 48 horas. Trocar a senha encerra as sessões abertas em outros aparelhos.
- **Tentativas de login:** em 15 minutos, 10 erros por IP e e-mail, 50 por IP e 50 por e-mail.
- **Verificação em duas etapas:** opcional, em Minha conta, para qualquer usuário (recomendada para administradores). Depois da senha, o login pede o código de um aplicativo autenticador. Ao ligar, aparecem 8 códigos de reserva, de uso único. Se um usuário perder o celular e os códigos, o administrador da empresa desliga a verificação em Usuários. Se for o próprio administrador, só pelo banco: `UPDATE users SET totp_segredo = NULL, totp_desde = NULL, totp_reserva_hash = '{}' WHERE email = '...'`.
- **Layout do app:** em Minha conta > Layout do app, cada usuário escolhe o próprio layout, um para o computador (menu no topo, lateral ou barra estreita) e outro para o celular (menu no topo, barra no rodapé, menu ☰ ou início em blocos), além da ordem dos itens do menu, tela inicial, espaçamento, tamanho do texto e largura da página. Fica em `users.layout`; vazio é o padrão. Regras em `src/layout.js` e `public/layout.css`.
- **Esqueci minha senha:** na tela de login, o próprio usuário pede um link por e-mail (vale 30 minutos e uma única vez). A resposta é sempre a mesma, exista ou não a conta; só o hash do token fica no banco; o link usa `APP_URL`; ao trocar a senha, todas as sessões abertas do usuário são encerradas. Limites: 3 pedidos por hora por e-mail e 20 por hora por IP.

### Entrar com Google, Apple e LinkedIn

Os botões aparecem no login e no cadastro. Cada um só aparece quando **todos** os Secrets dele existem; sem eles nada muda. `APP_URL` precisa ser o endereço público (`https://licitaok.com.br`): é para lá que o provedor devolve a pessoa.

| Provedor | Onde criar | Endereço de retorno a cadastrar | Secrets |
|---|---|---|---|
| Google | https://console.cloud.google.com/auth/clients (tipo "Aplicativo da Web"; em Público-alvo, "Externo" e publicado) | `https://licitaok.com.br/entrar/google/retorno` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| LinkedIn | https://www.linkedin.com/developers/apps (produto "Sign In with LinkedIn using OpenID Connect") | `https://licitaok.com.br/entrar/linkedin/retorno` | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` |
| Apple | https://developer.apple.com/account/resources (exige Apple Developer Program, pago): um App ID e um Services ID com "Sign in with Apple", e uma chave `.p8` | `https://licitaok.com.br/entrar/apple/retorno` | `APPLE_CLIENT_ID` (o Services ID), `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (o conteúdo do `.p8`) |

- **Já é usuário:** se o e-mail confirmado pelo provedor é o do usuário, a conta é ligada na primeira entrada e a pessoa recebe um aviso por e-mail. Se o e-mail é outro, ela vincula em **Minha conta** (pede a senha). Depois vale o identificador do provedor, mesmo que o e-mail mude.
- **Administradores da plataforma e suporte** nunca são ligados só pelo e-mail: entram com a senha e vinculam em Minha conta.
- **Não é usuário:** vai para o cadastro da empresa com nome e e-mail preenchidos, sem criar senha nem confirmar o e-mail.
- **A verificação em duas etapas continua valendo** depois do provedor. Usuário desativado não entra.
- Quem não tem senha pode criar uma em Minha conta (link por e-mail).
- **Apple com "Ocultar meu e-mail":** a pessoa fica com um endereço `@privaterelay.appleid.com`. Para os avisos chegarem, cadastre o domínio de envio na Apple, em Services > Sign in with Apple for Email Communication.
- Código em `src/login-social.js` e `src/routes/social.js`; tabela `login_social`. Os tokens do provedor não são guardados.

### Configurar o envio de e-mail (Resend)

1. Crie uma conta em https://resend.com e, em **Domains**, adicione o domínio (ex.: `licitaok.com.br`). Cadastre no seu provedor de DNS os registros que a Resend mostrar e espere ficar "Verified".
2. Em **API Keys**, crie uma chave com permissão de envio.
3. No Replit, em **Secrets**, preencha:
   - `RESEND_API_KEY` = a chave (começa com `re_`)
   - `EMAIL_FROM` = o remetente, ex.: `LicitaOK <avisos@licitaok.com.br>`
   - `APP_URL` = o endereço público do app (ex.: `https://licitaok.com.br`), usado nos links dos e-mails
4. Pare e rode o app (Stop/Run). Todo envio fica registrado na tabela `emails_enviados`.

## Assistente de IA do perfil

- **Configuração inicial conversando:** ao cadastrar a empresa, o cliente cai em **Assistente** (menu do topo e ícone **?**). O assistente (Claude, da Anthropic) lê os CNPJs e CNAEs, pergunta o que a empresa vende, lê o site, procura categorias CATMAT/CATSER e monta o perfil: produtos/serviços por CNPJ, categorias, palavras especiais, combinações com &, palavras excluídas, termos fracos, UFs, modalidades e perfil do licitante.
- **Só sugere, nunca aplica sozinho:** cada mudança vira um cartão com **Aceitar** e **Recusar**. Ao aceitar, a mudança é aplicada com as mesmas regras das telas do Perfil (e as notas são recalculadas). Sugestões recusadas não são repetidas. Incluir CNPJ continua sendo só do administrador.
- **Revisão periódica (padrão: semanal):** o assistente analisa os editais marcados como "sem relevância" e os acompanhados e deixa sugestões de ajuste. O menu Assistente e o ícone **?** mostram quantas aguardam decisão, e o administrador recebe um e-mail com o resumo. Empresas sem atividade na semana não são revisadas (não gasta crédito). Também há o botão **Revisar meu perfil agora**.
- Conversas e sugestões ficam nas tabelas `assistente_conversas` e `perfil_sugestoes`. Código em `src/assistente/`.

### Catálogo Inteligente (Perfil → Catálogo Inteligente)

A IA (Claude) lê as atividades (CNAE) de cada CNPJ, o perfil da empresa (UFs, modalidades, perfil do licitante, produtos já confirmados) e o site, e monta uma lista de **itens concretos** de produtos/serviços, escritos como aparecem no objeto dos editais, com sinônimos, origem (site ou CNAE), evidência e as categorias CATMAT/CATSER mais próximas.

- **O catálogo pontua, não corta.** Item **sugerido** (ainda não revisado): o edital que cita o item vai para **A verificar**, com o motivo ("o objeto cita 'nobreak', sugerido pelo Catálogo Inteligente a partir do site…"), em vez de sumir. A nota não sobe.
- Item **confirmado** conta como produto/serviço confirmado do CNPJ (nome e sinônimos): nota 4 ou 5. Item **recusado** não conta e não volta a ser sugerido.
- **Atualizar catálogo com IA** completa a lista sem repetir o que já existe. Também dá para incluir itens à mão e editar sinônimos. Confirmações e recusas entram no Histórico de modificação dos CNPJs.
- Leva cerca de 1 minuto por CNPJ (roda em segundo plano; a tela se atualiza sozinha). Usa a mesma `ANTHROPIC_API_KEY`. Tabela `catalogo_itens`, código em `src/catalogo-inteligente.js`.
- **Documentos da empresa (etapa 2):** em cada CNPJ, envie PDFs (até 15 MB) ou links de apresentações institucionais, portfólio e casos de sucesso. A IA lê cada documento e grava itens novos (para revisar) e **casos de sucesso** (o que foi entregue, para qual órgão, valor, ano e expressões que um edital parecido traria). Edital parecido com um caso ganha **+1** na nota (máximo 5), com o motivo; sem produto confirmado, vai para **A verificar**. Um caso pode ser desligado ("Não contar"). Tabelas `catalogo_documentos` e `catalogo_casos`.
- **Aprendizado (etapa 3):** ao marcar **Não tem relevância**, o usuário escolhe o motivo (não fornecemos, palavra com outro sentido, região, órgão, porte, exigência, outro) e pode comentar. Na revisão semanal do assistente, a IA também lê esses motivos, os editais acompanhados e os pareceres e propõe ajustes do catálogo: confirmar ou recusar itens, incluir itens, trocar sinônimos, palavras excluídas, combinações e termos fracos. Os ajustes aparecem em **Catálogo Inteligente → Ajustes sugeridos pela IA** (e no Assistente) com Aceitar/Recusar; nada muda sem aceite. O botão **Revisar catálogo agora** roda a revisão dos últimos 30 dias.

### Documentos do edital e aderência na licitação acompanhada

- **Ao clicar em Acompanhar**, o app baixa os arquivos da licitação na fonte dela (abrindo ZIPs) e **guarda o Edital e o Termo de Referência** no banco (tabela `licitacao_arquivos`). Eles abrem pelo app mesmo se o PNCP sair do ar; o botão **Baixar de novo** atualiza.
- **Cada fonte guarda os documentos de um jeito** (`src/fontes-documentos.js`):
  - **PNCP** e plataformas que publicam no PNCP (Licitar Digital, Licitações-e): API de arquivos da compra (`/api/pncp/v1/orgaos/{cnpj}/compras/{ano}/{sequencial}/arquivos`). Vale o campo **Tipo** ("Edital", "Termo de Referência"), não o nome do arquivo: um TR publicado como `140/2026.pdf` é reconhecido como TR.
  - **Compras.gov.br:** usa o número de controle do PNCP do registro e a mesma API; sem ele, tenta a página do sistema de origem.
  - **Diário Oficial da União:** lê a página do aviso; se ela citar o número do PNCP, usa a API do PNCP; senão segue o endereço onde o aviso diz que o edital está disponível.
  - **Páginas web / RSS:** lê a página da licitação e pega os links de PDF/ZIP, classificados pelo texto do link e pelo nome do arquivo.
  - Quando nada é encontrado, o card diz onde o app procurou, e o Edital e o TR podem ser anexados na etapa 1 do fluxo.
- O card **Documentos do edital** (no detalhe e no fluxo) traz os links do Edital, do Termo de Referência, das **perguntas e respostas** (esclarecimentos, impugnações, erratas publicados no PNCP, mais o link do sistema da disputa) e dos demais anexos.
- Na licitação acompanhada, a **Aderência aos CNPJs da empresa** fica escondida até clicar em **Verificar regra de Aderência aos CNPJs da empresa**; o botão **Não tem relevância** fica ao lado.

### Parecer de IA do edital

- **Só para licitações acompanhadas:** ao clicar em **Acompanhar**, a IA (Claude) baixa os arquivos do edital publicados no PNCP (edital, termo de referência, anexos em PDF), lê junto com os PDFs que a empresa anexar na etapa 1 e com o perfil da empresa, e escreve o parecer em 1 a 3 minutos.
- **O que mostra (no topo do fluxo de 7 etapas e no detalhe da licitação):** veredito (vale a pena, talvez, não vale) com o motivo, resumo, condições principais, prazos, o que o edital exige (com o item onde está), riscos, pontos de atenção e esclarecimentos sugeridos.
- Os campos vazios da etapa 1 (resumo, pontos de atenção, riscos) são preenchidos com o parecer; o que a equipe já escreveu não é alterado. O botão **Gerar de novo** refaz o parecer (por exemplo, depois de anexar o edital na etapa 1).
- **Edital e Termo de Referência sempre juntos:** o app percorre todos os arquivos da compra no PNCP, abre os ZIPs e identifica o Edital e o Termo de Referência (também "TR", "Projeto Básico", "Especificações técnicas") pelo tipo e pelo nome. Os dois entram primeiro na leitura; o TR traz a tabela de especificações técnicas por item.
- O parecer lista os documentos analisados (com o tipo de cada um) e avisa em vermelho quando o Termo de Referência não foi encontrado; nesse caso, anexe o TR na etapa 1 e clique em **Gerar de novo**.
- **Baixar em PDF:** com o parecer pronto, o botão baixa o parecer completo em PDF (`src/parecer-pdf.js`), no fluxo do edital e na página da Alana. Segue a permissão por CNPJ do usuário.
- Arquivos RAR/DOCX e PDFs escaneados sem texto podem não ser lidos; o parecer diz o que leu e o que ficou de fora. Custo típico: de alguns centavos a cerca de US$ 1 por edital, conforme o tamanho.
- Usa a mesma `ANTHROPIC_API_KEY`. Opcional: `PARECER_MODELO` e `PARECER_ESFORCO` (low, medium, high). Tabela `pareceres_ia`, código em `src/parecer.js`.

### Configurar a chave da Anthropic

1. Entre em https://console.anthropic.com (crie a conta com o e-mail da empresa).
2. Em **Settings → Billing**, adicione crédito (cartão). O uso é cobrado por mensagem; uma configuração inicial completa costuma custar alguns centavos de dólar a poucos dólares, e a revisão semanal menos que isso.
3. Em **API Keys**, clique em **Create Key**, dê um nome (ex.: `licitaok-replit`) e copie a chave (começa com `sk-ant-`; ela só aparece uma vez).
4. No Replit, em **Secrets**, crie `ANTHROPIC_API_KEY` com a chave. Opcional: `ASSISTENTE_REVISAO_DIAS` (padrão 7; 0 desliga a revisão automática).
5. Pare e rode o app (Stop/Run). Sem a chave, o assistente fica escondido e o resto do app funciona normalmente.

## Monitor de desempenho (Plataforma → Desempenho)

Mostra, em 1 hora, 24 horas, 7 ou 30 dias, o tempo, os usos e os erros de cada componente: telas, servidor, banco, leitura de PDF, coleta, notas e alertas, IA e envios.

- **Sinais vitais do Node.js:** latência e vazão, atraso do event loop, memória (heap e RSS), CPU (processo e thread principal) e erros (5xx e exceções não tratadas).
- **Postgres:** tempo das consultas, uso do cache, conexões, travas, deadlocks e tabelas mais lidas (`src/postgres-saude.js`).
- **JavaScript no navegador:** carregamento, travadas e erros de script, enviados por `public/medir-navegador.js` ao sair da tela, sem nenhum dado da pessoa.
- **Alertas:** aparecem como "!" no menu Plataforma e, se ligado na tela, vão por e-mail aos administradores da plataforma. Limites em `LIMITES` (`src/vitais.js`) e em `COMPONENTES` (`src/componentes.js`).
- Para medir algo novo: `require('./componentes').medir('componente', 'item', () => funcao())`. O item deve ser um nome fixo, nunca dado de usuário.
- As medidas são gravadas uma vez por minuto e guardadas por 35 dias. O mesmo painel sai em JSON em `GET /diag/componentes?periodo=24h`.

## API de diagnóstico (somente leitura)

Para o Claude consultar a base de produção ao investigar problemas, sem precisar pedir SQL na aba Database.

- **Liga** com o secret `DIAG_API_TOKEN` (32+ caracteres aleatórios). Sem ele, `/diag` responde 404.
- Cada chamada precisa do cabeçalho `Authorization: Bearer <token>` (nunca na URL).
- Cada consulta roda numa conexão própria, em transação **READ ONLY** que sempre termina em ROLLBACK, com 15 s de tempo máximo e até 1.000 linhas.
- Dentro da transação o app assume o papel `licitaok_diag`, que só lê as colunas permitidas: senhas, hashes, tokens, sessões, e-mails, WhatsApp, nomes de usuários e arquivos ficam de fora. Se o banco não deixar criar esse papel, a consulta SQL livre fica bloqueada e só os relatórios fixos funcionam.
- Tudo fica registrado em **Plataforma → API de diagnóstico**.

Rotas: `GET /diag` (ajuda), `/diag/tabelas`, `/diag/fontes`, `/diag/licitacao/:id`, `/diag/empresa/:id`, `POST /diag/sql` com `{"sql": "SELECT ...", "params": [], "limite": 200}`.

Para desligar na hora: apague o secret e reinicie. Para trocar o token: mude o valor e reinicie.
