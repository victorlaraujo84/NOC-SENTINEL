import express, { type Express } from 'express';
import type {
  EvidenceOrigin,
  ModeConfigDTO,
  QaRule,
  TicketActionType,
  UserRole,
} from '../shared/contracts.ts';
import {
  type ClockProvider,
  SystemClock,
  formatSaoPauloTime,
  resolveAbsoluteSaoPauloTimeToUtc,
} from '../shared/time.ts';
import {
  type AuthenticatedRequest,
  issueSessionToken,
  requireAuth,
  sanitizeForLog,
  verifyPasswordScrypt,
  verifyWebhookSecret,
} from './auth.ts';
import {
  getRuntimeConfig,
  type NocRuntimeConfig,
  validateDatabaseUrlFormat,
} from './config.ts';
import { PersistentSerializedLlmQueue } from './llmQueue.ts';
import { NocMonitorEngine } from './monitorEngine.ts';
import { OutboxWorker } from './outboxWorker.ts';
import {
  type NocRepository,
  PostgresNocRepository,
} from './repository.ts';

export interface CreateNocAppOptions {
  cfg?: NocRuntimeConfig;
  repo?: NocRepository;
  clock?: ClockProvider;
}

export interface NocAppContext {
  app: Express;
  cfg: NocRuntimeConfig;
  repo: NocRepository;
  clock: ClockProvider;
  llmQueue: PersistentSerializedLlmQueue;
  outboxWorker: OutboxWorker;
  engine: NocMonitorEngine;
}

export async function createNocApp(options: CreateNocAppOptions = {}): Promise<NocAppContext> {
  const cfg = options.cfg || getRuntimeConfig();
  const clock = options.clock || new SystemClock();

  let repo: NocRepository;
  if (options.repo) {
    repo = options.repo;
  } else {
    const dbCheck = validateDatabaseUrlFormat(cfg.databaseUrl);
    if (!dbCheck.valid || !cfg.databaseUrl) {
      throw new Error(
        `Falha obrigatória na configuração do banco PostgreSQL: ${dbCheck.reason || 'DATABASE_URL ausente'}.`,
      );
    }
    repo = new PostgresNocRepository(cfg.databaseUrl);
  }

  await repo.initialize();

  const llmQueue = new PersistentSerializedLlmQueue(repo, cfg);
  const outboxWorker = new OutboxWorker(repo, cfg);
  const engine = new NocMonitorEngine({
    repo,
    cfg,
    clock,
    llmQueue,
    outboxWorker,
  });

  await llmQueue.recoverAndResume();
  await engine.applyReadyInboxEvents();

  const authAny = requireAuth(['analista', 'coordenador'], () => cfg.mode);
  const authCoord = requireAuth(['coordenador'], () => cfg.mode);

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  // === 1. Mode & Health ===
  app.get('/api/config/mode', async (_req, res) => {
    const dbConnected = await repo.ping();
    const userCount = dbConnected ? await repo.countUsers() : 0;
    const payload: ModeConfigDTO = {
      mode: 'real',
      databaseConfigured: Boolean(cfg.databaseUrl && validateDatabaseUrlFormat(cfg.databaseUrl).valid),
      databaseConnected: dbConnected,
      needsBootstrapAdmin: dbConnected && userCount === 0,
    };
    res.json(payload);
  });

  app.get('/api/health', async (_req, res) => {
    const dbConnected = await repo.ping();
    const llm = await llmQueue.getTelemetry();
    res.status(!dbConnected ? 503 : 200).json({
      ok: dbConnected,
      service: 'noc-sentinel-backend',
      mode: 'real',
      databaseConnected: dbConnected,
      horaAtualUtc: clock.now().toISOString(),
      llm,
    });
  });

  // === 2. Authentication ===
  app.post('/api/auth/bootstrap', async (req, res) => {
    const dbConnected = await repo.ping();
    if (!dbConnected) {
      res.status(503).json({
        error: 'PostgreSQL indisponível. Configure DATABASE_URL antes de cadastrar o Coordenador inicial.',
      });
      return;
    }

    const existingCount = await repo.countUsers();
    if (existingCount > 0) {
      res.status(409).json({
        error: 'Administrador inicial já cadastrado. Autentique-se via /api/auth/login.',
      });
      return;
    }

    const nome = sanitizeForLog(String(req.body?.nome || ''), 100);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const canalTeams = sanitizeForLog(String(req.body?.canalTeams || 'Plantão NOC #turno-noturno'), 100);
    const teamsUserId =
      typeof req.body?.teamsUserId === 'string' && req.body.teamsUserId.trim()
        ? req.body.teamsUserId.trim().slice(0, 120)
        : null;

    if (!nome || !email || !email.includes('@') || password.length < 8) {
      res.status(400).json({
        error: 'Informe nome, e-mail válido e senha com pelo menos 8 caracteres.',
      });
      return;
    }

    const created = await repo.createUser({
      nome,
      email,
      password,
      role: 'coordenador',
      canalTeams,
      teamsUserId,
    });

    await repo.addAudit({
      horaIso: clock.now().toISOString(),
      horaLabel: formatSaoPauloTime(clock.now()),
      ator: created.nome,
      perfil: 'coordenador',
      entidade: 'Autenticação',
      acao: 'Bootstrap de Coordenador',
      detalhe: `Primeiro usuário coordenador (${created.email}) cadastrado no PostgreSQL.`,
      aceita: true,
    });

    const session = issueSessionToken({
      userId: created.id,
      nome: created.nome,
      email: created.email,
      role: created.role,
      canalTeams: created.canalTeams,
      mode: 'real',
    });
    res.status(201).json(session);
  });

  app.post('/api/auth/login', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      res.status(400).json({ error: 'E-mail e senha são obrigatórios.' });
      return;
    }

    const user = await repo.findUserByEmail(email);
    if (!user || !user.ativo || !user.passwordHash || !verifyPasswordScrypt(password, user.passwordHash)) {
      res.status(401).json({ error: 'Credenciais inválidas ou usuário inativo.' });
      return;
    }

    const session = issueSessionToken({
      userId: user.id,
      nome: user.nome,
      email: user.email,
      role: user.role,
      canalTeams: user.canalTeams,
      mode: cfg.mode,
    });
    res.json(session);
  });

  app.post('/api/users', authCoord, async (req: AuthenticatedRequest, res) => {
    const nome = sanitizeForLog(String(req.body?.nome || ''), 100);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const role = req.body?.role as UserRole;
    const canalTeams = sanitizeForLog(String(req.body?.canalTeams || 'Plantão NOC #turno-noturno'), 100);
    const teamsUserId =
      typeof req.body?.teamsUserId === 'string' && req.body.teamsUserId.trim()
        ? req.body.teamsUserId.trim().slice(0, 120)
        : null;

    if (!nome || !email || !email.includes('@') || password.length < 8) {
      res.status(400).json({ error: 'Nome, e-mail válido e senha (>= 8 caracteres) são obrigatórios.' });
      return;
    }
    if (role !== 'analista' && role !== 'coordenador') {
      res.status(400).json({ error: 'Perfil inválido.' });
      return;
    }

    const existing = await repo.findUserByEmail(email);
    if (existing) {
      res.status(409).json({ error: 'Já existe usuário cadastrado com este e-mail.' });
      return;
    }

    const created = await repo.createUser({ nome, email, password, role, canalTeams, teamsUserId });
    await repo.addAudit({
      horaIso: clock.now().toISOString(),
      horaLabel: formatSaoPauloTime(clock.now()),
      ator: req.sessionUser!.nome,
      perfil: req.sessionUser!.role,
      entidade: 'Usuários',
      acao: 'Usuário criado',
      detalhe: `${created.nome} (${created.role}) cadastrado.`,
      aceita: true,
    });

    res.status(201).json({
      id: created.id,
      nome: created.nome,
      email: created.email,
      role: created.role,
      canalTeams: created.canalTeams,
      teamsUserId: created.teamsUserId || null,
    });
  });

  // === 3. Operational Queue & Ticket Actions ===
  app.get('/api/queue', authAny, async (req: AuthenticatedRequest, res) => {
    const q = req.query;
    const result = await engine.getQueue({
      prioridade: typeof q.prioridade === 'string' ? q.prioridade : undefined,
      operadora: typeof q.operadora === 'string' ? q.operadora : undefined,
      cliente: typeof q.cliente === 'string' ? q.cliente : undefined,
      analista: typeof q.analista === 'string' ? q.analista : undefined,
      estado: typeof q.estado === 'string' ? q.estado : undefined,
      desvio: typeof q.desvio === 'string' ? q.desvio : undefined,
      periodo: typeof q.periodo === 'string' ? q.periodo : undefined,
      somenteVencidos: q.somenteVencidos === 'true',
      incluirNominais: q.incluirNominais === 'true',
      page: typeof q.page === 'string' ? Number.parseInt(q.page, 10) : 1,
      pageSize: typeof q.pageSize === 'string' ? Number.parseInt(q.pageSize, 10) : 20,
      role: req.sessionUser!.role,
      actorName: req.sessionUser!.nome,
    });
    res.json(result);
  });

  app.get('/api/tickets/:key', authAny, async (req: AuthenticatedRequest, res) => {
    const key = String(req.params.key || '').trim();
    const full = await engine.getQueue({
      incluirNominais: true,
      pageSize: 50,
      role: req.sessionUser!.role,
      actorName: req.sessionUser!.nome,
    });
    const item = full.items.find((i) => i.chamado.key === key);
    if (!item) {
      res.status(404).json({ error: `Chamado ${key} não encontrado.` });
      return;
    }
    res.json(item);
  });

  app.post('/api/tickets/:key/actions', authAny, async (req: AuthenticatedRequest, res) => {
    const key = String(req.params.key || '').trim();
    const action = req.body?.action as TicketActionType;
    const validActions: TicketActionType[] = [
      'reconhecer',
      'assumir',
      'registrar_providencia',
      'informar_atualizacao',
      'adiar',
      'escalar',
      'resolver',
    ];
    if (!validActions.includes(action)) {
      res.status(400).json({ error: 'Ação operacional inválida.' });
      return;
    }

    const origem = req.body?.evidenciaOrigem as EvidenceOrigin | undefined;
    if (
      origem !== undefined &&
      origem !== 'jira' &&
      origem !== 'chatwoot' &&
      origem !== 'validacao_humana'
    ) {
      res.status(400).json({ error: 'Origem de evidência inválida.' });
      return;
    }

    const result = await engine.executeTicketAction({
      key,
      action,
      actor: req.sessionUser!.nome,
      role: req.sessionUser!.role,
      nota: typeof req.body?.nota === 'string' ? req.body.nota : undefined,
      protocolo: typeof req.body?.protocolo === 'string' ? req.body.protocolo : undefined,
      evidenciaOrigem: origem,
      evidenciaReferencia:
        typeof req.body?.evidenciaReferencia === 'string'
          ? req.body.evidenciaReferencia
          : undefined,
      minutosAtualizacao:
        typeof req.body?.minutosAtualizacao === 'number'
          ? req.body.minutosAtualizacao
          : undefined,
      expectedVersion:
        typeof req.body?.expectedVersion === 'number' ? req.body.expectedVersion : undefined,
    });

    res.status(result.status).json(result);
  });

  // === 4. Correlation Confirmation / Rejection ===
  app.post('/api/correlations/:id/confirm', authAny, async (req: AuthenticatedRequest, res) => {
    const id = String(req.params.id || '').trim();
    const chamadoKey = String(req.body?.chamadoKey || '').trim();
    if (!chamadoKey) {
      res.status(400).json({ error: 'chamadoKey é obrigatório para confirmar vínculo.' });
      return;
    }

    const nowUtc = clock.now();
    const nowIso = nowUtc.toISOString();

    try {
      await repo.updateEntitiesTransaction((draft) => {
        const corr = draft.correlacoes.find((c) => c.id === id);
        if (!corr) {
          throw Object.assign(new Error(`Correlação ${id} não encontrada.`), { httpStatus: 404 });
        }
        const chamado = draft.chamados.find((c) => c.key === chamadoKey);
        if (!chamado) {
          throw Object.assign(new Error(`Chamado ${chamadoKey} não encontrado.`), {
            httpStatus: 404,
          });
        }
        corr.chamadoId = chamado.id;
        corr.chamadoKey = chamado.key;
        corr.estadoConfirmacao = 'confirmada';
        corr.confirmadoPor = req.sessionUser!.nome;
        corr.confirmadoEmIso = nowIso;
        chamado.vinculoAmbiguo = false;
        chamado.ultimaMsgChatwootIso = corr.criadoEmIso;

        draft.auditoria.unshift({
          id: `aud-${Date.now()}`,
          horaIso: nowIso,
          horaLabel: formatSaoPauloTime(nowUtc),
          ator: req.sessionUser!.nome,
          perfil: req.sessionUser!.role,
          entidade: chamado.key,
          acao: 'Correlação Chatwoot confirmada',
          detalhe: `Mensagem #${corr.chatwootMessageId} vinculada manualmente a ${chamado.key}.`,
          aceita: true,
        });
      });

      res.json({ ok: true, message: `Vínculo confirmado para ${chamadoKey}.` });
    } catch (err) {
      const status =
        typeof (err as { httpStatus?: number })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Erro ao confirmar.' });
    }
  });

  app.post('/api/correlations/:id/reject', authAny, async (req: AuthenticatedRequest, res) => {
    const id = String(req.params.id || '').trim();
    const nowUtc = clock.now();
    const nowIso = nowUtc.toISOString();

    try {
      await repo.updateEntitiesTransaction((draft) => {
        const corr = draft.correlacoes.find((c) => c.id === id);
        if (!corr) {
          throw Object.assign(new Error(`Correlação ${id} não encontrada.`), { httpStatus: 404 });
        }
        corr.estadoConfirmacao = 'rejeitada';
        corr.confirmadoPor = req.sessionUser!.nome;
        corr.confirmadoEmIso = nowIso;

        draft.auditoria.unshift({
          id: `aud-${Date.now()}`,
          horaIso: nowIso,
          horaLabel: formatSaoPauloTime(nowUtc),
          ator: req.sessionUser!.nome,
          perfil: req.sessionUser!.role,
          entidade: `CW-${corr.chatwootConversationId}`,
          acao: 'Correlação Chatwoot rejeitada',
          detalhe: `Sugestão de vínculo para mensagem #${corr.chatwootMessageId} rejeitada.`,
          aceita: true,
        });
      });

      res.json({ ok: true, message: 'Vínculo pendente rejeitado.' });
    } catch (err) {
      const status =
        typeof (err as { httpStatus?: number })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Erro ao rejeitar.' });
    }
  });

  // === 5. Webhooks (Teams Bidirectional, Chatwoot, n8n Ingest) ===
  app.post('/api/webhooks/teams-reply', async (req, res) => {
    const secretCheck = verifyWebhookSecret(
      req.header('x-teams-webhook-secret'),
      cfg.teamsWebhookSecret,
    );
    if (!secretCheck.ok) {
      res.status(401).json({ error: secretCheck.reason });
      return;
    }

    const senderExternalId = String(
      req.body?.senderExternalId || req.body?.from?.aadObjectId || req.body?.from?.id || '',
    ).trim();

    if (!senderExternalId) {
      await repo.addAudit({
        horaIso: clock.now().toISOString(),
        horaLabel: formatSaoPauloTime(clock.now()),
        ator: 'Webhook Teams',
        perfil: 'sistema',
        entidade: 'Identidade Teams',
        acao: 'Webhook rejeitado',
        detalhe: 'Identificador externo (senderExternalId / aadObjectId) ausente.',
        aceita: false,
      });
      res.status(403).json({
        error:
          'O webhook exige senderExternalId (AAD Object ID / Teams User ID) vinculado a um usuário ativo.',
      });
      return;
    }

    const mappedUser = await repo.findUserByTeamsId(senderExternalId);
    if (!mappedUser || !mappedUser.ativo) {
      await repo.addAudit({
        horaIso: clock.now().toISOString(),
        horaLabel: formatSaoPauloTime(clock.now()),
        ator: sanitizeForLog(senderExternalId, 80),
        perfil: 'sistema',
        entidade: 'Identidade Teams',
        acao: 'Identidade Teams não vinculada',
        detalhe: `teams_user_id "${sanitizeForLog(senderExternalId, 80)}" não encontrado entre usuários ativos.`,
        aceita: false,
      });
      res.status(403).json({
        error: `Usuário Teams "${sanitizeForLog(senderExternalId, 80)}" não vinculado ou inativo.`,
      });
      return;
    }

    const verifiedSenderName = mappedUser.nome;
    const messageId = typeof req.body?.messageId === 'string' ? req.body.messageId.trim() : '';
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const conversationId =
      typeof req.body?.conversationId === 'string' ? req.body.conversationId.trim() : undefined;
    const replyToMessageId =
      typeof req.body?.replyToMessageId === 'string' ? req.body.replyToMessageId.trim() : undefined;
    const chamadoKeyHint =
      typeof req.body?.chamadoKey === 'string' ? req.body.chamadoKey.trim() : undefined;

    if (!messageId || !text || !verifiedSenderName) {
      res.status(400).json({ error: 'messageId, text e remetente verificado são obrigatórios.' });
      return;
    }

    const waitForResult =
      req.query.wait === 'true' || req.body?.waitForResult === true;

    const result = await engine.processTeamsReply({
      conversationId,
      replyToMessageId,
      chamadoKeyHint,
      messageId,
      verifiedSenderName,
      senderRole: mappedUser.role,
      senderExternalId,
      text,
      waitForResult,
    });
    res.status(result.status).json(result);
  });

  app.get('/api/inbox/:id', authAny, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const inbox = await repo.getInboxEventById(id);
    if (!inbox) {
      res.status(404).json({ error: `Evento de caixa de entrada ${id} não encontrado.` });
      return;
    }
    res.json({
      id: inbox.id,
      dedupKey: inbox.dedupKey,
      origem: inbox.origem,
      chamadoKey: inbox.chamadoKey,
      acionamentoId: inbox.acionamentoId,
      senderName: inbox.senderName,
      senderExternalId: inbox.senderExternalId,
      estado: inbox.estado,
      llmJobId: inbox.llmJobId,
      erro: inbox.erro,
      recebidoEmIso: inbox.recebidoEmIso,
      aplicadoEmIso: inbox.aplicadoEmIso,
    });
  });

  app.post('/api/webhooks/chatwoot', async (req, res) => {
    const secretCheck = verifyWebhookSecret(
      req.header('x-chatwoot-webhook-secret') || req.header('x-n8n-webhook-secret'),
      cfg.n8nWebhookSecret,
    );
    if (!secretCheck.ok) {
      res.status(401).json({ error: secretCheck.reason });
      return;
    }

    const conversationId = String(req.body?.conversationId || '').trim();
    const messageId = String(req.body?.messageId || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!conversationId || !messageId || !text) {
      res.status(400).json({ error: 'conversationId, messageId e text são obrigatórios.' });
      return;
    }

    const result = await engine.ingestChatwootMessage({
      accountId: String(req.body?.accountId || cfg.chatwootAccountId || '1'),
      conversationId,
      messageId,
      parentMessageId: req.body?.parentMessageId ? String(req.body.parentMessageId) : null,
      author: sanitizeForLog(String(req.body?.author || 'Operadora'), 80),
      text,
      createdAtUtc:
        typeof req.body?.createdAtUtc === 'string'
          ? req.body.createdAtUtc
          : clock.now().toISOString(),
      structuredJiraKey: req.body?.structuredJiraKey ? String(req.body.structuredJiraKey) : null,
    });
    res.json(result);
  });

  app.post('/api/integrations/n8n/ingest', async (req, res) => {
    const secretCheck = verifyWebhookSecret(
      req.header('x-n8n-webhook-secret'),
      cfg.n8nWebhookSecret,
    );
    if (!secretCheck.ok) {
      res.status(401).json({ error: secretCheck.reason });
      return;
    }

    const result = await engine.ingestN8nEvent((req.body || {}) as Record<string, unknown>);
    res.status(result.status).json(result);
  });

  // === 7. Sync & Background Cycle ===
  app.post('/api/sync', authAny, async (req: AuthenticatedRequest, res) => {
    const result = await engine.syncNow(req.sessionUser!.nome, req.sessionUser!.role);
    res.json(result);
  });

  // === 8. Rules & Escalation Policy ===
  app.get('/api/rules', authAny, async (_req, res) => {
    const snap = await repo.getSnapshot();
    res.json({ regras: snap.regras });
  });

  app.post('/api/rules', authCoord, async (req: AuthenticatedRequest, res) => {
    const body = req.body as Partial<QaRule>;
    if (!body.nome || !body.condicaoDeteccao) {
      res.status(400).json({ error: 'Nome e condição de detecção são obrigatórios.' });
      return;
    }

    const nowUtc = clock.now();
    const nowIso = nowUtc.toISOString();
    let createdRule: QaRule | null = null;
    let updatedRules: QaRule[] = [];

    await repo.updateEntitiesTransaction((draft) => {
      const newRule: QaRule = {
        id: `R-${String(draft.regras.length + 10).padStart(2, '0')}`,
        versao: 'v1.0',
        vigenciaInicio: nowIso.slice(0, 10),
        vigenciaFim: typeof body.vigenciaFim === 'string' && body.vigenciaFim ? body.vigenciaFim : null,
        nome: sanitizeForLog(body.nome!, 120),
        condicaoDeteccao: sanitizeForLog(body.condicaoDeteccao!, 200),
        prioridadesAplicaveis:
          Array.isArray(body.prioridadesAplicaveis) && body.prioridadesAplicaveis.length > 0
            ? body.prioridadesAplicaveis
            : ['Crítico', 'Atenção'],
        clientesAplicaveis:
          Array.isArray(body.clientesAplicaveis) && body.clientesAplicaveis.length > 0
            ? body.clientesAplicaveis
            : ['Todos'],
        operadorasAplicaveis:
          Array.isArray(body.operadorasAplicaveis) && body.operadorasAplicaveis.length > 0
            ? body.operadorasAplicaveis
            : ['Todas'],
        prazoReconhecimentoMin: Math.max(1, Number(body.prazoReconhecimentoMin) || 5),
        prazoTratamentoMin: Math.max(5, Number(body.prazoTratamentoMin) || 20),
        intervaloCobrancaMin: Math.max(2, Number(body.intervaloCobrancaMin) || 10),
        limiteCobrancas: Math.max(1, Number(body.limiteCobrancas) || 2),
        matrizEscalonamento: sanitizeForLog(
          body.matrizEscalonamento || 'Plantonista → Substituto → Coordenador',
          160,
        ),
        escalarParaPerfil: body.escalarParaPerfil === 'Substituto' ? 'Substituto' : 'Coordenador',
        criterioResolucao: sanitizeForLog(
          body.criterioResolucao || 'Evidência verificada (Jira/Chatwoot/Humana)',
          160,
        ),
        ativa: true,
        disparosTurno: 0,
      };
      draft.regras.push(newRule);
      createdRule = newRule;
      updatedRules = draft.regras;
      draft.auditoria.unshift({
        id: `aud-${Date.now()}`,
        horaIso: nowIso,
        horaLabel: formatSaoPauloTime(nowUtc),
        ator: req.sessionUser!.nome,
        perfil: req.sessionUser!.role,
        entidade: newRule.id,
        acao: 'Regra criada',
        detalhe: `Nova regra "${newRule.nome}" (${newRule.versao}) cadastrada.`,
        aceita: true,
      });
    });

    res.status(201).json({ rule: createdRule, regras: updatedRules });
  });

  app.patch('/api/rules/:id', authCoord, async (req: AuthenticatedRequest, res) => {
    const id = String(req.params.id || '');
    const nowUtc = clock.now();
    const nowIso = nowUtc.toISOString();
    let updatedRule: QaRule | null = null;
    let updatedRules: QaRule[] = [];

    try {
      await repo.updateEntitiesTransaction((draft) => {
        const rule = draft.regras.find((r) => r.id === id);
        if (!rule) {
          throw Object.assign(new Error(`Regra ${id} não encontrada.`), { httpStatus: 404 });
        }
        if (typeof req.body?.ativa === 'boolean') rule.ativa = req.body.ativa;
        if (typeof req.body?.prazoReconhecimentoMin === 'number') {
          rule.prazoReconhecimentoMin = Math.max(1, req.body.prazoReconhecimentoMin);
        }
        if (typeof req.body?.prazoTratamentoMin === 'number') {
          rule.prazoTratamentoMin = Math.max(5, req.body.prazoTratamentoMin);
        }
        const minor = Number.parseInt(rule.versao.split('.')[1] || '0', 10) + 1;
        rule.versao = `${rule.versao.split('.')[0]}.${minor}`;
        updatedRule = rule;
        updatedRules = draft.regras;
        draft.auditoria.unshift({
          id: `aud-${Date.now()}`,
          horaIso: nowIso,
          horaLabel: formatSaoPauloTime(nowUtc),
          ator: req.sessionUser!.nome,
          perfil: req.sessionUser!.role,
          entidade: rule.id,
          acao: 'Regra atualizada',
          detalhe: `Regra ${rule.id} atualizada para ${rule.versao} (ativa=${rule.ativa}).`,
          aceita: true,
        });
      });

      res.json({ rule: updatedRule, regras: updatedRules });
    } catch (err) {
      const status =
        typeof (err as { httpStatus?: number })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Erro ao atualizar regra.' });
    }
  });

  // === 9. Shift, Maintenance, Integrations, Audit & Handoff ===
  app.get('/api/shift', authAny, async (_req, res) => {
    const snap = await repo.getSnapshot();
    res.json({
      escala: snap.escala,
      janelasManutencao: snap.janelasManutencao,
    });
  });

  app.post('/api/shift/maintenance', authCoord, async (req: AuthenticatedRequest, res) => {
    const { operadora, circuito, inicioLabel, fimLabel, descricao, suprimirAlertas } = req.body || {};
    if (!operadora || !circuito) {
      res.status(400).json({ error: 'Operadora e circuito são obrigatórios.' });
      return;
    }

    const nowUtc = clock.now();
    const parseClockToUtc = (label: unknown, ref: Date, fallbackHour: number): string => {
      const raw = String(label || '');
      const m = raw.match(/([01]?\d|2[0-3]):([0-5]\d)/);
      if (m) {
        return resolveAbsoluteSaoPauloTimeToUtc(
          ref,
          Number.parseInt(m[1], 10),
          Number.parseInt(m[2], 10),
        ).toISOString();
      }
      return resolveAbsoluteSaoPauloTimeToUtc(ref, fallbackHour, 0).toISOString();
    };

    const inicioIso =
      typeof req.body?.inicioIso === 'string'
        ? req.body.inicioIso
        : parseClockToUtc(inicioLabel, nowUtc, 2);
    const fimIso =
      typeof req.body?.fimIso === 'string'
        ? req.body.fimIso
        : parseClockToUtc(fimLabel, new Date(inicioIso), 6);

    let list: unknown[] = [];
    await repo.updateEntitiesTransaction((draft) => {
      draft.janelasManutencao.unshift({
        id: `mw-${Date.now()}`,
        operadora: sanitizeForLog(String(operadora), 60),
        circuito: sanitizeForLog(String(circuito), 60),
        inicioIso,
        fimIso,
        inicioLabel: formatSaoPauloTime(inicioIso),
        fimLabel: formatSaoPauloTime(fimIso),
        descricao: sanitizeForLog(String(descricao || 'Janela programada'), 160),
        suprimirAlertas: Boolean(suprimirAlertas),
      });
      list = draft.janelasManutencao;
      draft.auditoria.unshift({
        id: `aud-${Date.now()}`,
        horaIso: nowUtc.toISOString(),
        horaLabel: formatSaoPauloTime(nowUtc),
        ator: req.sessionUser!.nome,
        perfil: req.sessionUser!.role,
        entidade: 'Escala / Janela',
        acao: 'Janela de manutenção cadastrada',
        detalhe: `${operadora} (${circuito}) — ${formatSaoPauloTime(inicioIso)} até ${formatSaoPauloTime(fimIso)}.`,
        aceita: true,
      });
    });

    res.status(201).json({ janelasManutencao: list });
  });

  app.post('/api/integrations/ollama/probe', authAny, async (_req, res) => {
    const diagnostic = await llmQueue.runDiagnosticProbe();
    const telemetry = await llmQueue.getTelemetry();
    res.json({ diagnostic, telemetry });
  });

  app.get('/api/integrations', authAny, async (_req, res) => {
    const snap = await repo.getSnapshot();
    const integracoes = await engine.getIntegrationStatuses();
    const llm = await llmQueue.getTelemetry();
    const inboxRaw = await repo.listInboxEvents(25);
    res.json({
      integracoes,
      llm,
      retryQueue: snap.outbox,
      agentLogs: snap.agentLogs,
      correlacoes: snap.correlacoes,
      inboxEventos: inboxRaw.map((e) => ({
        id: e.id,
        dedupKey: e.dedupKey,
        origem: e.origem,
        chamadoKey: e.chamadoKey,
        acionamentoId: e.acionamentoId,
        senderName: e.senderName,
        senderExternalId: e.senderExternalId,
        estado: e.estado,
        llmJobId: e.llmJobId,
        erro: e.erro,
        recebidoEmIso: e.recebidoEmIso,
        aplicadoEmIso: e.aplicadoEmIso,
      })),
    });
  });

  app.get('/api/audit', authAny, async (req, res) => {
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const data = await repo.getAuditLogs(page, 25);
    res.json({ items: data.items, total: data.total, page });
  });

  app.get('/api/handoff', authAny, async (_req, res) => {
    const snap = await repo.getSnapshot();
    res.json(snap.handoff);
  });

  app.post('/api/handoff', authAny, async (req: AuthenticatedRequest, res) => {
    const obs =
      typeof req.body?.observacoes === 'string' ? sanitizeForLog(req.body.observacoes, 600) : '';
    const nowUtc = clock.now();
    const nowIso = nowUtc.toISOString();
    let updatedHandoff: unknown = null;

    await repo.updateEntitiesTransaction((draft) => {
      draft.handoff.observacoes = obs;
      draft.handoff.atualizadoEmLabel = formatSaoPauloTime(nowUtc);
      updatedHandoff = draft.handoff;
      draft.auditoria.unshift({
        id: `aud-${Date.now()}`,
        horaIso: nowIso,
        horaLabel: formatSaoPauloTime(nowUtc),
        ator: req.sessionUser!.nome,
        perfil: req.sessionUser!.role,
        entidade: 'Passagem de turno',
        acao: 'Registro atualizado',
        detalhe: 'Notas de passagem de turno persistidas.',
        aceita: true,
      });
    });

    res.json(updatedHandoff);
  });

  return { app, cfg, repo, clock, llmQueue, outboxWorker, engine };
}
