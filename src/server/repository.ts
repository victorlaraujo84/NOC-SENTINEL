import { Pool, type PoolClient } from 'pg';
import type {
  AcionamentoTeams,
  AgentExecutionLog,
  AlertaDesvio,
  AuditLogEntry,
  Chamado,
  ExternalDeliveryState,
  HandoffReportDTO,
  InboxEventState,
  LlmInterpretation,
  MaintenanceWindow,
  MessageCorrelation,
  OutboxActionItem,
  QaRule,
  ShiftMember,
  UserRole,
} from '../shared/contracts.ts';
import { formatSaoPauloTime } from '../shared/time.ts';
import { hashPasswordScrypt, sanitizeForLog } from './auth.ts';
import { validateDatabaseUrlFormat } from './config.ts';
import { runMigrations } from './db/migrations.ts';
import {
  buildDefaultRules,
  createEmptySnapshot,
  type NocDataSnapshot,
} from './types.ts';

export interface StoredUser {
  id: string;
  nome: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  canalTeams: string;
  teamsUserId?: string | null;
  ativo: boolean;
}

export interface PersistentLlmJob {
  id: string;
  inboxEventId: string | null;
  taskType: 'teams_reply' | 'chatwoot_qa';
  chamadoKey: string;
  acionamentoId: string | null;
  autor: string;
  mensagem: string;
  contextoPrompt: string | null;
  promptVersao: string | null;
  schemaVersao: string | null;
  modeloConfig: Record<string, unknown> | null;
  status: 'pending' | 'running' | 'completed' | 'failed';
  resultadoLlm: LlmInterpretation | null;
  resultadoFallback: LlmInterpretation | null;
  erro: string | null;
  doneReason: string | null;
  evalCount: number | null;
  promptEvalCount: number | null;
  filaEsperaMs: number | null;
  inferenciaMs: number | null;
  latenciaMs: number | null;
  criadoEmIso: string;
  atualizadoEmIso: string;
}

export interface PersistentInboxEvent {
  id: string;
  dedupKey: string;
  origem: 'teams' | 'chatwoot' | 'n8n';
  chamadoId: string | null;
  chamadoKey: string | null;
  acionamentoId: string | null;
  teamsConversationId: string | null;
  teamsReplyToId: string | null;
  externalMessageId: string;
  senderName: string;
  senderExternalId: string | null;
  rawPayload: Record<string, unknown>;
  contextSnapshot: Record<string, unknown> | null;
  llmJobId: string | null;
  estado: InboxEventState;
  lockedBy: string | null;
  lockedUntilIso: string | null;
  tentativas: number;
  erro: string | null;
  recebidoEmIso: string;
  aplicadoEmIso: string | null;
  atualizadoEmIso: string;
}

export interface TransactionFinalizeOptions {
  inboxFinalize?: {
    inboxEventId: string;
    dedupKey: string;
    estado: 'aplicado' | 'rejeitado' | 'falha';
    dedupStatus: 'completed' | 'failed';
    erro?: string | null;
    nowUtcIso: string;
  };
  completeDedupKey?: string;
}

export interface LlmJobStatsResult {
  pending: number;
  inboxPending: number;
  running: string | null;
  totalProcessed: number;
  totalFailures: number;
  totalFallbacks: number;
  avgWaitMs: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  lastValidAt: string | null;
  lastDoneReason: string | null;
  lastError: string | null;
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class PersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersistenceError';
  }
}

export interface DedupBeginResult {
  allowed: boolean;
  existingStatus?: 'processing' | 'completed' | 'failed';
}

export interface NocRepository {
  readonly isPostgres: boolean;
  initialize(): Promise<void>;
  ping(): Promise<boolean>;

  // Auth / Users
  countUsers(): Promise<number>;
  findUserByEmail(email: string): Promise<StoredUser | null>;
  findUserByTeamsId(teamsUserId: string): Promise<StoredUser | null>;
  createUser(params: {
    nome: string;
    email: string;
    password: string;
    role: UserRole;
    canalTeams: string;
    teamsUserId?: string | null;
  }): Promise<StoredUser>;

  // Snapshot / Queries
  getSnapshot(): Promise<NocDataSnapshot>;
  getAuditLogs(page: number, pageSize: number): Promise<{ items: AuditLogEntry[]; total: number }>;

  // Atomic updates with optimistic versioning & optional atomic inbox/dedup completion
  updateEntitiesTransaction(
    fn: (draft: NocDataSnapshot) => void | Promise<void>,
    options?: TransactionFinalizeOptions,
  ): Promise<void>;

  // Deduplication lifecycle
  beginDedupEvent(dedupKey: string, origem: string): Promise<DedupBeginResult>;
  completeDedupEvent(dedupKey: string): Promise<void>;
  failDedupEvent(dedupKey: string, error: string): Promise<void>;

  // Durable Inbox + Deferred Promotion
  listInboxEvents(limit?: number): Promise<PersistentInboxEvent[]>;
  getInboxEventById(id: string): Promise<PersistentInboxEvent | null>;
  createInboxAndLlmJob(params: {
    dedupKey: string;
    origem: string;
    inbox: Omit<
      PersistentInboxEvent,
      'lockedBy' | 'lockedUntilIso' | 'tentativas' | 'erro' | 'aplicadoEmIso' | 'atualizadoEmIso'
    >;
    llmJob: Omit<
      PersistentLlmJob,
      | 'status'
      | 'resultadoLlm'
      | 'resultadoFallback'
      | 'erro'
      | 'doneReason'
      | 'evalCount'
      | 'promptEvalCount'
      | 'filaEsperaMs'
      | 'inferenciaMs'
      | 'latenciaMs'
      | 'atualizadoEmIso'
    > | null;
  }): Promise<{
    deduplicated: boolean;
    existingStatus?: string;
    inbox?: PersistentInboxEvent;
    llmJob?: PersistentLlmJob | null;
  }>;
  promoteDeferredInboxToLlmQueue(maxPending: number): Promise<number>;
  claimReadyInboxEventForApplication(
    owner: string,
    leaseSeconds: number,
  ): Promise<{ inbox: PersistentInboxEvent; llmJob: PersistentLlmJob | null } | null>;
  markInboxInferenceCompleted(inboxEventId: string, llmJobId: string): Promise<void>;
  releaseInboxLock(inboxEventId: string, error?: string | null, markFailed?: boolean): Promise<void>;

  // Monitor lock (prevents concurrent background runs)
  acquireMonitorLock(lockName: string, owner: string, ttlSeconds: number): Promise<boolean>;
  releaseMonitorLock(lockName: string, owner: string): Promise<void>;

  // Outbox
  listPendingOutbox(nowIso: string): Promise<OutboxActionItem[]>;
  updateOutboxResult(
    id: string,
    patch: {
      estado: ExternalDeliveryState;
      tentativas: number;
      proximaTentativaIso: string;
      erro: string | null;
      externalId: string | null;
    },
  ): Promise<void>;

  // Persistent LLM queue
  enqueueLlmJob(
    job: Omit<
      PersistentLlmJob,
      | 'status'
      | 'resultadoLlm'
      | 'resultadoFallback'
      | 'erro'
      | 'doneReason'
      | 'evalCount'
      | 'promptEvalCount'
      | 'filaEsperaMs'
      | 'inferenciaMs'
      | 'latenciaMs'
      | 'atualizadoEmIso'
    >,
  ): Promise<PersistentLlmJob>;
  recoverInterruptedLlmJobs(leaseSeconds?: number): Promise<{
    jobsRecovered: number;
    inboxUnlocked: number;
    staleDedupReset: number;
  }>;
  claimNextPendingLlmJob(owner?: string, leaseSeconds?: number): Promise<PersistentLlmJob | null>;
  finishLlmJob(
    id: string,
    patch: {
      status: 'completed' | 'failed';
      resultadoLlm: LlmInterpretation | null;
      resultadoFallback: LlmInterpretation | null;
      erro: string | null;
      doneReason?: string | null;
      evalCount?: number | null;
      promptEvalCount?: number | null;
      filaEsperaMs?: number | null;
      inferenciaMs?: number | null;
      latenciaMs: number | null;
    },
  ): Promise<void>;
  getLlmJobStats(): Promise<LlmJobStatsResult>;

  // Audit
  addAudit(entry: Omit<AuditLogEntry, 'id'>): Promise<void>;
}

// =============================================================================
// 1. REAL POSTGRESQL REPOSITORY (Strict transactions, migrations, optimistic lock)
// =============================================================================
export class PostgresNocRepository implements NocRepository {
  readonly isPostgres = true;
  private pool: Pool;
  private lastSyncUtc: string | null = null;
  private lastMonitorUtc: string | null = null;

  constructor(databaseUrl: string) {
    const check = validateDatabaseUrlFormat(databaseUrl);
    if (!check.valid) {
      throw new PersistenceError(check.reason || 'DATABASE_URL inválida.');
    }
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 8, // Keep pool small for 16 GB RAM host
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  async initialize(): Promise<void> {
    await runMigrations(this.pool);
    // Ensure default handoff row exists if empty, without inserting mock tickets!
    const client = await this.pool.connect();
    try {
      await client.query(`
        INSERT INTO passagem_turno (id, turno_origem, turno_destino, responsavel_atual, proximo_plantonista, coordenador, observacoes)
        VALUES (1, 'Noturno (22:00–06:00 BRT)', 'Diurno (06:00–14:00 BRT)', '—', '—', '—', '')
        ON CONFLICT (id) DO NOTHING;
      `);
      // Seed default QA rules ONLY if regras_qa is completely empty (config, not fake incidents)
      const rulesCount = await client.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM regras_qa');
      if (Number(rulesCount.rows[0]?.cnt || '0') === 0) {
        for (const r of buildDefaultRules()) {
          await client.query(
            `INSERT INTO regras_qa (id, versao, vigencia_inicio, vigencia_fim, nome, condicao_deteccao,
              prioridades_aplicaveis, clientes_aplicaveis, operadoras_aplicaveis,
              prazo_reconhecimento_min, prazo_tratamento_min, intervalo_cobranca_min, limite_cobrancas,
              matriz_escalonamento, escalar_para_perfil, criterio_resolucao, ativa, disparos_turno)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,0)
             ON CONFLICT (id) DO NOTHING`,
            [
              r.id,
              r.versao,
              r.vigenciaInicio,
              r.vigenciaFim,
              r.nome,
              r.condicaoDeteccao,
              JSON.stringify(r.prioridadesAplicaveis),
              JSON.stringify(r.clientesAplicaveis),
              JSON.stringify(r.operadorasAplicaveis),
              r.prazoReconhecimentoMin,
              r.prazoTratamentoMin,
              r.intervaloCobrancaMin,
              r.limiteCobrancas,
              r.matrizEscalonamento,
              r.escalarParaPerfil,
              r.criterioResolucao,
              r.ativa,
            ],
          );
        }
      }
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async countUsers(): Promise<number> {
    const res = await this.pool.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM usuarios WHERE ativo = TRUE');
    return Number.parseInt(res.rows[0]?.cnt || '0', 10);
  }

  async findUserByEmail(email: string): Promise<StoredUser | null> {
    const res = await this.pool.query<{
      id: string;
      nome: string;
      email: string;
      password_hash: string;
      role: UserRole;
      canal_teams: string;
      teams_user_id: string | null;
      ativo: boolean;
    }>(
      'SELECT id, nome, email, password_hash, role, canal_teams, teams_user_id, ativo FROM usuarios WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      nome: row.nome,
      email: row.email,
      passwordHash: row.password_hash,
      role: row.role,
      canalTeams: row.canal_teams,
      teamsUserId: row.teams_user_id,
      ativo: row.ativo,
    };
  }

  async findUserByTeamsId(teamsUserId: string): Promise<StoredUser | null> {
    if (!teamsUserId.trim()) return null;
    const res = await this.pool.query<{
      id: string;
      nome: string;
      email: string;
      password_hash: string;
      role: UserRole;
      canal_teams: string;
      teams_user_id: string | null;
      ativo: boolean;
    }>(
      'SELECT id, nome, email, password_hash, role, canal_teams, teams_user_id, ativo FROM usuarios WHERE teams_user_id = $1 AND ativo = TRUE LIMIT 1',
      [teamsUserId.trim()],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      nome: row.nome,
      email: row.email,
      passwordHash: row.password_hash,
      role: row.role,
      canalTeams: row.canal_teams,
      teamsUserId: row.teams_user_id,
      ativo: row.ativo,
    };
  }

  async createUser(params: {
    nome: string;
    email: string;
    password: string;
    role: UserRole;
    canalTeams: string;
    teamsUserId?: string | null;
  }): Promise<StoredUser> {
    const id = `usr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const passwordHash = hashPasswordScrypt(params.password);
    const cleanTeamsId = params.teamsUserId?.trim() || null;
    await this.pool.query(
      `INSERT INTO usuarios (id, nome, email, password_hash, role, canal_teams, teams_user_id, ativo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)`,
      [id, params.nome, params.email, passwordHash, params.role, params.canalTeams, cleanTeamsId],
    );
    return {
      id,
      nome: params.nome,
      email: params.email,
      passwordHash,
      role: params.role,
      canalTeams: params.canalTeams,
      teamsUserId: cleanTeamsId,
      ativo: true,
    };
  }

  private async readSnapshotFromClient(client: PoolClient): Promise<NocDataSnapshot> {
    const chamadosRes = await client.query('SELECT * FROM chamados ORDER BY abertura_em DESC');
    const alertasRes = await client.query('SELECT * FROM alertas_desvio ORDER BY criado_em DESC');
    const acionRes = await client.query('SELECT * FROM acionamentos_teams ORDER BY enviado_em DESC');
    const eventosRes = await client.query('SELECT * FROM acionamento_eventos ORDER BY hora ASC');
    const regrasRes = await client.query('SELECT * FROM regras_qa ORDER BY id ASC');
    const escalaRes = await client.query('SELECT * FROM escala_plantao ORDER BY id ASC');
    const mwRes = await client.query('SELECT * FROM janelas_manutencao ORDER BY inicio_em DESC');
    const corrRes = await client.query('SELECT * FROM correlacoes_mensagens ORDER BY criado_em DESC');
    const outboxRes = await client.query('SELECT * FROM outbox_acoes_externas ORDER BY criado_em DESC LIMIT 100');
    const audRes = await client.query('SELECT * FROM auditoria_acoes ORDER BY hora DESC LIMIT 100');
    const llmRes = await client.query('SELECT * FROM llm_jobs ORDER BY criado_em DESC LIMIT 40');
    const handoffRes = await client.query('SELECT * FROM passagem_turno WHERE id = 1');

    const eventosByAcion = new Map<string, AcionamentoTeams['eventos']>();
    for (const ev of eventosRes.rows) {
      const list = eventosByAcion.get(ev.acionamento_id) || [];
      list.push({
        id: ev.id,
        horaIso: new Date(ev.hora).toISOString(),
        horaLabel: ev.hora_label,
        origem: ev.origem,
        autor: ev.autor,
        texto: ev.texto,
        tipo: ev.tipo,
        deliveryState: ev.delivery_state || undefined,
        externalId: ev.external_id || null,
      });
      eventosByAcion.set(ev.acionamento_id, list);
    }

    const chamados: Chamado[] = chamadosRes.rows.map((r) => ({
      id: r.id,
      key: r.jira_key,
      chatwootConversationId: r.chatwoot_conversation_id,
      titulo: r.titulo,
      cliente: r.cliente,
      circuito: r.circuito,
      operadora: r.operadora,
      prioridade: r.prioridade,
      analistaResponsavel: r.analista_responsavel,
      protocoloRelatado: r.protocolo_relatado,
      protocoloVerificado: r.protocolo_verificado,
      evidenciaVerificada: Boolean(r.evidencia_verificada),
      evidenciaOrigem: r.evidencia_origem,
      evidenciaReferencia: r.evidencia_referencia,
      evidenciaValidadaPor: r.evidencia_validada_por,
      evidenciaValidadaEmUtc: r.evidencia_validada_em
        ? new Date(r.evidencia_validada_em).toISOString()
        : null,
      vinculoAmbiguo: Boolean(r.vinculo_ambiguo),
      slaConsumidoPercent: r.sla_consumido_percent,
      slaVenceEmIso: new Date(r.sla_vence_em).toISOString(),
      aberturaEmIso: new Date(r.abertura_em).toISOString(),
      ultimaAtualizacaoJiraIso: new Date(r.ultima_atualizacao_jira).toISOString(),
      ultimaMsgChatwootIso: new Date(r.ultima_msg_chatwoot).toISOString(),
      jiraUrl: r.jira_url,
      chatwootUrl: r.chatwoot_url,
      emFilaUrgencia: Boolean(r.em_fila_urgencia),
      periodo: r.periodo,
      incidenteJiraEncerrado: Boolean(r.incidente_jira_encerrado),
      version: r.version,
    }));

    const alertas: AlertaDesvio[] = alertasRes.rows.map((r) => ({
      id: r.id,
      chamadoId: r.chamado_id,
      dedupKey: r.dedup_key,
      regraId: r.regra_id,
      regraVersao: r.regra_versao,
      tipoDesvio: r.tipo_desvio,
      resumoCurto: r.resumo_curto,
      descricaoCompleta: r.descricao_completa,
      criticidade: r.criticidade,
      fatosRegistrados: Array.isArray(r.fatos_registrados) ? r.fatos_registrados : [],
      inferenciaLlm: r.inferencia_llm,
      informacaoAusente: r.informacao_ausente,
      status: r.status,
      criadoEmIso: new Date(r.criado_em).toISOString(),
      adiadoAteIso: r.adiado_ate ? new Date(r.adiado_ate).toISOString() : null,
      justificativaAdiamento: r.justificativa_adiamento,
      resolvidoPor: r.resolvido_por,
      resolvidoEmIso: r.resolvido_em ? new Date(r.resolvido_em).toISOString() : null,
      version: r.version,
    }));

    const acionamentos: AcionamentoTeams[] = acionRes.rows.map((r) => ({
      id: r.id,
      chamadoId: r.chamado_id,
      alertaId: r.alerta_id,
      analistaDestinatario: r.analista_destinatario,
      teamsConversationId: r.teams_conversation_id,
      teamsMessageId: r.teams_message_id,
      estado: r.estado,
      deliveryState: r.delivery_state,
      enviadoEmIso: new Date(r.enviado_em).toISOString(),
      prazoReconhecimentoIso: new Date(r.prazo_reconhecimento_em).toISOString(),
      prazoTratamentoIso: new Date(r.prazo_tratamento_em).toISOString(),
      ultimaCobrancaTexto: r.ultima_cobranca_texto,
      ultimaCobrancaEmIso: new Date(r.ultima_cobranca_em).toISOString(),
      ultimaRespostaTexto: r.ultima_resposta_texto,
      ultimaRespostaAutor: r.ultima_resposta_autor,
      ultimaRespostaEmIso: r.ultima_resposta_em
        ? new Date(r.ultima_resposta_em).toISOString()
        : null,
      providenciaRelatada: r.providencia_relatada,
      proximaAtualizacaoIso: r.proxima_atualizacao_em
        ? new Date(r.proxima_atualizacao_em).toISOString()
        : null,
      proximaAtualizacaoLabel: r.proxima_atualizacao_label,
      proximaExecucaoMonitorIso: new Date(r.proxima_execucao_monitor).toISOString(),
      nivelEscalonamento: r.nivel_escalonamento,
      tentativasCobranca: r.tentativas_cobranca,
      acaoSugerida: r.acao_sugerida,
      eventos: eventosByAcion.get(r.id) || [],
      version: r.version,
    }));

    const regras: QaRule[] = regrasRes.rows.map((r) => ({
      id: r.id,
      versao: r.versao,
      vigenciaInicio: new Date(r.vigencia_inicio).toISOString().slice(0, 10),
      vigenciaFim: r.vigencia_fim ? new Date(r.vigencia_fim).toISOString().slice(0, 10) : null,
      nome: r.nome,
      condicaoDeteccao: r.condicao_deteccao,
      prioridadesAplicaveis: r.prioridades_aplicaveis || [],
      clientesAplicaveis: r.clientes_aplicaveis || ['Todos'],
      operadorasAplicaveis: r.operadoras_aplicaveis || ['Todas'],
      prazoReconhecimentoMin: r.prazo_reconhecimento_min,
      prazoTratamentoMin: r.prazo_tratamento_min,
      intervaloCobrancaMin: r.intervalo_cobranca_min,
      limiteCobrancas: r.limite_cobrancas,
      matrizEscalonamento: r.matriz_escalonamento,
      escalarParaPerfil: r.escalar_para_perfil,
      criterioResolucao: r.criterio_resolucao,
      ativa: Boolean(r.ativa),
      disparosTurno: r.disparos_turno,
    }));

    const escala: ShiftMember[] = escalaRes.rows.map((r) => ({
      id: r.id,
      nome: r.nome,
      email: r.email,
      perfil: r.perfil,
      roleSistema: r.role_sistema,
      turno: r.turno,
      status: r.status,
      canalTeams: r.canal_teams,
      teamsUserId: r.teams_user_id || null,
      chamadosAtribuidos: chamados.filter((c) => c.analistaResponsavel === r.nome).length,
      taxaResposta: '—',
    }));

    const janelasManutencao: MaintenanceWindow[] = mwRes.rows.map((r) => ({
      id: r.id,
      operadora: r.operadora,
      circuito: r.circuito,
      inicioIso: new Date(r.inicio_em).toISOString(),
      fimIso: new Date(r.fim_em).toISOString(),
      inicioLabel: formatSaoPauloTime(r.inicio_em),
      fimLabel: formatSaoPauloTime(r.fim_em),
      descricao: r.descricao,
      suprimirAlertas: Boolean(r.suprimir_alertas),
    }));

    const correlacoes: MessageCorrelation[] = corrRes.rows.map((r) => ({
      id: r.id,
      chatwootAccountId: r.chatwoot_account_id,
      chatwootConversationId: r.chatwoot_conversation_id,
      chatwootMessageId: r.chatwoot_message_id,
      mensagemTextoResumo: r.mensagem_texto_resumo,
      chamadoId: r.chamado_id,
      chamadoKey: r.chamado_key,
      metodoAssociacao: r.metodo_associacao,
      evidencias: r.evidencias || [],
      estadoConfirmacao: r.estado_confirmacao,
      candidatos: r.candidatos || [],
      criadoEmIso: new Date(r.criado_em).toISOString(),
      confirmadoPor: r.confirmado_por,
      confirmadoEmIso: r.confirmado_em ? new Date(r.confirmado_em).toISOString() : null,
    }));

    const outbox: OutboxActionItem[] = outboxRes.rows.map((r) => ({
      id: r.id,
      destino: r.destino,
      operacao: r.operacao,
      chamadoId: r.chamado_id,
      chamadoKey: r.chamado_key,
      acionamentoId: r.acionamento_id,
      payload: r.payload || {},
      estado: r.estado,
      tentativas: r.tentativas,
      maxTentativas: r.max_tentativas,
      proximaTentativaIso: new Date(r.proxima_tentativa).toISOString(),
      erro: r.erro,
      externalId: r.external_id,
      idempotencyKey: r.idempotency_key,
      criadoEmIso: new Date(r.criado_em).toISOString(),
      atualizadoEmIso: new Date(r.atualizado_em).toISOString(),
    }));

    const auditoria: AuditLogEntry[] = audRes.rows.map((r) => ({
      id: r.id,
      horaIso: new Date(r.hora).toISOString(),
      horaLabel: formatSaoPauloTime(r.hora),
      ator: r.ator,
      perfil: r.perfil,
      entidade: r.entidade,
      acao: r.acao,
      detalhe: r.detalhe,
      aceita: Boolean(r.aceita),
    }));

    const agentLogs: AgentExecutionLog[] = llmRes.rows.map((r) => ({
      id: r.id,
      hora: formatSaoPauloTime(r.criado_em),
      chamadoKey: r.chamado_key,
      acao:
        r.task_type === 'chatwoot_qa'
          ? 'Extração QA de mensagem Chatwoot'
          : 'Interpretação de resposta no Teams',
      modelo: process.env.OLLAMA_MODEL || 'qwen3:1.7b',
      promptVersao: r.prompt_versao || null,
      schemaVersao: r.schema_versao || null,
      doneReason: r.done_reason || null,
      filaEsperaMs: typeof r.fila_espera_ms === 'number' ? r.fila_espera_ms : null,
      evalCount: typeof r.eval_count === 'number' ? r.eval_count : null,
      resultadoLlm: r.resultado_llm,
      resultadoFallback: r.resultado_fallback,
      erroInterpretacao: r.erro,
      latenciaMs: r.latencia_ms,
      conclusao: r.erro
        ? `Fallback aplicado após erro: ${r.erro}`
        : r.resultado_llm
          ? 'Resposta interpretada e validada via Ollama.'
          : 'Processamento determinístico.',
      status: r.erro
        ? r.resultado_fallback
          ? 'Fallback determinístico'
          : 'Falha de interpretação'
        : 'LLM validada',
    }));

    const h = handoffRes.rows[0];
    const handoff: HandoffReportDTO = {
      turnoOrigem: h?.turno_origem || 'Noturno (22:00–06:00 BRT)',
      turnoDestino: h?.turno_destino || 'Diurno (06:00–14:00 BRT)',
      responsavelAtual: h?.responsavel_atual || '—',
      proximoPlantonista: h?.proximo_plantonista || '—',
      coordenador: h?.coordenador || '—',
      observacoes: h?.observacoes || '',
      atualizadoEmLabel: h?.atualizado_em ? formatSaoPauloTime(h.atualizado_em) : '—',
      resumoCriticos: chamados.filter((c) => c.emFilaUrgencia && c.prioridade === 'Crítico').length,
      resumoEscalonados: acionamentos.filter((ac) => ac.estado === 'Escalado').length,
      resumoCompromissos: acionamentos.filter((ac) => ac.estado === 'Aguardando atualização').length,
    };

    const now = new Date();
    const lagMin = this.lastSyncUtc
      ? Math.max(0, Math.round((now.getTime() - new Date(this.lastSyncUtc).getTime()) / 60_000))
      : 0;

    return {
      ultimaSincronizacaoUtc: this.lastSyncUtc,
      atrasoDadosMinutos: lagMin,
      chamados,
      alertas,
      acionamentos,
      regras,
      escala,
      janelasManutencao,
      correlacoes,
      outbox,
      auditoria,
      agentLogs,
      handoff,
    };
  }

  async getSnapshot(): Promise<NocDataSnapshot> {
    const client = await this.pool.connect();
    try {
      return await this.readSnapshotFromClient(client);
    } finally {
      client.release();
    }
  }

  async getAuditLogs(page: number, pageSize: number): Promise<{ items: AuditLogEntry[]; total: number }> {
    const offset = (Math.max(1, page) - 1) * pageSize;
    const [rowsRes, countRes] = await Promise.all([
      this.pool.query('SELECT * FROM auditoria_acoes ORDER BY hora DESC LIMIT $1 OFFSET $2', [pageSize, offset]),
      this.pool.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM auditoria_acoes'),
    ]);
    return {
      items: rowsRes.rows.map((r) => ({
        id: r.id,
        horaIso: new Date(r.hora).toISOString(),
        horaLabel: formatSaoPauloTime(r.hora),
        ator: r.ator,
        perfil: r.perfil,
        entidade: r.entidade,
        acao: r.acao,
        detalhe: r.detalhe,
        aceita: Boolean(r.aceita),
      })),
      total: Number.parseInt(countRes.rows[0]?.cnt || '0', 10),
    };
  }

  async updateEntitiesTransaction(
    fn: (draft: NocDataSnapshot) => void | Promise<void>,
    options?: TransactionFinalizeOptions,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const snapshot = await this.readSnapshotFromClient(client);
      const originalChamadoVersions = new Map(snapshot.chamados.map((c) => [c.id, c.version]));
      const originalAlertaVersions = new Map(snapshot.alertas.map((a) => [a.id, a.version]));
      const originalAcionVersions = new Map(snapshot.acionamentos.map((t) => [t.id, t.version]));

      await fn(snapshot);

      // Persist chamados with optimistic version check (insert or update)
      for (const c of snapshot.chamados) {
        const prevVer = originalChamadoVersions.get(c.id);
        if (prevVer === undefined) {
          await client.query(
            `INSERT INTO chamados (id, jira_key, chatwoot_conversation_id, titulo, cliente, circuito, operadora,
              prioridade, analista_responsavel, protocolo_relatado, protocolo_verificado, evidencia_verificada,
              evidencia_origem, evidencia_referencia, evidencia_validada_por, evidencia_validada_em,
              vinculo_ambiguo, sla_consumido_percent, sla_vence_em, abertura_em, ultima_atualizacao_jira,
              ultima_msg_chatwoot, jira_url, chatwoot_url, em_fila_urgencia, periodo, incidente_jira_encerrado, version)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
            [
              c.id, c.key, c.chatwootConversationId, c.titulo, c.cliente, c.circuito, c.operadora,
              c.prioridade, c.analistaResponsavel, c.protocoloRelatado, c.protocoloVerificado, c.evidenciaVerificada,
              c.evidenciaOrigem, c.evidenciaReferencia, c.evidenciaValidadaPor, c.evidenciaValidadaEmUtc,
              c.vinculoAmbiguo, c.slaConsumidoPercent, c.slaVenceEmIso, c.aberturaEmIso, c.ultimaAtualizacaoJiraIso,
              c.ultimaMsgChatwootIso, c.jiraUrl, c.chatwootUrl, c.emFilaUrgencia, c.periodo, c.incidenteJiraEncerrado, 1,
            ],
          );
        } else {
          const upd = await client.query(
            `UPDATE chamados SET titulo=$1, prioridade=$2, sla_consumido_percent=$3, analista_responsavel=$4,
              protocolo_relatado=$5, protocolo_verificado=$6, evidencia_verificada=$7, evidencia_origem=$8,
              evidencia_referencia=$9, evidencia_validada_por=$10, evidencia_validada_em=$11, vinculo_ambiguo=$12,
              em_fila_urgencia=$13, incidente_jira_encerrado=$14, chatwoot_conversation_id=$15,
              ultima_atualizacao_jira=$16, ultima_msg_chatwoot=$17, version = version + 1
             WHERE id = $18 AND version = $19`,
            [
              c.titulo, c.prioridade, c.slaConsumidoPercent, c.analistaResponsavel,
              c.protocoloRelatado, c.protocoloVerificado, c.evidenciaVerificada, c.evidenciaOrigem,
              c.evidenciaReferencia, c.evidenciaValidadaPor, c.evidenciaValidadaEmUtc, c.vinculoAmbiguo,
              c.emFilaUrgencia, c.incidenteJiraEncerrado, c.chatwootConversationId,
              c.ultimaAtualizacaoJiraIso, c.ultimaMsgChatwootIso, c.id, prevVer,
            ],
          );
          if (upd.rowCount === 0) {
            throw new ConflictError(`Conflito de concorrência ao atualizar chamado ${c.key}.`);
          }
        }
      }

      // Persist alertas
      for (const a of snapshot.alertas) {
        const prevVer = originalAlertaVersions.get(a.id);
        if (prevVer === undefined) {
          await client.query(
            `INSERT INTO alertas_desvio (id, chamado_id, dedup_key, regra_id, regra_versao, tipo_desvio,
              resumo_curto, descricao_completa, criticidade, fatos_registrados, inferencia_llm, informacao_ausente,
              status, criado_em, adiado_ate, justificativa_adiamento, resolvido_por, resolvido_em, version)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,1)`,
            [
              a.id, a.chamadoId, a.dedupKey, a.regraId, a.regraVersao, a.tipoDesvio,
              a.resumoCurto, a.descricaoCompleta, a.criticidade, JSON.stringify(a.fatosRegistrados),
              a.inferenciaLlm, a.informacaoAusente, a.status, a.criadoEmIso, a.adiadoAteIso,
              a.justificativaAdiamento, a.resolvidoPor, a.resolvidoEmIso,
            ],
          );
        } else {
          const upd = await client.query(
            `UPDATE alertas_desvio SET tipo_desvio=$1, resumo_curto=$2, descricao_completa=$3,
              status=$4, adiado_ate=$5, justificativa_adiamento=$6, resolvido_por=$7, resolvido_em=$8,
              version = version + 1
             WHERE id = $9 AND version = $10`,
            [
              a.tipoDesvio, a.resumoCurto, a.descricaoCompleta,
              a.status, a.adiadoAteIso, a.justificativaAdiamento, a.resolvidoPor, a.resolvidoEmIso,
              a.id, prevVer,
            ],
          );
          if (upd.rowCount === 0) {
            throw new ConflictError(`Conflito de concorrência ao atualizar alerta ${a.id}.`);
          }
        }
      }

      // Persist acionamentos & eventos
      for (const ac of snapshot.acionamentos) {
        const prevVer = originalAcionVersions.get(ac.id);
        if (prevVer === undefined) {
          await client.query(
            `INSERT INTO acionamentos_teams (id, chamado_id, alerta_id, analista_destinatario, teams_conversation_id,
              teams_message_id, estado, delivery_state, enviado_em, prazo_reconhecimento_em, prazo_tratamento_em,
              ultima_cobranca_texto, ultima_cobranca_em, ultima_resposta_texto, ultima_resposta_autor,
              ultima_resposta_em, providencia_relatada, proxima_atualizacao_em, proxima_atualizacao_label,
              proxima_execucao_monitor, nivel_escalonamento, tentativas_cobranca, acao_sugerida, version)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,1)`,
            [
              ac.id, ac.chamadoId, ac.alertaId, ac.analistaDestinatario, ac.teamsConversationId,
              ac.teamsMessageId, ac.estado, ac.deliveryState, ac.enviadoEmIso, ac.prazoReconhecimentoIso,
              ac.prazoTratamentoIso, ac.ultimaCobrancaTexto, ac.ultimaCobrancaEmIso, ac.ultimaRespostaTexto,
              ac.ultimaRespostaAutor, ac.ultimaRespostaEmIso, ac.providenciaRelatada, ac.proximaAtualizacaoIso,
              ac.proximaAtualizacaoLabel, ac.proximaExecucaoMonitorIso, ac.nivelEscalonamento,
              ac.tentativasCobranca, ac.acaoSugerida,
            ],
          );
        } else {
          const upd = await client.query(
            `UPDATE acionamentos_teams SET analista_destinatario=$1, teams_message_id=$2, estado=$3, delivery_state=$4,
              prazo_reconhecimento_em=$5, prazo_tratamento_em=$6, ultima_cobranca_texto=$7, ultima_cobranca_em=$8,
              ultima_resposta_texto=$9, ultima_resposta_autor=$10, ultima_resposta_em=$11,
              providencia_relatada=$12, proxima_atualizacao_em=$13, proxima_atualizacao_label=$14,
              proxima_execucao_monitor=$15, nivel_escalonamento=$16, tentativas_cobranca=$17, acao_sugerida=$18,
              version = version + 1
             WHERE id = $19 AND version = $20`,
            [
              ac.analistaDestinatario, ac.teamsMessageId, ac.estado, ac.deliveryState,
              ac.prazoReconhecimentoIso, ac.prazoTratamentoIso, ac.ultimaCobrancaTexto, ac.ultimaCobrancaEmIso,
              ac.ultimaRespostaTexto, ac.ultimaRespostaAutor, ac.ultimaRespostaEmIso,
              ac.providenciaRelatada, ac.proximaAtualizacaoIso, ac.proximaAtualizacaoLabel,
              ac.proximaExecucaoMonitorIso, ac.nivelEscalonamento, ac.tentativasCobranca, ac.acaoSugerida,
              ac.id, prevVer,
            ],
          );
          if (upd.rowCount === 0) {
            throw new ConflictError(`Conflito de concorrência ao atualizar acionamento ${ac.id}.`);
          }
        }

        for (const ev of ac.eventos) {
          await client.query(
            `INSERT INTO acionamento_eventos (id, acionamento_id, hora, hora_label, origem, autor, texto, tipo, delivery_state, external_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
            [
              ev.id, ac.id, ev.horaIso, ev.horaLabel, ev.origem, ev.autor, ev.texto, ev.tipo,
              ev.deliveryState || null, ev.externalId || null,
            ],
          );
        }
      }

      // Persist correlations
      for (const corr of snapshot.correlacoes) {
        await client.query(
          `INSERT INTO correlacoes_mensagens (id, chatwoot_account_id, chatwoot_conversation_id, chatwoot_message_id,
            mensagem_texto_resumo, chamado_id, chamado_key, metodo_associacao, evidencias, estado_confirmacao,
            candidatos, criado_em, confirmado_por, confirmado_em)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (id) DO UPDATE SET
             chamado_id = EXCLUDED.chamado_id,
             chamado_key = EXCLUDED.chamado_key,
             estado_confirmacao = EXCLUDED.estado_confirmacao,
             confirmado_por = EXCLUDED.confirmado_por,
             confirmado_em = EXCLUDED.confirmado_em`,
          [
            corr.id, corr.chatwootAccountId, corr.chatwootConversationId, corr.chatwootMessageId,
            corr.mensagemTextoResumo, corr.chamadoId, corr.chamadoKey, corr.metodoAssociacao,
            JSON.stringify(corr.evidencias), corr.estadoConfirmacao, JSON.stringify(corr.candidatos),
            corr.criadoEmIso, corr.confirmadoPor, corr.confirmadoEmIso,
          ],
        );
      }

      // Persist new outbox items
      for (const ob of snapshot.outbox) {
        await client.query(
          `INSERT INTO outbox_acoes_externas (id, destino, operacao, chamado_id, chamado_key, acionamento_id,
            payload, estado, tentativas, max_tentativas, proxima_tentativa, erro, external_id, idempotency_key, criado_em, atualizado_em)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            ob.id, ob.destino, ob.operacao, ob.chamadoId, ob.chamadoKey, ob.acionamentoId,
            JSON.stringify(ob.payload), ob.estado, ob.tentativas, ob.maxTentativas,
            ob.proximaTentativaIso, ob.erro, ob.externalId, ob.idempotencyKey, ob.criadoEmIso, ob.atualizadoEmIso,
          ],
        );
      }

      // Persist rules
      for (const r of snapshot.regras) {
        await client.query(
          `INSERT INTO regras_qa (id, versao, vigencia_inicio, vigencia_fim, nome, condicao_deteccao,
            prioridades_aplicaveis, clientes_aplicaveis, operadoras_aplicaveis,
            prazo_reconhecimento_min, prazo_tratamento_min, intervalo_cobranca_min, limite_cobrancas,
            matriz_escalonamento, escalar_para_perfil, criterio_resolucao, ativa, disparos_turno)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           ON CONFLICT (id) DO UPDATE SET
             versao = EXCLUDED.versao,
             ativa = EXCLUDED.ativa,
             prazo_reconhecimento_min = EXCLUDED.prazo_reconhecimento_min,
             prazo_tratamento_min = EXCLUDED.prazo_tratamento_min,
             disparos_turno = EXCLUDED.disparos_turno`,
          [
            r.id, r.versao, r.vigenciaInicio, r.vigenciaFim, r.nome, r.condicaoDeteccao,
            JSON.stringify(r.prioridadesAplicaveis), JSON.stringify(r.clientesAplicaveis),
            JSON.stringify(r.operadorasAplicaveis), r.prazoReconhecimentoMin, r.prazoTratamentoMin,
            r.intervaloCobrancaMin, r.limiteCobrancas, r.matrizEscalonamento, r.escalarParaPerfil,
            r.criterioResolucao, r.ativa, r.disparosTurno,
          ],
        );
      }

      // Persist maintenance windows
      for (const mw of snapshot.janelasManutencao) {
        await client.query(
          `INSERT INTO janelas_manutencao (id, operadora, circuito, inicio_em, fim_em, descricao, suprimir_alertas)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
          [mw.id, mw.operadora, mw.circuito, mw.inicioIso, mw.fimIso, mw.descricao, mw.suprimirAlertas],
        );
      }

      // Persist handoff
      await client.query(
        `UPDATE passagem_turno SET observacoes = $1, atualizado_em = NOW() WHERE id = 1`,
        [snapshot.handoff.observacoes],
      );

      // Persist audit entries
      for (const aud of snapshot.auditoria.slice(0, 15)) {
        await client.query(
          `INSERT INTO auditoria_acoes (id, hora, ator, perfil, entidade, acao, detalhe, aceita)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
          [aud.id, aud.horaIso, aud.ator, aud.perfil, aud.entidade, aud.acao, aud.detalhe, aud.aceita],
        );
      }

      if (options?.inboxFinalize) {
        const fin = options.inboxFinalize;
        await client.query(
          `UPDATE inbox_eventos
           SET estado = $1, erro = $2, locked_by = NULL, locked_until = NULL,
               aplicado_em = $3, atualizado_em = NOW()
           WHERE id = $4`,
          [fin.estado, fin.erro || null, fin.estado === 'aplicado' ? fin.nowUtcIso : null, fin.inboxEventId],
        );
        await client.query(
          `UPDATE eventos_externos_dedup
           SET status = $1, erro = $2, atualizado_em = NOW()
           WHERE dedup_key = $3`,
          [
            fin.dedupStatus,
            fin.dedupStatus === 'failed' ? sanitizeForLog(fin.erro || 'Erro', 200) : null,
            fin.dedupKey,
          ],
        );
      }

      if (options?.completeDedupKey) {
        await client.query(
          `UPDATE eventos_externos_dedup SET status = 'completed', erro = NULL, atualizado_em = NOW() WHERE dedup_key = $1`,
          [options.completeDedupKey],
        );
      }

      if (snapshot.ultimaSincronizacaoUtc) {
        this.lastSyncUtc = snapshot.ultimaSincronizacaoUtc;
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async beginDedupEvent(dedupKey: string, origem: string): Promise<DedupBeginResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ status: 'processing' | 'completed' | 'failed' }>(
        'SELECT status FROM eventos_externos_dedup WHERE dedup_key = $1 FOR UPDATE',
        [dedupKey],
      );
      if (existing.rows.length > 0) {
        const st = existing.rows[0].status;
        if (st === 'completed' || st === 'processing') {
          await client.query('COMMIT');
          return { allowed: false, existingStatus: st };
        }
        // Failed events can be retried cleanly
        await client.query(
          `UPDATE eventos_externos_dedup SET status = 'processing', erro = NULL, atualizado_em = NOW() WHERE dedup_key = $1`,
          [dedupKey],
        );
        await client.query('COMMIT');
        return { allowed: true };
      }

      await client.query(
        `INSERT INTO eventos_externos_dedup (dedup_key, origem, status) VALUES ($1, $2, 'processing')`,
        [dedupKey, origem],
      );
      await client.query('COMMIT');
      return { allowed: true };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async completeDedupEvent(dedupKey: string): Promise<void> {
    await this.pool.query(
      `UPDATE eventos_externos_dedup SET status = 'completed', erro = NULL, atualizado_em = NOW() WHERE dedup_key = $1`,
      [dedupKey],
    );
  }

  async failDedupEvent(dedupKey: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE eventos_externos_dedup SET status = 'failed', erro = $2, atualizado_em = NOW() WHERE dedup_key = $1`,
      [dedupKey, sanitizeForLog(error, 200)],
    );
  }

  async acquireMonitorLock(lockName: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO monitor_locks (lock_name, locked_by, locked_until)
       VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval)
       ON CONFLICT (lock_name) DO UPDATE
         SET locked_by = EXCLUDED.locked_by, locked_until = EXCLUDED.locked_until
         WHERE monitor_locks.locked_until < NOW() OR monitor_locks.locked_by = EXCLUDED.locked_by
       RETURNING lock_name`,
      [lockName, owner, String(ttlSeconds)],
    );
    this.lastMonitorUtc = new Date().toISOString();
    return res.rowCount === 1;
  }

  async releaseMonitorLock(lockName: string, owner: string): Promise<void> {
    await this.pool.query(
      'DELETE FROM monitor_locks WHERE lock_name = $1 AND locked_by = $2',
      [lockName, owner],
    );
  }

  async listPendingOutbox(nowIso: string): Promise<OutboxActionItem[]> {
    const res = await this.pool.query(
      `SELECT * FROM outbox_acoes_externas
       WHERE estado = 'solicitada' AND proxima_tentativa <= $1 AND tentativas < max_tentativas
       ORDER BY criado_em ASC LIMIT 20`,
      [nowIso],
    );
    return res.rows.map((r) => ({
      id: r.id,
      destino: r.destino,
      operacao: r.operacao,
      chamadoId: r.chamado_id,
      chamadoKey: r.chamado_key,
      acionamentoId: r.acionamento_id,
      payload: r.payload || {},
      estado: r.estado,
      tentativas: r.tentativas,
      maxTentativas: r.max_tentativas,
      proximaTentativaIso: new Date(r.proxima_tentativa).toISOString(),
      erro: r.erro,
      externalId: r.external_id,
      idempotencyKey: r.idempotency_key,
      criadoEmIso: new Date(r.criado_em).toISOString(),
      atualizadoEmIso: new Date(r.atualizado_em).toISOString(),
    }));
  }

  async updateOutboxResult(
    id: string,
    patch: {
      estado: ExternalDeliveryState;
      tentativas: number;
      proximaTentativaIso: string;
      erro: string | null;
      externalId: string | null;
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE outbox_acoes_externas
       SET estado=$1, tentativas=$2, proxima_tentativa=$3, erro=$4, external_id=$5, atualizado_em=NOW()
       WHERE id=$6`,
      [patch.estado, patch.tentativas, patch.proximaTentativaIso, patch.erro, patch.externalId, id],
    );
  }

  private mapInboxRow(r: Record<string, unknown>): PersistentInboxEvent {
    return {
      id: String(r.id),
      dedupKey: String(r.dedup_key),
      origem: r.origem as PersistentInboxEvent['origem'],
      chamadoId: r.chamado_id ? String(r.chamado_id) : null,
      chamadoKey: r.chamado_key ? String(r.chamado_key) : null,
      acionamentoId: r.acionamento_id ? String(r.acionamento_id) : null,
      teamsConversationId: r.teams_conversation_id ? String(r.teams_conversation_id) : null,
      teamsReplyToId: r.teams_reply_to_id ? String(r.teams_reply_to_id) : null,
      externalMessageId: String(r.external_message_id),
      senderName: String(r.sender_name),
      senderExternalId: r.sender_external_id ? String(r.sender_external_id) : null,
      rawPayload: (r.raw_payload as Record<string, unknown>) || {},
      contextSnapshot: (r.context_snapshot as Record<string, unknown> | null) || null,
      llmJobId: r.llm_job_id ? String(r.llm_job_id) : null,
      estado: r.estado as InboxEventState,
      lockedBy: r.locked_by ? String(r.locked_by) : null,
      lockedUntilIso: r.locked_until ? new Date(String(r.locked_until)).toISOString() : null,
      tentativas: Number(r.tentativas || 0),
      erro: r.erro ? String(r.erro) : null,
      recebidoEmIso: new Date(String(r.recebido_em)).toISOString(),
      aplicadoEmIso: r.aplicado_em ? new Date(String(r.aplicado_em)).toISOString() : null,
      atualizadoEmIso: new Date(String(r.atualizado_em)).toISOString(),
    };
  }

  private mapLlmJobRow(r: Record<string, unknown>): PersistentLlmJob {
    return {
      id: String(r.id),
      inboxEventId: r.inbox_event_id ? String(r.inbox_event_id) : null,
      taskType: (r.task_type === 'chatwoot_qa' ? 'chatwoot_qa' : 'teams_reply'),
      chamadoKey: String(r.chamado_key),
      acionamentoId: r.acionamento_id ? String(r.acionamento_id) : null,
      autor: String(r.autor),
      mensagem: String(r.mensagem),
      contextoPrompt: r.contexto_prompt ? String(r.contexto_prompt) : null,
      promptVersao: r.prompt_versao ? String(r.prompt_versao) : null,
      schemaVersao: r.schema_versao ? String(r.schema_versao) : null,
      modeloConfig: (r.modelo_config as Record<string, unknown> | null) || null,
      status: r.status as PersistentLlmJob['status'],
      resultadoLlm: (r.resultado_llm as LlmInterpretation | null) || null,
      resultadoFallback: (r.resultado_fallback as LlmInterpretation | null) || null,
      erro: r.erro ? String(r.erro) : null,
      doneReason: r.done_reason ? String(r.done_reason) : null,
      evalCount: typeof r.eval_count === 'number' ? r.eval_count : null,
      promptEvalCount: typeof r.prompt_eval_count === 'number' ? r.prompt_eval_count : null,
      filaEsperaMs: typeof r.fila_espera_ms === 'number' ? r.fila_espera_ms : null,
      inferenciaMs: typeof r.inferencia_ms === 'number' ? r.inferencia_ms : null,
      latenciaMs: typeof r.latencia_ms === 'number' ? r.latencia_ms : null,
      criadoEmIso: new Date(String(r.criado_em)).toISOString(),
      atualizadoEmIso: new Date(String(r.atualizado_em)).toISOString(),
    };
  }

  async listInboxEvents(limit = 30): Promise<PersistentInboxEvent[]> {
    const res = await this.pool.query(
      'SELECT * FROM inbox_eventos ORDER BY recebido_em DESC LIMIT $1',
      [limit],
    );
    return res.rows.map((r) => this.mapInboxRow(r));
  }

  async getInboxEventById(id: string): Promise<PersistentInboxEvent | null> {
    const res = await this.pool.query('SELECT * FROM inbox_eventos WHERE id = $1 LIMIT 1', [id]);
    return res.rows[0] ? this.mapInboxRow(res.rows[0]) : null;
  }

  async createInboxAndLlmJob(params: {
    dedupKey: string;
    origem: string;
    inbox: Omit<
      PersistentInboxEvent,
      'lockedBy' | 'lockedUntilIso' | 'tentativas' | 'erro' | 'aplicadoEmIso' | 'atualizadoEmIso'
    >;
    llmJob: Omit<
      PersistentLlmJob,
      | 'status'
      | 'resultadoLlm'
      | 'resultadoFallback'
      | 'erro'
      | 'doneReason'
      | 'evalCount'
      | 'promptEvalCount'
      | 'filaEsperaMs'
      | 'inferenciaMs'
      | 'latenciaMs'
      | 'atualizadoEmIso'
    > | null;
  }): Promise<{
    deduplicated: boolean;
    existingStatus?: string;
    inbox?: PersistentInboxEvent;
    llmJob?: PersistentLlmJob | null;
  }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ status: 'processing' | 'completed' | 'failed' }>(
        'SELECT status FROM eventos_externos_dedup WHERE dedup_key = $1 FOR UPDATE',
        [params.dedupKey],
      );

      if (existing.rows.length > 0) {
        const st = existing.rows[0].status;
        if (st === 'completed' || st === 'processing') {
          await client.query('COMMIT');
          return { deduplicated: true, existingStatus: st };
        }
        await client.query(
          `UPDATE eventos_externos_dedup SET status = 'processing', erro = NULL, atualizado_em = NOW() WHERE dedup_key = $1`,
          [params.dedupKey],
        );
      } else {
        await client.query(
          `INSERT INTO eventos_externos_dedup (dedup_key, origem, status) VALUES ($1, $2, 'processing')`,
          [params.dedupKey, params.origem],
        );
      }

      const inboxRes = await client.query(
        `INSERT INTO inbox_eventos (
          id, dedup_key, origem, chamado_id, chamado_key, acionamento_id,
          teams_conversation_id, teams_reply_to_id, external_message_id,
          sender_name, sender_external_id, raw_payload, context_snapshot,
          llm_job_id, estado, recebido_em, atualizado_em
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)
        ON CONFLICT (dedup_key) DO UPDATE SET
          estado = EXCLUDED.estado,
          llm_job_id = EXCLUDED.llm_job_id,
          erro = NULL,
          atualizado_em = NOW()
        RETURNING *`,
        [
          params.inbox.id,
          params.inbox.dedupKey,
          params.inbox.origem,
          params.inbox.chamadoId,
          params.inbox.chamadoKey,
          params.inbox.acionamentoId,
          params.inbox.teamsConversationId,
          params.inbox.teamsReplyToId,
          params.inbox.externalMessageId,
          params.inbox.senderName,
          params.inbox.senderExternalId,
          JSON.stringify(params.inbox.rawPayload),
          params.inbox.contextSnapshot ? JSON.stringify(params.inbox.contextSnapshot) : null,
          params.llmJob ? params.llmJob.id : null,
          params.inbox.estado,
          params.inbox.recebidoEmIso,
        ],
      );

      let createdJob: PersistentLlmJob | null = null;
      if (params.llmJob) {
        const j = params.llmJob;
        const jobRes = await client.query(
          `INSERT INTO llm_jobs (
            id, inbox_event_id, task_type, chamado_key, acionamento_id, autor, mensagem,
            contexto_prompt, prompt_versao, schema_versao, modelo_config, status, criado_em, atualizado_em
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$12)
          RETURNING *`,
          [
            j.id,
            j.inboxEventId,
            j.taskType,
            j.chamadoKey,
            j.acionamentoId,
            j.autor,
            j.mensagem,
            j.contextoPrompt,
            j.promptVersao,
            j.schemaVersao,
            j.modeloConfig ? JSON.stringify(j.modeloConfig) : null,
            j.criadoEmIso,
          ],
        );
        createdJob = this.mapLlmJobRow(jobRes.rows[0]);
      }

      await client.query('COMMIT');
      return {
        deduplicated: false,
        inbox: this.mapInboxRow(inboxRes.rows[0]),
        llmJob: createdJob,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async promoteDeferredInboxToLlmQueue(maxPending: number): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cntRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM llm_jobs WHERE status IN ('pending', 'running')`,
      );
      const active = Number.parseInt(cntRes.rows[0]?.cnt || '0', 10);
      const room = Math.max(0, maxPending - active);
      if (room <= 0) {
        await client.query('COMMIT');
        return 0;
      }

      const deferredRes = await client.query(
        `SELECT * FROM inbox_eventos
         WHERE estado = 'recebido' AND (locked_until IS NULL OR locked_until < NOW())
         ORDER BY recebido_em ASC LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [room],
      );

      let promoted = 0;
      for (const row of deferredRes.rows) {
        const inbox = this.mapInboxRow(row);
        const jobId = `llm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const rawText = String(inbox.rawPayload.text || '');
        const ctxPrompt =
          inbox.contextSnapshot && typeof inbox.contextSnapshot.promptText === 'string'
            ? inbox.contextSnapshot.promptText
            : null;
        await client.query(
          `INSERT INTO llm_jobs (
            id, inbox_event_id, task_type, chamado_key, acionamento_id, autor, mensagem,
            contexto_prompt, prompt_versao, schema_versao, status, criado_em, atualizado_em
          ) VALUES ($1,$2,'teams_reply',$3,$4,$5,$6,$7,$8,$9,'pending',NOW(),NOW())`,
          [
            jobId,
            inbox.id,
            inbox.chamadoKey || 'DESCONHECIDO',
            inbox.acionamentoId,
            inbox.senderName,
            rawText,
            ctxPrompt,
            String(inbox.contextSnapshot?.promptVersao || 'teams-extract-v2'),
            String(inbox.contextSnapshot?.schemaVersao || '1.1.0'),
          ],
        );
        await client.query(
          `UPDATE inbox_eventos SET estado = 'aguardando_inferencia', llm_job_id = $1, atualizado_em = NOW() WHERE id = $2`,
          [jobId, inbox.id],
        );
        promoted += 1;
      }
      await client.query('COMMIT');
      return promoted;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async claimReadyInboxEventForApplication(
    owner: string,
    leaseSeconds: number,
  ): Promise<{ inbox: PersistentInboxEvent; llmJob: PersistentLlmJob | null } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `UPDATE inbox_eventos
         SET locked_by = $1,
             locked_until = NOW() + ($2 || ' seconds')::interval,
             tentativas = tentativas + 1,
             atualizado_em = NOW()
         WHERE id = (
           SELECT id FROM inbox_eventos
           WHERE estado = 'inferencia_concluida'
             AND (locked_until IS NULL OR locked_until < NOW())
           ORDER BY recebido_em ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [owner, String(leaseSeconds)],
      );
      const row = res.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      const inbox = this.mapInboxRow(row);
      let llmJob: PersistentLlmJob | null = null;
      if (inbox.llmJobId) {
        const jRes = await client.query('SELECT * FROM llm_jobs WHERE id = $1 LIMIT 1', [inbox.llmJobId]);
        if (jRes.rows[0]) llmJob = this.mapLlmJobRow(jRes.rows[0]);
      }
      await client.query('COMMIT');
      return { inbox, llmJob };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async markInboxInferenceCompleted(inboxEventId: string, llmJobId: string): Promise<void> {
    await this.pool.query(
      `UPDATE inbox_eventos
       SET estado = 'inferencia_concluida', llm_job_id = $2, locked_by = NULL, locked_until = NULL, atualizado_em = NOW()
       WHERE id = $1 AND estado IN ('recebido', 'aguardando_inferencia')`,
      [inboxEventId, llmJobId],
    );
  }

  async releaseInboxLock(inboxEventId: string, error?: string | null, markFailed = false): Promise<void> {
    await this.pool.query(
      `UPDATE inbox_eventos
       SET estado = CASE WHEN $3 THEN 'falha' ELSE estado END,
           erro = COALESCE($2, erro),
           locked_by = NULL,
           locked_until = NULL,
           atualizado_em = NOW()
       WHERE id = $1`,
      [inboxEventId, error ? sanitizeForLog(error, 200) : null, markFailed],
    );
  }

  async enqueueLlmJob(
    job: Omit<
      PersistentLlmJob,
      | 'status'
      | 'resultadoLlm'
      | 'resultadoFallback'
      | 'erro'
      | 'doneReason'
      | 'evalCount'
      | 'promptEvalCount'
      | 'filaEsperaMs'
      | 'inferenciaMs'
      | 'latenciaMs'
      | 'atualizadoEmIso'
    >,
  ): Promise<PersistentLlmJob> {
    await this.pool.query(
      `INSERT INTO llm_jobs (
        id, inbox_event_id, task_type, chamado_key, acionamento_id, autor, mensagem,
        contexto_prompt, prompt_versao, schema_versao, modelo_config, status, criado_em, atualizado_em
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$12)`,
      [
        job.id,
        job.inboxEventId,
        job.taskType,
        job.chamadoKey,
        job.acionamentoId,
        job.autor,
        job.mensagem,
        job.contextoPrompt,
        job.promptVersao,
        job.schemaVersao,
        job.modeloConfig ? JSON.stringify(job.modeloConfig) : null,
        job.criadoEmIso,
      ],
    );
    return {
      ...job,
      status: 'pending',
      resultadoLlm: null,
      resultadoFallback: null,
      erro: null,
      doneReason: null,
      evalCount: null,
      promptEvalCount: null,
      filaEsperaMs: null,
      inferenciaMs: null,
      latenciaMs: null,
      atualizadoEmIso: job.criadoEmIso,
    };
  }

  async recoverInterruptedLlmJobs(leaseSeconds = 60): Promise<{
    jobsRecovered: number;
    inboxUnlocked: number;
    staleDedupReset: number;
  }> {
    const jobsRes = await this.pool.query(
      `UPDATE llm_jobs
       SET status = 'pending', locked_by = NULL, locked_until = NULL, atualizado_em = NOW()
       WHERE status = 'running' OR (status = 'pending' AND locked_until IS NOT NULL AND locked_until < NOW())`,
    );

    // Unlock inbox items whose lease expired
    const unlockRes = await this.pool.query(
      `UPDATE inbox_eventos
       SET locked_by = NULL, locked_until = NULL, atualizado_em = NOW()
       WHERE locked_until IS NOT NULL AND locked_until < NOW() AND estado NOT IN ('aplicado', 'rejeitado')`,
    );

    // Reconcile inbox items whose linked LLM job already finished before crash
    await this.pool.query(
      `UPDATE inbox_eventos ie
       SET estado = 'inferencia_concluida', locked_by = NULL, locked_until = NULL, atualizado_em = NOW()
       FROM llm_jobs lj
       WHERE ie.llm_job_id = lj.id
         AND ie.estado = 'aguardando_inferencia'
         AND lj.status IN ('completed', 'failed')`,
    );

    // Reset orphaned deduplication rows stuck in 'processing' past lease
    const dedupRes = await this.pool.query(
      `UPDATE eventos_externos_dedup d
       SET status = 'failed', erro = 'Lease expirado após reinício sem conclusão.', atualizado_em = NOW()
       WHERE d.status = 'processing'
         AND d.atualizado_em < NOW() - ($1 || ' seconds')::interval
         AND NOT EXISTS (
           SELECT 1 FROM inbox_eventos ie
           WHERE ie.dedup_key = d.dedup_key
             AND ie.estado IN ('recebido', 'aguardando_inferencia', 'inferencia_concluida')
         )`,
      [String(leaseSeconds)],
    );

    return {
      jobsRecovered: jobsRes.rowCount || 0,
      inboxUnlocked: unlockRes.rowCount || 0,
      staleDedupReset: dedupRes.rowCount || 0,
    };
  }

  async claimNextPendingLlmJob(owner = 'llm-worker', leaseSeconds = 60): Promise<PersistentLlmJob | null> {
    const res = await this.pool.query(
      `UPDATE llm_jobs
       SET status = 'running',
           locked_by = $1,
           locked_until = NOW() + ($2 || ' seconds')::interval,
           atualizado_em = NOW()
       WHERE id = (
         SELECT id FROM llm_jobs
         WHERE status = 'pending' AND (locked_until IS NULL OR locked_until < NOW())
         ORDER BY criado_em ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [owner, String(leaseSeconds)],
    );
    const r = res.rows[0];
    if (!r) return null;
    return this.mapLlmJobRow(r);
  }

  async finishLlmJob(
    id: string,
    patch: {
      status: 'completed' | 'failed';
      resultadoLlm: LlmInterpretation | null;
      resultadoFallback: LlmInterpretation | null;
      erro: string | null;
      doneReason?: string | null;
      evalCount?: number | null;
      promptEvalCount?: number | null;
      filaEsperaMs?: number | null;
      inferenciaMs?: number | null;
      latenciaMs: number | null;
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE llm_jobs
       SET status=$1, resultado_llm=$2, resultado_fallback=$3, erro=$4,
           done_reason=$5, eval_count=$6, prompt_eval_count=$7,
           fila_espera_ms=$8, inferencia_ms=$9, latencia_ms=$10,
           locked_by=NULL, locked_until=NULL, atualizado_em=NOW()
       WHERE id=$11`,
      [
        patch.status,
        patch.resultadoLlm ? JSON.stringify(patch.resultadoLlm) : null,
        patch.resultadoFallback ? JSON.stringify(patch.resultadoFallback) : null,
        patch.erro,
        patch.doneReason || null,
        patch.evalCount ?? null,
        patch.promptEvalCount ?? null,
        patch.filaEsperaMs ?? null,
        patch.inferenciaMs ?? null,
        patch.latenciaMs,
        id,
      ],
    );
  }

  async getLlmJobStats(): Promise<LlmJobStatsResult> {
    const [globalRes, inboxRes, sampleRes, runningRes] = await Promise.all([
      this.pool.query<{
        pending: string;
        total_processed: string;
        total_failures: string;
        total_fallbacks: string;
      }>(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'pending') AS pending,
          COUNT(*) FILTER (WHERE status IN ('completed', 'failed')) AS total_processed,
          COUNT(*) FILTER (WHERE erro IS NOT NULL) AS total_failures,
          COUNT(*) FILTER (WHERE resultado_fallback IS NOT NULL) AS total_fallbacks
        FROM llm_jobs
      `),
      this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM inbox_eventos WHERE estado IN ('recebido', 'aguardando_inferencia', 'inferencia_concluida')`,
      ),
      this.pool.query(
        `SELECT status, resultado_llm, erro, done_reason, fila_espera_ms, latencia_ms, atualizado_em
         FROM llm_jobs
         WHERE status IN ('completed', 'failed')
         ORDER BY criado_em DESC LIMIT 100`,
      ),
      this.pool.query<{ chamado_key: string }>(
        `SELECT chamado_key FROM llm_jobs WHERE status = 'running' ORDER BY atualizado_em DESC LIMIT 1`,
      ),
    ]);

    const g = globalRes.rows[0];
    const rows = sampleRes.rows;
    const latencies = rows
      .map((r) => r.latencia_ms)
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b);
    const waits = rows
      .map((r) => r.fila_espera_ms)
      .filter((v): v is number => typeof v === 'number');

    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : null;
    const avgWaitMs =
      waits.length > 0 ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) : null;
    const p50LatencyMs =
      latencies.length > 0 ? latencies[Math.floor((latencies.length - 1) * 0.5)] : null;
    const p95LatencyMs =
      latencies.length > 0 ? latencies[Math.floor((latencies.length - 1) * 0.95)] : null;

    const lastValid = rows.find((r) => r.resultado_llm && !r.erro);
    const lastErr = rows.find((r) => r.erro);
    const lastReason = rows.find((r) => r.done_reason);

    return {
      pending: Number.parseInt(g?.pending || '0', 10),
      inboxPending: Number.parseInt(inboxRes.rows[0]?.cnt || '0', 10),
      running: runningRes.rows[0] ? String(runningRes.rows[0].chamado_key) : null,
      totalProcessed: Number.parseInt(g?.total_processed || '0', 10),
      totalFailures: Number.parseInt(g?.total_failures || '0', 10),
      totalFallbacks: Number.parseInt(g?.total_fallbacks || '0', 10),
      avgWaitMs,
      avgLatencyMs,
      p50LatencyMs,
      p95LatencyMs,
      lastValidAt: lastValid ? formatSaoPauloTime(lastValid.atualizado_em) : null,
      lastDoneReason: lastReason ? String(lastReason.done_reason) : null,
      lastError: lastErr ? String(lastErr.erro) : null,
    };
  }

  async addAudit(entry: Omit<AuditLogEntry, 'id'>): Promise<void> {
    const id = `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await this.pool.query(
      `INSERT INTO auditoria_acoes (id, hora, ator, perfil, entidade, acao, detalhe, aceita)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        entry.horaIso,
        sanitizeForLog(entry.ator, 80),
        entry.perfil,
        sanitizeForLog(entry.entidade, 60),
        sanitizeForLog(entry.acao, 80),
        sanitizeForLog(entry.detalhe, 220),
        entry.aceita,
      ],
    );
  }
}

// =============================================================================
// 2. UNCONFIGURED DB REPOSITORY (Read-only empty fallback when DATABASE_URL is absent)
// =============================================================================
export class UnconfiguredDbRepository implements NocRepository {
  readonly isPostgres = false;
  private readonly reason: string;

  constructor(reason = 'PostgreSQL não configurado (DATABASE_URL ausente).') {
    this.reason = reason;
  }

  async initialize(): Promise<void> {
    // No-op: PostgreSQL is not configured
  }

  async ping(): Promise<boolean> {
    return false;
  }

  async countUsers(): Promise<number> {
    return 0;
  }

  async findUserByEmail(): Promise<StoredUser | null> {
    return null;
  }

  async findUserByTeamsId(): Promise<StoredUser | null> {
    return null;
  }

  async createUser(): Promise<StoredUser> {
    throw new PersistenceError(this.reason);
  }

  async getSnapshot(): Promise<NocDataSnapshot> {
    return createEmptySnapshot();
  }

  async getAuditLogs(): Promise<{ items: AuditLogEntry[]; total: number }> {
    return { items: [], total: 0 };
  }

  async updateEntitiesTransaction(): Promise<void> {
    throw new PersistenceError(this.reason);
  }

  async beginDedupEvent(): Promise<DedupBeginResult> {
    throw new PersistenceError(this.reason);
  }

  async completeDedupEvent(): Promise<void> {
    throw new PersistenceError(this.reason);
  }

  async failDedupEvent(): Promise<void> {
    throw new PersistenceError(this.reason);
  }

  async listInboxEvents(): Promise<PersistentInboxEvent[]> {
    return [];
  }

  async getInboxEventById(): Promise<PersistentInboxEvent | null> {
    return null;
  }

  async createInboxAndLlmJob(): Promise<{
    deduplicated: boolean;
    existingStatus?: string;
    inbox?: PersistentInboxEvent;
    llmJob?: PersistentLlmJob | null;
  }> {
    throw new PersistenceError(this.reason);
  }

  async promoteDeferredInboxToLlmQueue(): Promise<number> {
    return 0;
  }

  async claimReadyInboxEventForApplication(): Promise<{
    inbox: PersistentInboxEvent;
    llmJob: PersistentLlmJob | null;
  } | null> {
    return null;
  }

  async markInboxInferenceCompleted(): Promise<void> {
    // No-op
  }

  async releaseInboxLock(): Promise<void> {
    // No-op
  }

  async acquireMonitorLock(): Promise<boolean> {
    return false;
  }

  async releaseMonitorLock(): Promise<void> {
    // No-op
  }

  async listPendingOutbox(): Promise<OutboxActionItem[]> {
    return [];
  }

  async updateOutboxResult(): Promise<void> {
    // No-op
  }

  async enqueueLlmJob(): Promise<PersistentLlmJob> {
    throw new PersistenceError(this.reason);
  }

  async recoverInterruptedLlmJobs(): Promise<{
    jobsRecovered: number;
    inboxUnlocked: number;
    staleDedupReset: number;
  }> {
    return { jobsRecovered: 0, inboxUnlocked: 0, staleDedupReset: 0 };
  }

  async claimNextPendingLlmJob(): Promise<PersistentLlmJob | null> {
    return null;
  }

  async finishLlmJob(): Promise<void> {
    // No-op
  }

  async getLlmJobStats(): Promise<LlmJobStatsResult> {
    return {
      pending: 0,
      inboxPending: 0,
      running: null,
      totalProcessed: 0,
      totalFailures: 0,
      totalFallbacks: 0,
      avgWaitMs: null,
      avgLatencyMs: null,
      p50LatencyMs: null,
      p95LatencyMs: null,
      lastValidAt: null,
      lastDoneReason: null,
      lastError: null,
    };
  }

  async addAudit(): Promise<void> {
    // No-op when DB is not configured
  }
}
