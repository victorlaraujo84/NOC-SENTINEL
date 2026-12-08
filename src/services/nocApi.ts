import type {
  AgentExecutionLog,
  AuditLogEntry,
  EvidenceOrigin,
  HandoffReportDTO,
  InboxEventDTO,
  IntegrationSystemStatus,
  LlmQueueTelemetry,
  MaintenanceWindow,
  MessageCorrelation,
  ModeConfigDTO,
  OutboxActionItem,
  QaRule,
  QueueItemDTO,
  QueueResponseDTO,
  SessionDTO,
  ShiftMember,
  TicketActionType,
  UserRole,
} from '../shared/contracts';

let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  };

  if (inMemoryToken) {
    headers.Authorization = `Bearer ${inMemoryToken}`;
  }

  const res = await fetch(url, { ...init, headers });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json?.error || json?.message || `Erro HTTP ${res.status}`);
  }
  return json as T;
}

export const nocApi = {
  getModeConfig(): Promise<ModeConfigDTO> {
    return apiFetch<ModeConfigDTO>('/api/config/mode');
  },

  async bootstrapAdmin(payload: {
    nome: string;
    email: string;
    password: string;
    canalTeams?: string;
    teamsUserId?: string;
  }): Promise<SessionDTO> {
    const session = await apiFetch<SessionDTO>('/api/auth/bootstrap', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    inMemoryToken = session.token;
    return session;
  },

  async login(payload: { email: string; password: string }): Promise<SessionDTO> {
    const session = await apiFetch<SessionDTO>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    inMemoryToken = session.token;
    return session;
  },

  createUser(payload: {
    nome: string;
    email: string;
    password: string;
    role: UserRole;
    canalTeams: string;
    teamsUserId?: string;
  }): Promise<{
    id: string;
    nome: string;
    email: string;
    role: UserRole;
    canalTeams: string;
    teamsUserId?: string | null;
  }> {
    return apiFetch('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getQueue(params: {
    prioridade?: string;
    operadora?: string;
    cliente?: string;
    analista?: string;
    estado?: string;
    desvio?: string;
    periodo?: string;
    somenteVencidos?: boolean;
    incluirNominais?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<QueueResponseDTO> {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== '' && v !== false) {
        sp.set(k, String(v));
      }
    });
    return apiFetch<QueueResponseDTO>(`/api/queue?${sp.toString()}`);
  },

  getTicketDetail(key: string): Promise<QueueItemDTO> {
    return apiFetch<QueueItemDTO>(`/api/tickets/${encodeURIComponent(key)}`);
  },

  performTicketAction(
    key: string,
    payload: {
      action: TicketActionType;
      nota?: string;
      protocolo?: string;
      evidenciaOrigem?: EvidenceOrigin;
      evidenciaReferencia?: string;
      minutosAtualizacao?: number;
      expectedVersion?: number;
    },
  ): Promise<{ ok: boolean; message: string; item?: QueueItemDTO }> {
    return apiFetch(`/api/tickets/${encodeURIComponent(key)}/actions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  confirmCorrelation(
    correlationId: string,
    chamadoKey: string,
  ): Promise<{ ok: boolean; message: string }> {
    return apiFetch(`/api/correlations/${encodeURIComponent(correlationId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ chamadoKey }),
    });
  },

  rejectCorrelation(correlationId: string): Promise<{ ok: boolean; message: string }> {
    return apiFetch(`/api/correlations/${encodeURIComponent(correlationId)}/reject`, {
      method: 'POST',
    });
  },

  syncNow(): Promise<{
    ok: boolean;
    message: string;
    jiraSynced: boolean;
    queue: QueueResponseDTO;
  }> {
    return apiFetch('/api/sync', { method: 'POST' });
  },

  getRules(): Promise<{ regras: QaRule[] }> {
    return apiFetch('/api/rules');
  },

  createRule(rule: Partial<QaRule>): Promise<{ rule: QaRule; regras: QaRule[] }> {
    return apiFetch('/api/rules', {
      method: 'POST',
      body: JSON.stringify(rule),
    });
  },

  updateRule(
    id: string,
    patch: { ativa?: boolean; prazoReconhecimentoMin?: number; prazoTratamentoMin?: number },
  ): Promise<{ rule: QaRule; regras: QaRule[] }> {
    return apiFetch(`/api/rules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  getShift(): Promise<{
    escala: ShiftMember[];
    janelasManutencao: MaintenanceWindow[];
  }> {
    return apiFetch('/api/shift');
  },

  createMaintenanceWindow(payload: {
    operadora: string;
    circuito: string;
    inicioLabel: string;
    fimLabel: string;
    descricao: string;
    suprimirAlertas: boolean;
  }): Promise<{ janelasManutencao: MaintenanceWindow[] }> {
    return apiFetch('/api/shift/maintenance', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getIntegrations(): Promise<{
    integracoes: IntegrationSystemStatus[];
    llm: LlmQueueTelemetry;
    retryQueue: OutboxActionItem[];
    agentLogs: AgentExecutionLog[];
    correlacoes?: MessageCorrelation[];
    inboxEventos?: InboxEventDTO[];
  }> {
    return apiFetch('/api/integrations');
  },

  probeOllama(): Promise<{
    diagnostic: {
      reachable: boolean;
      modelPresent: boolean;
      model: string;
      thinkParamSent: boolean;
      thinkSupported: boolean;
      schemaValid: boolean;
      doneReason: string | null;
      evalCount: number | null;
      promptEvalCount: number | null;
      latencyMs: number | null;
      adjustments: string[];
      error: string | null;
    };
    telemetry: LlmQueueTelemetry;
  }> {
    return apiFetch('/api/integrations/ollama/probe', { method: 'POST' });
  },

  getAuditLog(page = 1): Promise<{ items: AuditLogEntry[]; total: number; page: number }> {
    return apiFetch(`/api/audit?page=${page}`);
  },

  getHandoff(): Promise<HandoffReportDTO> {
    return apiFetch('/api/handoff');
  },

  saveHandoff(observacoes: string): Promise<HandoffReportDTO> {
    return apiFetch('/api/handoff', {
      method: 'POST',
      body: JSON.stringify({ observacoes }),
    });
  },
};
