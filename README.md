# NOC Sentinel — Coordenador Virtual de NOC & QA Noturno

Plataforma web e motor de monitoramento noturno para chamados no Jira Service Management, acionamentos de operadoras no Chatwoot e cobrança bidirecional de analistas no Microsoft Teams, com apoio serializado de LLM local (`qwen3:1.7b` via Ollama).

---

## 1. Arquitetura e Separação de Responsabilidades

| Componente | Responsabilidade |
| --- | --- |
| **Backend (`plataforma`)** | Persistência transacional em PostgreSQL, autenticação e RBAC, caixa de entrada durável (`inbox_eventos`), deduplicação de eventos (`eventos_externos_dedup`), correlação Chatwoot↔Jira, motor de regras determinísticas QA, fila persistente 1-por-vez com lock global para Ollama, Outbox transacional para Teams/Jira e API REST para o painel. |
| **n8n Local (`n8n`)** | Agendamento de coleta periódica (polling), recepção/normalização de webhooks externos e envio autenticado para `POST /api/integrations/n8n/ingest` ou `POST /api/webhooks/chatwoot` (via cabeçalho `x-n8n-webhook-secret`). Workflows exportados em `/n8n/`. |
| **PostgreSQL (`postgres`)** | Armazenamento único da operação (`chamados`, `alertas_desvio`, `acionamentos_teams`, `inbox_eventos`, `correlacoes_mensagens`, `outbox_acoes_externas`, `llm_jobs`, `eventos_externos_dedup`, `usuarios`, `auditoria_acoes`, `regras_qa`, `monitor_locks`). Rede interna apenas (sem porta pública). |
| **Ollama (`ollama`)** | Inferência local 1 trabalho por vez com `qwen3:1.7b`, `OLLAMA_THINK=false` (fallback automático se a versão não suportar), JSON Schema em `/api/chat` (`format`), contexto `2048` tokens, timeout configurável (`LLM_TIMEOUT_MS=15000`) e rede interna apenas. Quando indisponível ou com saída inválida/contraditória, aplica reconciliação e fallback determinístico em português. |

---

## 2. Persistência Real em PostgreSQL e Primeiro Acesso

- A aplicação opera exclusivamente em **modo real** conectado ao PostgreSQL (`DATABASE_URL`), sem dados fictícios, cenários demonstrativos ou simuladores de eventos.
- Não carrega chamados, usuários, horários ou métricas simuladas ao iniciar; toda ocorrência entra exclusivamente por integrações reais (`/api/integrations/n8n/ingest`, `/api/webhooks/chatwoot`, Jira ou registro operacional autenticado).
- Exibe tela de autenticação obrigatória. No primeiro acesso com banco vazio (`usuarios = 0`), apresenta o formulário seguro de cadastro do **Coordenador inicial** (`/api/auth/bootstrap`). Demais usuários são criados por um Coordenador autenticado (`POST /api/users` ou tela **Escala de plantão**), com vínculo opcional de **`teams_user_id` (AAD Object ID)** para autenticar respostas vindas do Microsoft Teams.

---

## 3. Fluxo Durável do Webhook Teams (`inbox_eventos`), Identidade e Ollama

1. **Identidade confiável (`POST /api/webhooks/teams-reply`)**:
   - Exige `x-teams-webhook-secret` válido (`401` se ausente/inválido).
   - Exige `senderExternalId` (`from.aadObjectId` / `from.id`) mapeado para um usuário ativo na coluna `usuarios.teams_user_id` (`403` caso não exista ou esteja inativo; nome exibido é o cadastrado no servidor).
2. **Ingestão assíncrona durável (`202 Accepted`)**:
   - O webhook grava o texto bruto (com redação de segredos, até 4000 caracteres) em `inbox_eventos`, deduplica em `eventos_externos_dedup`, cria o `llm_jobs` na mesma transação e retorna HTTP `202` com `{ inboxEventId, jobId, statusUrl: "/api/inbox/:id" }` (sem segurar a conexão esperando a LLM; use `?wait=true` se precisar aguardar sincronamente).
   - Se a fila atingir `LLM_QUEUE_MAX_PENDING`, o evento permanece salvo em `inbox_eventos` com `estado = 'recebido'` e é promovido automaticamente conforme os trabalhos pendentes concluem.
3. **Recuperação após reinício ou queda (`recoverAndResume`)**:
   - No startup, o backend recupera leases expirados (`locked_until`), reenfileira trabalhos `running` interrompidos, drena trabalhos `pending` e finaliza eventos `inferencia_concluida` de forma idempotente em transação única sem reexecutar a LLM.
4. **Sonda e Observabilidade do Ollama**:
   - `/api/integrations` inspeciona `/api/tags` para verificar se o modelo configurado existe localmente e expõe métricas globais SQL (`esperaMediaMs`, `latenciaMediaMs`, `p50LatenciaMs`, `p95LatenciaMs`, `ultimoDoneReason`, `promptVersao`, `schemaVersao`).
   - `POST /api/integrations/ollama/probe` (também acionável pelo botão **Testar inferência Ollama** na aba Integrações) executa uma sonda diagnóstica completa com `think: false` e JSON Schema.

---

## 4. Configuração de Autenticação e Permissões (RBAC)

- Senhas são armazenadas com `crypto.scryptSync` + salt aleatório por usuário na tabela `usuarios`.
- Tokens de sessão são assinados via HMAC-SHA256 (`NOC_AUTH_SECRET`).
- O cliente **nunca** escolhe seu próprio perfil.
- Regras no backend:
  - Apenas **Coordenador** pode criar/alterar regras QA, cadastrar janelas de manutenção, criar usuários ou adiar alertas por mais de 60 minutos.
  - Ações operacionais em chamados exigem que o usuário autenticado seja o responsável atribuído, o destinatário do acionamento ou um Coordenador.

---

## 5. Subida Local com Docker Compose e Workflows n8n

1. Copie `.env.example` para `.env` e preencha os segredos obrigatórios:
   ```bash
   cp .env.example .env
   ```
   Defina `DATABASE_URL`, `NOC_AUTH_SECRET` (ex.: `openssl rand -hex 32`), `POSTGRES_PASSWORD`, `OLLAMA_MODEL=qwen3:1.7b`, `OLLAMA_THINK=false` e `TEAMS_BOT_SERVICE_URL=https://smba.trafficmanager.net/amer`.

2. Suba os serviços:
   ```bash
   docker compose up -d --build
   ```

3. Baixe o modelo leve `qwen3:1.7b` dentro do serviço Ollama (execução única):
   ```bash
   docker compose exec ollama ollama pull qwen3:1.7b
   ```

4. Importe os workflows no n8n (`http://127.0.0.1:5678`):
   - `/n8n/workflow-jira-polling-ingest.json` (coleta Jira REST v3 -> `POST /api/integrations/n8n/ingest`)
   - `/n8n/workflow-chatwoot-webhook-relay.json` (normalização webhook Chatwoot -> `POST /api/webhooks/chatwoot`)
   - Consulte `/n8n/contracts-examples.json` para exemplos completos de payloads e respostas esperadas.

> **Observação para Ollama no Windows host:** caso prefira rodar o Ollama diretamente no Windows em vez do contêiner, defina `OLLAMA_BASE_URL=http://host.docker.internal:11434` no `.env`.

---

## 6. Credenciais Externas Necessárias para Operação Completa

Sem estas variáveis no `.env`, os respectivos adaptadores permanecem no estado **`Não configurado`** (sem simular envio ou sucesso):

- **Jira Service Management**: `JIRA_BASE_URL`, `JIRA_API_EMAIL`, `JIRA_API_TOKEN`
- **Chatwoot**: `CHATWOOT_BASE_URL`, `CHATWOOT_ACCOUNT_ID`, `CHATWOOT_API_TOKEN`
- **Microsoft Teams (Entra ID Bot + Webhook)**: `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_TENANT_ID`, `TEAMS_CHANNEL_ID`, `TEAMS_BOT_SERVICE_URL`, `TEAMS_WEBHOOK_SECRET`
- **n8n**: `N8N_WEBHOOK_SECRET`

---

## 7. Execução em Desenvolvimento e Testes

```bash
npm install
npm run lint    # Verificação de tipos TypeScript
npm test        # Suíte automatizada de testes (regras, auth, relógio, fallback, durabilidade, n8n, ollama)
npm run build   # Build de produção (dist/ + dist-server/server.mjs)
npm run dev     # Desenvolvimento com Vite + Express na porta 3000
```
