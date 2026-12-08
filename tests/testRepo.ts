import fs from 'node:fs';
import type {
  AcionamentoTeams,
  AgentExecutionLog,
  AlertaDesvio,
  AuditLogEntry,
  Chamado,
  ExternalDeliveryState,
  LlmInterpretation,
  OutboxActionItem,
  TicketPriority,
  UserRole,
} from '../src/shared/contracts.ts';
import { formatSaoPauloTime } from '../src/shared/time.ts';
import { hashPasswordScrypt, sanitizeForLog } from '../src/server/auth.ts';
import {
  ConflictError,
  type DedupBeginResult,
  type LlmJobStatsResult,
  type NocRepository,
  type PersistentInboxEvent,
  type PersistentLlmJob,
  type StoredUser,
  type TransactionFinalizeOptions,
} from '../src/server/repository.ts';
import { createEmptySnapshot, type NocDataSnapshot } from '../src/server/types.ts';

interface PersistedTestState {
  snapshot: NocDataSnapshot;
  users: StoredUser[];
  dedup: Record<string, { status: 'processing' | 'completed' | 'failed'; erro: string | null; updatedAt: number }>;
  inbox: PersistentInboxEvent[];
  llmJobs: PersistentLlmJob[];
  monitorLocks: Record<string, { owner: string; expiresAt: number }>;
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class TestMemoryNocRepository implements NocRepository {
  readonly isPostgres = true;
  private readonly storagePath?: string;
  private state: PersistedTestState;
  private txChain: Promise<void> = Promise.resolve();

  constructor(storagePath?: string) {
    this.storagePath = storagePath;
    this.state = {
      snapshot: createEmptySnapshot(),
      users: [],
      dedup: {},
      inbox: [],
      llmJobs: [],
      monitorLocks: {},
    };
  }

  private saveToDisk(): void {
    if (!this.storagePath) return;
    fs.writeFileSync(this.storagePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  async initialize(): Promise<void> {
    if (this.storagePath && fs.existsSync(this.storagePath)) {
      const raw = fs.readFileSync(this.storagePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedTestState>;
      this.state = {
        snapshot: parsed.snapshot || createEmptySnapshot(),
        users: parsed.users || [],
        dedup: parsed.dedup || {},
        inbox: parsed.inbox || [],
        llmJobs: parsed.llmJobs || [],
        monitorLocks: parsed.monitorLocks || {},
      };
    } else {
      this.saveToDisk();
    }
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async countUsers(): Promise<number> {
    return this.state.users.filter((u) => u.ativo).length;
  }

  async findUserByEmail(email: string): Promise<StoredUser | null> {
    const clean = email.trim().toLowerCase();
    return this.state.users.find((u) => u.email.toLowerCase() === clean) || null;
  }

  async findUserByTeamsId(teamsUserId: string): Promise<StoredUser | null> {
    const clean = teamsUserId.trim();
    if (!clean) return null;
    return this.state.users.find((u) => u.ativo && u.teamsUserId === clean) || null;
  }

  async createUser(params: {
    nome: string;
    email: string;
    password: string;
    role: UserRole;
    canalTeams: string;
    teamsUserId?: string | null;
  }): Promise<StoredUser> {
    const user: StoredUser = {
      id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      nome: params.nome,
      email: params.email.trim().toLowerCase(),
      passwordHash: hashPasswordScrypt(params.password),
      role: params.role,
      canalTeams: params.canalTeams,
      teamsUserId: params.teamsUserId?.trim() || null,
      ativo: true,
    };
    this.state.users.push(user);
    this.saveToDisk();
    return deepClone(user);
  }

  async getSnapshot(): Promise<NocDataSnapshot> {
    const snap = deepClone(this.state.snapshot);
    snap.escala = snap.escala.map((m) => ({
      ...m,
      chamadosAtribuidos: snap.chamados.filter((c) => c.analistaResponsavel === m.nome).length,
    }));
    snap.agentLogs = [...this.state.llmJobs]
      .sort((a, b) => b.criadoEmIso.localeCompare(a.criadoEmIso))
      .slice(0, 40)
      .map(
        (j): AgentExecutionLog => ({
          id: j.id,
          hora: formatSaoPauloTime(j.criadoEmIso),
          chamadoKey: j.chamadoKey,
          acao:
            j.taskType === 'chatwoot_qa'
              ? 'Extração QA de mensagem Chatwoot'
              : 'Interpretação de resposta no Teams',
          modelo: String(j.modeloConfig?.model || 'qwen3:1.7b'),
          promptVersao: j.promptVersao,
          schemaVersao: j.schemaVersao,
          doneReason: j.doneReason,
          filaEsperaMs: j.filaEsperaMs,
          evalCount: j.evalCount,
          resultadoLlm: deepClone(j.resultadoLlm),
          resultadoFallback: deepClone(j.resultadoFallback),
          erroInterpretacao: j.erro,
          latenciaMs: j.latenciaMs,
          conclusao: j.erro
            ? `Fallback aplicado após erro: ${j.erro}`
            : j.resultadoLlm
              ? 'Resposta interpretada e validada via Ollama.'
              : 'Processamento determinístico.',
          status: j.erro
            ? j.resultadoFallback
              ? 'Fallback determinístico'
              : 'Falha de interpretação'
            : 'LLM validada',
        }),
      );
    snap.handoff = {
      ...snap.handoff,
      resumoCriticos: snap.chamados.filter((c) => c.emFilaUrgencia && c.prioridade === 'Crítico').length,
      resumoEscalonados: snap.acionamentos.filter((ac) => ac.estado === 'Escalado').length,
      resumoCompromissos: snap.acionamentos.filter((ac) => ac.estado === 'Aguardando atualização').length,
    };
    return snap;
  }

  async getAuditLogs(page: number, pageSize: number): Promise<{ items: AuditLogEntry[]; total: number }> {
    const start = (Math.max(1, page) - 1) * pageSize;
    return {
      items: deepClone(this.state.snapshot.auditoria.slice(start, start + pageSize)),
      total: this.state.snapshot.auditoria.length,
    };
  }

  async updateEntitiesTransaction(
    fn: (draft: NocDataSnapshot) => void | Promise<void>,
    options?: TransactionFinalizeOptions,
  ): Promise<void> {
    const run = async () => {
      const draft = deepClone(this.state.snapshot);
      const originalChamadoVer = new Map(draft.chamados.map((c) => [c.id, c.version]));
      const originalAlertaVer = new Map(draft.alertas.map((a) => [a.id, a.version]));
      const originalAcionVer = new Map(draft.acionamentos.map((a) => [a.id, a.version]));

      await fn(draft);

      for (const c of draft.chamados) {
        const prev = originalChamadoVer.get(c.id);
        if (prev === undefined) {
          c.version = 1;
        } else {
          const current = this.state.snapshot.chamados.find((x) => x.id === c.id);
          if (!current || current.version !== prev) {
            throw new ConflictError(`Conflito de concorrência ao atualizar chamado ${c.key}.`);
          }
          c.version = prev + 1;
        }
      }

      for (const a of draft.alertas) {
        const prev = originalAlertaVer.get(a.id);
        if (prev === undefined) {
          a.version = 1;
        } else {
          const current = this.state.snapshot.alertas.find((x) => x.id === a.id);
          if (!current || current.version !== prev) {
            throw new ConflictError(`Conflito de concorrência ao atualizar alerta ${a.id}.`);
          }
          a.version = prev + 1;
        }
      }

      for (const ac of draft.acionamentos) {
        const prev = originalAcionVer.get(ac.id);
        if (prev === undefined) {
          ac.version = 1;
        } else {
          const current = this.state.snapshot.acionamentos.find((x) => x.id === ac.id);
          if (!current || current.version !== prev) {
            throw new ConflictError(`Conflito de concorrência ao atualizar acionamento ${ac.id}.`);
          }
          ac.version = prev + 1;
        }
      }

      if (options?.inboxFinalize) {
        const fin = options.inboxFinalize;
        const inbox = this.state.inbox.find((ev) => ev.id === fin.inboxEventId);
        if (inbox) {
          inbox.estado = fin.estado;
          inbox.erro = fin.erro || null;
          inbox.lockedBy = null;
          inbox.lockedUntilIso = null;
          inbox.aplicadoEmIso = fin.estado === 'aplicado' ? fin.nowUtcIso : null;
          inbox.atualizadoEmIso = new Date().toISOString();
        }
        this.state.dedup[fin.dedupKey] = {
          status: fin.dedupStatus,
          erro: fin.dedupStatus === 'failed' ? sanitizeForLog(fin.erro || 'Erro', 200) : null,
          updatedAt: Date.now(),
        };
      }

      if (options?.completeDedupKey) {
        this.state.dedup[options.completeDedupKey] = {
          status: 'completed',
          erro: null,
          updatedAt: Date.now(),
        };
      }

      this.state.snapshot = draft;
      this.saveToDisk();
    };

    const next = this.txChain.then(run, run);
    this.txChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async beginDedupEvent(dedupKey: string, _origem: string): Promise<DedupBeginResult> {
    const existing = this.state.dedup[dedupKey];
    if (existing && (existing.status === 'processing' || existing.status === 'completed')) {
      return { allowed: false, existingStatus: existing.status };
    }
    this.state.dedup[dedupKey] = { status: 'processing', erro: null, updatedAt: Date.now() };
    this.saveToDisk();
    return { allowed: true };
  }

  async completeDedupEvent(dedupKey: string): Promise<void> {
    this.state.dedup[dedupKey] = { status: 'completed', erro: null, updatedAt: Date.now() };
    this.saveToDisk();
  }

  async failDedupEvent(dedupKey: string, error: string): Promise<void> {
    this.state.dedup[dedupKey] = {
      status: 'failed',
      erro: sanitizeForLog(error, 200),
      updatedAt: Date.now(),
    };
    this.saveToDisk();
  }

  async listInboxEvents(limit = 30): Promise<PersistentInboxEvent[]> {
    return deepClone(
      [...this.state.inbox]
        .sort((a, b) => b.recebidoEmIso.localeCompare(a.recebidoEmIso))
        .slice(0, limit),
    );
  }

  async getInboxEventById(id: string): Promise<PersistentInboxEvent | null> {
    const found = this.state.inbox.find((e) => e.id === id);
    return found ? deepClone(found) : null;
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
    const existingDedup = this.state.dedup[params.dedupKey];
    if (existingDedup && (existingDedup.status === 'completed' || existingDedup.status === 'processing')) {
      return { deduplicated: true, existingStatus: existingDedup.status };
    }
    this.state.dedup[params.dedupKey] = { status: 'processing', erro: null, updatedAt: Date.now() };

    const nowIso = new Date().toISOString();
    const inboxRow: PersistentInboxEvent = {
      ...deepClone(params.inbox),
      llmJobId: params.llmJob ? params.llmJob.id : params.inbox.llmJobId,
      lockedBy: null,
      lockedUntilIso: null,
      tentativas: 0,
      erro: null,
      aplicadoEmIso: null,
      atualizadoEmIso: nowIso,
    };

    const prevIdx = this.state.inbox.findIndex((i) => i.dedupKey === params.dedupKey);
    if (prevIdx >= 0) {
      this.state.inbox[prevIdx] = inboxRow;
    } else {
      this.state.inbox.push(inboxRow);
    }

    let createdJob: PersistentLlmJob | null = null;
    if (params.llmJob) {
      createdJob = {
        ...deepClone(params.llmJob),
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
        atualizadoEmIso: params.llmJob.criadoEmIso,
      };
      this.state.llmJobs.push(createdJob);
    }

    this.saveToDisk();
    return {
      deduplicated: false,
      inbox: deepClone(inboxRow),
      llmJob: createdJob ? deepClone(createdJob) : null,
    };
  }

  async promoteDeferredInboxToLlmQueue(maxPending: number): Promise<number> {
    const active = this.state.llmJobs.filter((j) => j.status === 'pending' || j.status === 'running').length;
    const room = Math.max(0, maxPending - active);
    if (room <= 0) return 0;

    const nowMs = Date.now();
    const deferred = this.state.inbox
      .filter((e) => e.estado === 'recebido' && (!e.lockedUntilIso || new Date(e.lockedUntilIso).getTime() < nowMs))
      .sort((a, b) => a.recebidoEmIso.localeCompare(b.recebidoEmIso))
      .slice(0, room);

    let promoted = 0;
    for (const inbox of deferred) {
      const jobId = `llm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const nowIso = new Date().toISOString();
      const ctxPrompt =
        inbox.contextSnapshot && typeof inbox.contextSnapshot.promptText === 'string'
          ? inbox.contextSnapshot.promptText
          : null;
      this.state.llmJobs.push({
        id: jobId,
        inboxEventId: inbox.id,
        taskType: 'teams_reply',
        chamadoKey: inbox.chamadoKey || 'DESCONHECIDO',
        acionamentoId: inbox.acionamentoId,
        autor: inbox.senderName,
        mensagem: String(inbox.rawPayload.text || ''),
        contextoPrompt: ctxPrompt,
        promptVersao: String(inbox.contextSnapshot?.promptVersao || 'teams-extract-v2'),
        schemaVersao: String(inbox.contextSnapshot?.schemaVersao || '1.1.0'),
        modeloConfig: null,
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
        criadoEmIso: nowIso,
        atualizadoEmIso: nowIso,
      });
      inbox.estado = 'aguardando_inferencia';
      inbox.llmJobId = jobId;
      inbox.atualizadoEmIso = nowIso;
      promoted += 1;
    }

    if (promoted > 0) this.saveToDisk();
    return promoted;
  }

  async claimReadyInboxEventForApplication(
    owner: string,
    leaseSeconds: number,
  ): Promise<{ inbox: PersistentInboxEvent; llmJob: PersistentLlmJob | null } | null> {
    const nowMs = Date.now();
    const ready = this.state.inbox
      .filter(
        (e) =>
          e.estado === 'inferencia_concluida' &&
          (!e.lockedUntilIso || new Date(e.lockedUntilIso).getTime() < nowMs),
      )
      .sort((a, b) => a.recebidoEmIso.localeCompare(b.recebidoEmIso))[0];
    if (!ready) return null;

    ready.lockedBy = owner;
    ready.lockedUntilIso = new Date(nowMs + leaseSeconds * 1000).toISOString();
    ready.tentativas += 1;
    ready.atualizadoEmIso = new Date().toISOString();
    const llmJob = ready.llmJobId ? this.state.llmJobs.find((j) => j.id === ready.llmJobId) || null : null;
    this.saveToDisk();
    return { inbox: deepClone(ready), llmJob: llmJob ? deepClone(llmJob) : null };
  }

  async markInboxInferenceCompleted(inboxEventId: string, llmJobId: string): Promise<void> {
    const ev = this.state.inbox.find((e) => e.id === inboxEventId);
    if (ev && (ev.estado === 'recebido' || ev.estado === 'aguardando_inferencia')) {
      ev.estado = 'inferencia_concluida';
      ev.llmJobId = llmJobId;
      ev.lockedBy = null;
      ev.lockedUntilIso = null;
      ev.atualizadoEmIso = new Date().toISOString();
      this.saveToDisk();
    }
  }

  async releaseInboxLock(inboxEventId: string, error?: string | null, markFailed = false): Promise<void> {
    const ev = this.state.inbox.find((e) => e.id === inboxEventId);
    if (ev) {
      if (markFailed) ev.estado = 'falha';
      if (error) ev.erro = sanitizeForLog(error, 200);
      ev.lockedBy = null;
      ev.lockedUntilIso = null;
      ev.atualizadoEmIso = new Date().toISOString();
      this.saveToDisk();
    }
  }

  async acquireMonitorLock(lockName: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const now = Date.now();
    const cur = this.state.monitorLocks[lockName];
    if (cur && cur.expiresAt >= now && cur.owner !== owner) {
      return false;
    }
    this.state.monitorLocks[lockName] = { owner, expiresAt: now + ttlSeconds * 1000 };
    this.saveToDisk();
    return true;
  }

  async releaseMonitorLock(lockName: string, owner: string): Promise<void> {
    if (this.state.monitorLocks[lockName]?.owner === owner) {
      delete this.state.monitorLocks[lockName];
      this.saveToDisk();
    }
  }

  async listPendingOutbox(nowIso: string): Promise<OutboxActionItem[]> {
    const nowMs = new Date(nowIso).getTime();
    return deepClone(
      this.state.snapshot.outbox
        .filter(
          (o) =>
            o.estado === 'solicitada' &&
            new Date(o.proximaTentativaIso).getTime() <= nowMs &&
            o.tentativas < o.maxTentativas,
        )
        .slice(0, 20),
    );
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
    const ob = this.state.snapshot.outbox.find((o) => o.id === id);
    if (ob) {
      ob.estado = patch.estado;
      ob.tentativas = patch.tentativas;
      ob.proximaTentativaIso = patch.proximaTentativaIso;
      ob.erro = patch.erro;
      ob.externalId = patch.externalId;
      ob.atualizadoEmIso = new Date().toISOString();
      this.saveToDisk();
    }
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
    const created: PersistentLlmJob = {
      ...deepClone(job),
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
    this.state.llmJobs.push(created);
    this.saveToDisk();
    return deepClone(created);
  }

  async recoverInterruptedLlmJobs(leaseSeconds = 60): Promise<{
    jobsRecovered: number;
    inboxUnlocked: number;
    staleDedupReset: number;
  }> {
    const nowMs = Date.now();
    let jobsRecovered = 0;
    for (const j of this.state.llmJobs) {
      if (j.status === 'running') {
        j.status = 'pending';
        j.atualizadoEmIso = new Date().toISOString();
        jobsRecovered += 1;
      }
    }

    let inboxUnlocked = 0;
    for (const ev of this.state.inbox) {
      if (
        ev.lockedUntilIso &&
        new Date(ev.lockedUntilIso).getTime() < nowMs &&
        ev.estado !== 'aplicado' &&
        ev.estado !== 'rejeitado'
      ) {
        ev.lockedBy = null;
        ev.lockedUntilIso = null;
        inboxUnlocked += 1;
      }
      if (ev.estado === 'aguardando_inferencia' && ev.llmJobId) {
        const linked = this.state.llmJobs.find((j) => j.id === ev.llmJobId);
        if (linked && (linked.status === 'completed' || linked.status === 'failed')) {
          ev.estado = 'inferencia_concluida';
          ev.lockedBy = null;
          ev.lockedUntilIso = null;
        }
      }
    }

    let staleDedupReset = 0;
    for (const [k, d] of Object.entries(this.state.dedup)) {
      const hasPendingInbox = this.state.inbox.some(
        (i) =>
          i.dedupKey === k &&
          (i.estado === 'recebido' || i.estado === 'aguardando_inferencia' || i.estado === 'inferencia_concluida'),
      );
      if (d.status === 'processing' && nowMs - d.updatedAt > leaseSeconds * 1000 && !hasPendingInbox) {
        this.state.dedup[k] = {
          status: 'failed',
          erro: 'Lease expirado após reinício sem conclusão.',
          updatedAt: nowMs,
        };
        staleDedupReset += 1;
      }
    }

    this.saveToDisk();
    return { jobsRecovered, inboxUnlocked, staleDedupReset };
  }

  async claimNextPendingLlmJob(): Promise<PersistentLlmJob | null> {
    const next = this.state.llmJobs
      .filter((j) => j.status === 'pending')
      .sort((a, b) => a.criadoEmIso.localeCompare(b.criadoEmIso))[0];
    if (!next) return null;
    next.status = 'running';
    next.atualizadoEmIso = new Date().toISOString();
    this.saveToDisk();
    return deepClone(next);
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
    const job = this.state.llmJobs.find((j) => j.id === id);
    if (!job) return;
    job.status = patch.status;
    job.resultadoLlm = patch.resultadoLlm;
    job.resultadoFallback = patch.resultadoFallback;
    job.erro = patch.erro;
    job.doneReason = patch.doneReason || null;
    job.evalCount = patch.evalCount ?? null;
    job.promptEvalCount = patch.promptEvalCount ?? null;
    job.filaEsperaMs = patch.filaEsperaMs ?? null;
    job.inferenciaMs = patch.inferenciaMs ?? null;
    job.latenciaMs = patch.latenciaMs;
    job.atualizadoEmIso = new Date().toISOString();
    this.saveToDisk();
  }

  async getLlmJobStats(): Promise<LlmJobStatsResult> {
    const pending = this.state.llmJobs.filter((j) => j.status === 'pending').length;
    const inboxPending = this.state.inbox.filter(
      (i) => i.estado === 'recebido' || i.estado === 'aguardando_inferencia' || i.estado === 'inferencia_concluida',
    ).length;
    const running = this.state.llmJobs.find((j) => j.status === 'running')?.chamadoKey || null;
    const done = this.state.llmJobs.filter((j) => j.status === 'completed' || j.status === 'failed');
    const latencies = done
      .map((j) => j.latenciaMs)
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b);
    const waits = done.map((j) => j.filaEsperaMs).filter((v): v is number => typeof v === 'number');
    const lastValid = [...done].reverse().find((j) => j.resultadoLlm && !j.erro);
    const lastErr = [...done].reverse().find((j) => j.erro);
    const lastReason = [...done].reverse().find((j) => j.doneReason);

    return {
      pending,
      inboxPending,
      running,
      totalProcessed: done.length,
      totalFailures: done.filter((j) => Boolean(j.erro)).length,
      totalFallbacks: done.filter((j) => Boolean(j.resultadoFallback)).length,
      avgWaitMs: waits.length > 0 ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) : null,
      avgLatencyMs:
        latencies.length > 0
          ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
          : null,
      p50LatencyMs: latencies.length > 0 ? latencies[Math.floor((latencies.length - 1) * 0.5)] : null,
      p95LatencyMs: latencies.length > 0 ? latencies[Math.floor((latencies.length - 1) * 0.95)] : null,
      lastValidAt: lastValid ? formatSaoPauloTime(lastValid.atualizadoEmIso) : null,
      lastDoneReason: lastReason?.doneReason || null,
      lastError: lastErr?.erro || null,
    };
  }

  async addAudit(entry: Omit<AuditLogEntry, 'id'>): Promise<void> {
    this.state.snapshot.auditoria.unshift({
      id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ...entry,
    });
    this.saveToDisk();
  }
}

export async function seedTestTicket(
  repo: NocRepository,
  params: {
    key: string;
    analistaResponsavel?: string | null;
    prioridade?: TicketPriority;
    operadora?: string;
    circuito?: string;
    chatwootConversationId?: string | null;
    nowIso?: string;
  },
): Promise<{ chamado: Chamado; alerta: AlertaDesvio; acionamento: AcionamentoTeams }> {
  const nowIso = params.nowIso || '2026-12-09T08:00:00.000Z';
  const chId = `ch-${params.key.toLowerCase()}`;
  const alId = `al-${params.key.toLowerCase()}`;
  const acId = `ac-${params.key.toLowerCase()}`;

  const chamado: Chamado = {
    id: chId,
    key: params.key,
    chatwootConversationId: params.chatwootConversationId ?? `CW-${params.key}`,
    titulo: `Teste operacional ${params.key}`,
    cliente: 'Cliente Teste SA',
    circuito: params.circuito || `CIR-${params.key}`,
    operadora: params.operadora || 'Operadora A',
    prioridade: params.prioridade || 'Crítico',
    analistaResponsavel: params.analistaResponsavel ?? null,
    protocoloRelatado: null,
    protocoloVerificado: null,
    evidenciaVerificada: false,
    evidenciaOrigem: null,
    evidenciaReferencia: null,
    evidenciaValidadaPor: null,
    evidenciaValidadaEmUtc: null,
    vinculoAmbiguo: false,
    slaConsumidoPercent: 72,
    slaVenceEmIso: '2026-12-09T09:30:00.000Z',
    aberturaEmIso: nowIso,
    ultimaAtualizacaoJiraIso: nowIso,
    ultimaMsgChatwootIso: nowIso,
    jiraUrl: null,
    chatwootUrl: null,
    emFilaUrgencia: true,
    periodo: 'turno',
    incidenteJiraEncerrado: false,
    version: 1,
  };

  const alerta: AlertaDesvio = {
    id: alId,
    chamadoId: chId,
    dedupKey: `rule:R-01:${params.key}`,
    regraId: 'R-01',
    regraVersao: 'v2.4',
    tipoDesvio: 'Operadora sem retorno',
    resumoCurto: `Alerta ativo para ${params.key}`,
    descricaoCompleta: `Acompanhamento de QA para ${params.key}`,
    criticidade: chamado.prioridade,
    fatosRegistrados: ['Incidente sintético de teste'],
    inferenciaLlm: 'Aguardando retorno e protocolo',
    informacaoAusente: 'Protocolo e previsão',
    status: 'ativo',
    criadoEmIso: nowIso,
    adiadoAteIso: null,
    justificativaAdiamento: null,
    resolvidoPor: null,
    resolvidoEmIso: null,
    version: 1,
  };

  const acionamento: AcionamentoTeams = {
    id: acId,
    chamadoId: chId,
    alertaId: alId,
    analistaDestinatario: params.analistaResponsavel || 'Plantão NOC',
    teamsConversationId: `conv-${params.key.toLowerCase()}`,
    teamsMessageId: `msg-${params.key.toLowerCase()}`,
    estado: 'Aguardando resposta',
    deliveryState: 'confirmada_externamente',
    enviadoEmIso: nowIso,
    prazoReconhecimentoIso: '2026-12-09T08:10:00.000Z',
    prazoTratamentoIso: '2026-12-09T08:25:00.000Z',
    ultimaCobrancaTexto: 'Cobrança inicial enviada no canal.',
    ultimaCobrancaEmIso: nowIso,
    ultimaRespostaTexto: null,
    ultimaRespostaAutor: null,
    ultimaRespostaEmIso: null,
    providenciaRelatada: null,
    proximaAtualizacaoIso: null,
    proximaAtualizacaoLabel: '—',
    proximaExecucaoMonitorIso: '2026-12-09T08:10:00.000Z',
    nivelEscalonamento: 1,
    tentativasCobranca: 1,
    acaoSugerida: 'Cobrar atualização objetiva e protocolo',
    eventos: [
      {
        id: `ev-${params.key.toLowerCase()}-1`,
        horaIso: nowIso,
        horaLabel: formatSaoPauloTime(nowIso),
        origem: 'Sentinel',
        autor: 'NOC Sentinel',
        texto: 'Acionamento inicial registrado para teste.',
        tipo: 'outreach',
        deliveryState: 'confirmada_externamente',
        externalId: `msg-${params.key.toLowerCase()}`,
      },
    ],
    version: 1,
  };

  await repo.updateEntitiesTransaction((draft) => {
    draft.chamados.push(chamado);
    draft.alertas.push(alerta);
    draft.acionamentos.push(acionamento);
  });

  return { chamado, alerta, acionamento };
}
