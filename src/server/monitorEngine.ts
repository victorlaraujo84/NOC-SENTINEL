import type {
  AcionamentoTeams,
  AlertaDesvio,
  Chamado,
  IntegrationSystemStatus,
  LlmInterpretation,
  MaintenanceWindow,
  OutboxActionItem,
  OutreachState,
  QaRule,
  QueueItemDTO,
  QueueKpis,
  QueueResponseDTO,
  TicketActionType,
  TicketPriority,
  UserRole,
} from '../shared/contracts.ts';
import {
  type ClockProvider,
  addMinutesUtc,
  diffMinutesUtc,
  formatSaoPauloTime,
  resolveAbsoluteSaoPauloTimeToUtc,
} from '../shared/time.ts';
import { ChatwootAdapter, JiraAdapter, TeamsAdapter } from './adapters/providers.ts';
import { sanitizeForLog } from './auth.ts';
import type { NocRuntimeConfig } from './config.ts';
import { evaluateMessageCorrelation, type IncomingChatwootMessage } from './correlator.ts';
import { parsePortugueseReplyDeterministically } from './fallbackParser.ts';
import {
  CHATWOOT_PROMPT_VERSION,
  CHATWOOT_SCHEMA_VERSION,
  type PersistentSerializedLlmQueue,
  PROMPT_VERSION,
  SCHEMA_VERSION,
} from './llmQueue.ts';
import type { OutboxWorker } from './outboxWorker.ts';
import {
  ConflictError,
  type NocRepository,
  type PersistentInboxEvent,
  type PersistentLlmJob,
} from './repository.ts';
import type { NocDataSnapshot } from './types.ts';

function redactSecretsPreserveText(input: string, maxLen = 4000): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(token|password|secret|api_key|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .trim()
    .slice(0, maxLen);
}

export function isRuleApplicable(params: {
  rule: QaRule;
  prioridade: string;
  cliente: string;
  operadora: string;
  nowUtc: Date;
}): boolean {
  const { rule, prioridade, cliente, operadora, nowUtc } = params;
  if (!rule.ativa) return false;

  const todayIso = nowUtc.toISOString().slice(0, 10);
  if (rule.vigenciaInicio && todayIso < rule.vigenciaInicio) return false;
  if (rule.vigenciaFim && todayIso > rule.vigenciaFim) return false;

  if (
    rule.prioridadesAplicaveis.length > 0 &&
    !rule.prioridadesAplicaveis.includes(prioridade as QaRule['prioridadesAplicaveis'][number])
  ) {
    return false;
  }
  if (
    !rule.clientesAplicaveis.includes('Todos') &&
    !rule.clientesAplicaveis.includes(cliente)
  ) {
    return false;
  }
  if (
    !rule.operadorasAplicaveis.includes('Todas') &&
    !rule.operadorasAplicaveis.includes(operadora)
  ) {
    return false;
  }
  return true;
}

export function isInsideSuppressedMaintenance(params: {
  windows: MaintenanceWindow[];
  operadora: string;
  circuito: string;
  nowUtc: Date;
}): MaintenanceWindow | null {
  const nowMs = params.nowUtc.getTime();
  return (
    params.windows.find((w) => {
      if (!w.suprimirAlertas) return false;
      const startMs = new Date(w.inicioIso).getTime();
      const endMs = new Date(w.fimIso).getTime();
      if (nowMs < startMs || nowMs > endMs) return false;
      const opMatch = !w.operadora || w.operadora === params.operadora;
      const circMatch = !w.circuito || w.circuito === params.circuito;
      return opMatch && circMatch;
    }) || null
  );
}

export function formatRemainingText(mins: number, estado: OutreachState): string {
  if (estado === 'Resolvido') return 'Concluído';
  if (estado === 'Em tratamento' && mins > 0) return `Restam ${String(mins).padStart(2, '0')}min`;
  if (mins < 0) {
    return `Vencido há ${String(Math.abs(mins)).padStart(2, '0')}min`;
  }
  return `Restam ${String(mins).padStart(2, '0')}min`;
}

export function getAllowedActions(params: {
  role: UserRole;
  actorName: string;
  analistaResponsavel: string | null;
  analistaDestinatario: string;
  estado: OutreachState;
  alertResolved: boolean;
}): TicketActionType[] {
  if (params.alertResolved || params.estado === 'Resolvido') return [];
  const isOwner =
    params.role === 'coordenador' ||
    params.analistaResponsavel === null ||
    params.analistaResponsavel === params.actorName ||
    params.analistaDestinatario === params.actorName;

  if (!isOwner) return [];

  const list: TicketActionType[] = [
    'assumir',
    'registrar_providencia',
    'informar_atualizacao',
    'adiar',
    'resolver',
  ];
  if (params.estado === 'Aguardando resposta') {
    list.unshift('reconhecer');
  }
  if (params.role === 'coordenador' || params.estado !== 'Escalado') {
    list.push('escalar');
  }
  return list;
}

export function validateStateTransition(params: {
  currentState: OutreachState;
  action: TicketActionType;
  incomingEventUtc?: string;
  lastReplyUtc?: string | null;
}): { valid: boolean; reason?: string } {
  if (params.currentState === 'Resolvido') {
    return {
      valid: false,
      reason: 'Acionamento já resolvido; não pode ser reaberto por ação ou mensagem atrasada.',
    };
  }
  if (
    params.incomingEventUtc &&
    params.lastReplyUtc &&
    new Date(params.incomingEventUtc).getTime() < new Date(params.lastReplyUtc).getTime()
  ) {
    return {
      valid: false,
      reason: 'Evento atrasado ignorado: já existe resposta ou compromisso mais recente registrado.',
    };
  }
  if (params.action === 'reconhecer' && params.currentState !== 'Aguardando resposta') {
    return {
      valid: false,
      reason: `Estado atual "${params.currentState}" já superou o reconhecimento inicial.`,
    };
  }
  return { valid: true };
}

export class NocMonitorEngine {
  private readonly repo: NocRepository;
  private readonly cfg: NocRuntimeConfig;
  private readonly clock: ClockProvider;
  private readonly llmQueue: PersistentSerializedLlmQueue;
  private readonly outboxWorker: OutboxWorker;
  private readonly jira: JiraAdapter;
  private readonly chatwoot: ChatwootAdapter;
  private readonly teams: TeamsAdapter;
  private readonly instanceOwnerId = `engine-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  private lastMonitorRunUtc: string | null = null;
  private applyingInbox = false;

  constructor(params: {
    repo: NocRepository;
    cfg: NocRuntimeConfig;
    clock: ClockProvider;
    llmQueue: PersistentSerializedLlmQueue;
    outboxWorker: OutboxWorker;
  }) {
    this.repo = params.repo;
    this.cfg = params.cfg;
    this.clock = params.clock;
    this.llmQueue = params.llmQueue;
    this.outboxWorker = params.outboxWorker;
    this.jira = new JiraAdapter(params.cfg);
    this.chatwoot = new ChatwootAdapter(params.cfg);
    this.teams = new TeamsAdapter(params.cfg);
    this.llmQueue.setOnInboxReadyHandler(async () => {
      await this.applyReadyInboxEvents();
    });
  }

  getNowUtc(): Date {
    return this.clock.now();
  }

  async getQueue(filters: {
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
    role: UserRole;
    actorName: string;
  }): Promise<QueueResponseDTO> {
    const snap = await this.repo.getSnapshot();
    const nowUtc = this.clock.now();
    const nowIso = nowUtc.toISOString();
    const page = Math.max(1, filters.page || 1);
    const pageSize = Math.min(50, Math.max(1, filters.pageSize || 20));

    const alertaMap = new Map(snap.alertas.map((a) => [a.id, a]));
    const chamadoMap = new Map(snap.chamados.map((c) => [c.id, c]));

    const joined: QueueItemDTO[] = [];
    for (const ac of snap.acionamentos) {
      const chamado = chamadoMap.get(ac.chamadoId);
      const alerta = alertaMap.get(ac.alertaId);
      if (!chamado || !alerta) continue;

      const deadlineIso =
        ac.estado === 'Aguardando resposta'
          ? ac.prazoReconhecimentoIso
          : ac.estado === 'Aguardando atualização' && ac.proximaAtualizacaoIso
            ? ac.proximaAtualizacaoIso
            : ac.prazoTratamentoIso;

      const mins = diffMinutesUtc(deadlineIso, nowUtc);
      const prazoVencido = mins < 0 && ac.estado !== 'Resolvido' && alerta.status !== 'resolvido';

      const pendingCorrs = snap.correlacoes.filter(
        (c) =>
          c.estadoConfirmacao === 'pendente_confirmacao' &&
          (c.chamadoKey === chamado.key ||
            c.candidatos.includes(chamado.key) ||
            c.chatwootConversationId === chamado.chatwootConversationId),
      );
      const pendingOutbox = snap.outbox.filter(
        (o) => o.chamadoId === chamado.id && o.estado !== 'confirmada_externamente',
      );

      joined.push({
        chamado,
        alerta,
        acionamento: ac,
        prazoRestanteMinutos: mins,
        prazoTexto: formatRemainingText(mins, ac.estado),
        prazoVencido,
        acoesPermitidas: getAllowedActions({
          role: filters.role,
          actorName: filters.actorName,
          analistaResponsavel: chamado.analistaResponsavel,
          analistaDestinatario: ac.analistaDestinatario,
          estado: ac.estado,
          alertResolved: alerta.status === 'resolvido',
        }),
        correlacoesPendentes: pendingCorrs,
        entregasPendentes: pendingOutbox,
      });
    }

    const scopeItems = filters.incluirNominais
      ? joined
      : joined.filter((i) => i.chamado.emFilaUrgencia && i.alerta.status !== 'resolvido');

    scopeItems.sort((a, b) => {
      const rank = (p: string) => (p === 'Crítico' ? 0 : p === 'Atenção' ? 1 : 2);
      const d = rank(a.chamado.prioridade) - rank(b.chamado.prioridade);
      if (d !== 0) return d;
      return a.prazoRestanteMinutos - b.prazoRestanteMinutos;
    });

    const filtered = scopeItems.filter((item) => {
      if (filters.prioridade && item.chamado.prioridade !== filters.prioridade) return false;
      if (filters.operadora && item.chamado.operadora !== filters.operadora) return false;
      if (filters.cliente && item.chamado.cliente !== filters.cliente) return false;
      if (filters.analista) {
        if (filters.analista === 'Sem responsável') {
          if (item.chamado.analistaResponsavel !== null) return false;
        } else if (
          item.chamado.analistaResponsavel !== filters.analista &&
          item.acionamento.analistaDestinatario !== filters.analista
        ) {
          return false;
        }
      }
      if (filters.estado && item.acionamento.estado !== filters.estado) return false;
      if (filters.desvio && item.alerta.tipoDesvio !== filters.desvio) return false;
      if (filters.periodo === '2h' && item.chamado.periodo !== '2h') return false;
      if (filters.periodo === 'turno' && item.chamado.periodo === '24h') return false;
      if (filters.somenteVencidos && !item.prazoVencido) return false;
      return true;
    });

    const start = (page - 1) * pageSize;
    const paged = filtered.slice(start, start + pageSize);

    const urgentActive = joined.filter(
      (i) => i.chamado.emFilaUrgencia && i.alerta.status !== 'resolvido',
    );
    const criticos = urgentActive.filter((i) => i.chamado.prioridade === 'Crítico');
    const criticosSemResp = criticos.filter((i) => !i.chamado.analistaResponsavel);
    const slasRisco = urgentActive.filter((i) => i.chamado.slaConsumidoPercent >= 70);
    const opsSemRetorno = urgentActive.filter(
      (i) => i.alerta.tipoDesvio === 'Operadora sem retorno',
    );
    const aguardandoTeams = urgentActive.filter(
      (i) =>
        i.acionamento.estado === 'Aguardando resposta' ||
        i.acionamento.estado === 'Aguardando esclarecimento' ||
        i.acionamento.estado === 'Reconhecido',
    );
    const semProvidencia = urgentActive.filter((i) => !i.acionamento.providenciaRelatada);
    const escalados = urgentActive.filter((i) => i.acionamento.estado === 'Escalado');

    const positiveMins = urgentActive.map((i) => i.prazoRestanteMinutos).filter((m) => m >= 0);
    const minPrazo = positiveMins.length > 0 ? Math.min(...positiveMins) : null;

    const integrations = await this.getIntegrationStatuses();
    const conexoesAtivas = integrations.filter(
      (i) => i.estadoOperacional === 'ativo' || i.estadoOperacional === 'pronto_para_operar',
    ).length;
    const anyDown = integrations.some((i) => i.estadoOperacional === 'indisponivel');
    const lag = snap.ultimaSincronizacaoUtc
      ? Math.max(
          0,
          Math.round((nowUtc.getTime() - new Date(snap.ultimaSincronizacaoUtc).getTime()) / 60_000),
        )
      : null;

    const kpis: QueueKpis = {
      criticosAbertos: criticos.length,
      criticosSemResponsavel: criticosSemResp.length,
      slasEmRisco: slasRisco.length,
      menorPrazoLabel:
        minPrazo !== null
          ? `Menor prazo: ${String(minPrazo).padStart(2, '0')}min`
          : escalados.length > 0
            ? 'Prazo vencido em escalação'
            : 'Nenhum prazo ativo',
      operadorasSemRetorno: opsSemRetorno.length,
      maiorEsperaLabel: opsSemRetorno.length > 0 ? 'Aguardando retorno' : 'Sem espera crítica',
      aguardandoTeams: aguardandoTeams.length,
      semProvidencia: semProvidencia.length,
      escalonamentosAtivos: escalados.length,
      conexoesAtivas,
      conexoesTotal: integrations.length,
      dadosAtualizadosEmDia: lag !== null && lag <= 5 && !anyDown,
      atrasoMaximoMinutos: lag,
    };

    const llmTele = await this.llmQueue.getTelemetry();

    return {
      mode: this.cfg.mode,
      horaAtualUtc: nowIso,
      horaAtualLabel: formatSaoPauloTime(nowUtc),
      ultimaSincronizacaoLabel: snap.ultimaSincronizacaoUtc
        ? formatSaoPauloTime(snap.ultimaSincronizacaoUtc)
        : null,
      dadosDesatualizados: lag !== null ? lag > 5 : true,
      atrasoDadosMinutos: lag,
      llmDegradada:
        llmTele.estadoOperacional === 'indisponivel' || llmTele.estadoOperacional === 'degradado',
      integracaoIndisponivel: anyDown,
      kpis,
      items: paged,
      totalFiltrado: filtered.length,
      totalGeralUrgencia: urgentActive.length,
      totalMonitorados: snap.chamados.length,
      alertasAtivosCount: urgentActive.length,
      escalonamentosCount: escalados.length,
      page,
      pageSize,
    };
  }

  async getIntegrationStatuses(): Promise<IntegrationSystemStatus[]> {
    const snap = await this.repo.getSnapshot();
    const dbOk = await this.repo.ping();
    const llmTele = await this.llmQueue.getTelemetry();

    const jiraHealth = this.jira.isConfigured()
      ? await this.jira.checkHealth()
      : { state: 'nao_configurado' as const, error: 'Credenciais Jira não configuradas.' };

    const cwHealth = this.chatwoot.isConfigured()
      ? await this.chatwoot.checkHealth()
      : { state: 'nao_configurado' as const, error: 'Credenciais Chatwoot não configuradas.' };

    const teamsReady = this.teams.getReadinessState();

    const countOutbox = (dest: OutboxActionItem['destino']) => ({
      pendentes: snap.outbox.filter(
        (o) => o.destino === dest && (o.estado === 'solicitada' || o.estado === 'em_processamento'),
      ).length,
      falhas: snap.outbox.filter((o) => o.destino === dest && o.estado === 'falha').length,
      desconhecidas: snap.outbox.filter(
        (o) => o.destino === dest && o.estado === 'resultado_desconhecido',
      ).length,
    });

    const syncLabel = snap.ultimaSincronizacaoUtc
      ? formatSaoPauloTime(snap.ultimaSincronizacaoUtc)
      : null;
    const monitorLabel = this.lastMonitorRunUtc
      ? formatSaoPauloTime(this.lastMonitorRunUtc)
      : null;
    const lag: number | null = snap.ultimaSincronizacaoUtc
      ? Math.max(
          0,
          Math.round((this.clock.now().getTime() - new Date(snap.ultimaSincronizacaoUtc).getTime()) / 60_000),
        )
      : null;

    return [
      {
        id: 'postgres',
        nome: 'PostgreSQL (Persistência Real)',
        estadoOperacional: this.repo.isPostgres
          ? dbOk
            ? 'ativo'
            : 'indisponivel'
          : 'nao_configurado',
        suporteEscritaReal: this.repo.isPostgres && dbOk,
        ultimaSincronizacaoOk: syncLabel,
        atrasoDadosMinutos: lag,
        ultimaExecucaoMonitoramento: monitorLabel,
        errosConsecutivos: dbOk ? 0 : 1,
        entregasPendentes: 0,
        entregasFalhas: 0,
        entregasDesconhecidas: 0,
        ultimoErro: dbOk
          ? null
          : this.repo.isPostgres
            ? 'Falha ao consultar PostgreSQL.'
            : 'PostgreSQL não configurado (DATABASE_URL ausente).',
        configuracaoExternaNecessaria: ['DATABASE_URL'],
      },
      {
        id: 'jira',
        nome: 'Jira Service Management',
        estadoOperacional: jiraHealth.state,
        suporteEscritaReal: this.jira.isConfigured(),
        ultimaSincronizacaoOk: this.jira.isConfigured() ? syncLabel : null,
        atrasoDadosMinutos: this.jira.isConfigured() ? lag : null,
        ultimaExecucaoMonitoramento: monitorLabel,
        errosConsecutivos: jiraHealth.error && this.jira.isConfigured() ? 1 : 0,
        ...(() => {
          const c = countOutbox('jira');
          return {
            entregasPendentes: c.pendentes,
            entregasFalhas: c.falhas,
            entregasDesconhecidas: c.desconhecidas,
          };
        })(),
        ultimoErro: jiraHealth.error,
        configuracaoExternaNecessaria: ['JIRA_BASE_URL', 'JIRA_API_EMAIL', 'JIRA_API_TOKEN'],
      },
      {
        id: 'chatwoot',
        nome: 'Chatwoot (Operadoras)',
        estadoOperacional: cwHealth.state,
        suporteEscritaReal: false,
        ultimaSincronizacaoOk: this.chatwoot.isConfigured() ? syncLabel : null,
        atrasoDadosMinutos: this.chatwoot.isConfigured() ? lag : null,
        ultimaExecucaoMonitoramento: monitorLabel,
        errosConsecutivos: cwHealth.error && this.chatwoot.isConfigured() ? 1 : 0,
        ...(() => {
          const c = countOutbox('chatwoot');
          return {
            entregasPendentes: c.pendentes,
            entregasFalhas: c.falhas,
            entregasDesconhecidas: c.desconhecidas,
          };
        })(),
        ultimoErro: cwHealth.error,
        configuracaoExternaNecessaria: ['CHATWOOT_BASE_URL', 'CHATWOOT_ACCOUNT_ID', 'CHATWOOT_API_TOKEN'],
      },
      {
        id: 'teams',
        nome: 'Microsoft Teams (Bidirecional)',
        estadoOperacional: teamsReady.state,
        suporteEscritaReal: this.teams.isConfigured(),
        ultimaSincronizacaoOk: this.teams.isConfigured() ? syncLabel : null,
        atrasoDadosMinutos: 0,
        ultimaExecucaoMonitoramento: monitorLabel,
        errosConsecutivos: 0,
        ...(() => {
          const c = countOutbox('teams');
          return {
            entregasPendentes: c.pendentes,
            entregasFalhas: c.falhas,
            entregasDesconhecidas: c.desconhecidas,
          };
        })(),
        ultimoErro: teamsReady.error,
        configuracaoExternaNecessaria: [
          'TEAMS_APP_ID',
          'TEAMS_APP_PASSWORD',
          'TEAMS_TENANT_ID',
          'TEAMS_CHANNEL_ID',
          'TEAMS_WEBHOOK_SECRET',
        ],
      },
      {
        id: 'n8n',
        nome: 'n8n Local (Orquestração)',
        estadoOperacional: this.cfg.n8nWebhookSecret ? 'pronto_para_operar' : 'nao_configurado',
        suporteEscritaReal: true,
        ultimaSincronizacaoOk: this.cfg.n8nWebhookSecret ? syncLabel : null,
        atrasoDadosMinutos: this.cfg.n8nWebhookSecret ? lag : null,
        ultimaExecucaoMonitoramento: monitorLabel,
        errosConsecutivos: 0,
        entregasPendentes: 0,
        entregasFalhas: 0,
        entregasDesconhecidas: 0,
        ultimoErro: this.cfg.n8nWebhookSecret
          ? null
          : 'N8N_WEBHOOK_SECRET não configurado para autenticar chamadas.',
        configuracaoExternaNecessaria: ['N8N_WEBHOOK_SECRET'],
      },
      {
        id: 'ollama',
        nome: `Ollama LLM (${llmTele.modelo})`,
        estadoOperacional: llmTele.estadoOperacional,
        suporteEscritaReal: true,
        ultimaSincronizacaoOk: llmTele.ultimaExecucaoValida,
        atrasoDadosMinutos: null,
        ultimaExecucaoMonitoramento: monitorLabel,
        errosConsecutivos: llmTele.totalFalhasLlm,
        entregasPendentes: llmTele.filaPendentes,
        entregasFalhas: llmTele.totalFalhasLlm,
        entregasDesconhecidas: 0,
        ultimoErro: llmTele.ultimoErro,
        configuracaoExternaNecessaria: ['OLLAMA_BASE_URL', 'OLLAMA_MODEL', 'LLM_TIMEOUT_MS'],
      },
    ];
  }

  /** Executes an authenticated panel action atomically with RBAC, evidence distinction & outbox */
  async executeTicketAction(params: {
    key: string;
    action: TicketActionType;
    actor: string;
    role: UserRole;
    nota?: string;
    protocolo?: string;
    evidenciaOrigem?: 'jira' | 'chatwoot' | 'validacao_humana';
    evidenciaReferencia?: string;
    minutosAtualizacao?: number;
    expectedVersion?: number;
  }): Promise<{ ok: boolean; status: number; message: string; item?: QueueItemDTO }> {
    const nowUtc = this.clock.now();
    const nowIso = nowUtc.toISOString();
    const horaLabel = formatSaoPauloTime(nowUtc);
    const cleanNota = params.nota ? sanitizeForLog(params.nota, 200) : '';
    const cleanProto = params.protocolo ? sanitizeForLog(params.protocolo, 40) : '';
    const cleanRef = params.evidenciaReferencia ? sanitizeForLog(params.evidenciaReferencia, 120) : '';

    try {
      await this.repo.updateEntitiesTransaction((draft) => {
        const chamado = draft.chamados.find((c) => c.key === params.key);
        if (!chamado) {
          throw new ConflictError(`Chamado ${params.key} não encontrado.`);
        }
        const ac = draft.acionamentos.find((a) => a.chamadoId === chamado.id);
        const alerta = draft.alertas.find((al) => al.chamadoId === chamado.id);
        if (!ac || !alerta) {
          throw new ConflictError(`Acionamento para ${params.key} não localizado.`);
        }

        if (params.expectedVersion !== undefined && ac.version !== params.expectedVersion) {
          throw new ConflictError(
            `Conflito de concorrência: acionamento ${chamado.key} foi alterado por outro processo.`,
          );
        }

        // Resource-level authorization check
        const canAct =
          params.role === 'coordenador' ||
          chamado.analistaResponsavel === null ||
          chamado.analistaResponsavel === params.actor ||
          ac.analistaDestinatario === params.actor;

        if (!canAct) {
          throw Object.assign(
            new Error(
              `Acesso negado: ${params.actor} não é responsável nem destinatário de ${chamado.key}.`,
            ),
            { httpStatus: 403 },
          );
        }

        if (
          params.action === 'adiar' &&
          params.minutosAtualizacao &&
          params.minutosAtualizacao > 60 &&
          params.role !== 'coordenador'
        ) {
          throw Object.assign(
            new Error('Adiamentos acima de 60 minutos exigem perfil Coordenador.'),
            { httpStatus: 403 },
          );
        }

        const transition = validateStateTransition({
          currentState: ac.estado,
          action: params.action,
        });
        if (!transition.valid) {
          draft.auditoria.unshift({
            id: `aud-${Date.now()}`,
            horaIso: nowIso,
            horaLabel,
            ator: params.actor,
            perfil: params.role,
            entidade: chamado.key,
            acao: `Transição rejeitada (${params.action})`,
            detalhe: transition.reason || 'Transição inválida.',
            aceita: false,
          });
          throw Object.assign(new Error(transition.reason || 'Transição inválida.'), {
            httpStatus: 409,
          });
        }

        const rule = draft.regras.find((r) => r.id === alerta.regraId);

        switch (params.action) {
          case 'reconhecer': {
            ac.estado = 'Reconhecido';
            ac.ultimaRespostaTexto = `${horaLabel} — Reconhecido por ${params.actor} (sem providência informada).`;
            ac.ultimaRespostaAutor = params.actor;
            ac.ultimaRespostaEmIso = nowIso;
            alerta.status = 'reconhecido';
            ac.acaoSugerida = 'Registrar providência';
            ac.proximaExecucaoMonitorIso = ac.prazoTratamentoIso;
            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Painel NOC',
              autor: params.actor,
              texto: 'Reconhecido: cobrança de aceite interrompida; prazo de providência mantido.',
              tipo: 'ack',
            });
            break;
          }

          case 'assumir': {
            chamado.analistaResponsavel = params.actor;
            ac.analistaDestinatario = params.actor;
            ac.estado = 'Em tratamento';
            ac.providenciaRelatada = `Chamado assumido por ${params.actor}`;
            ac.ultimaRespostaTexto = `${horaLabel} — Assumido por ${params.actor}.`;
            ac.ultimaRespostaAutor = params.actor;
            ac.ultimaRespostaEmIso = nowIso;
            alerta.status = 'reconhecido';
            const tratMin = rule?.prazoTratamentoMin || 20;
            ac.prazoTratamentoIso = addMinutesUtc(nowIso, tratMin);
            ac.proximaAtualizacaoIso = ac.prazoTratamentoIso;
            ac.proximaAtualizacaoLabel = `${formatSaoPauloTime(ac.prazoTratamentoIso)} (tratamento)`;
            ac.proximaExecucaoMonitorIso = ac.prazoTratamentoIso;
            ac.acaoSugerida = 'Registrar providência';
            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Painel NOC',
              autor: params.actor,
              texto: `${params.actor} assumiu a responsabilidade do chamado.`,
              tipo: 'ack',
            });
            break;
          }

          case 'registrar_providencia': {
            if (!cleanNota && !cleanProto) {
              throw Object.assign(
                new Error('Informe a providência tomada ou protocolo.'),
                { httpStatus: 400 },
              );
            }
            if (cleanProto) {
              // Reported protocol != verified evidence unless explicitly validated with origin & ref!
              chamado.protocoloRelatado = cleanProto;
              if (params.evidenciaOrigem && cleanRef) {
                chamado.protocoloVerificado = cleanProto;
                chamado.evidenciaVerificada = true;
                chamado.evidenciaOrigem = params.evidenciaOrigem;
                chamado.evidenciaReferencia = cleanRef;
                chamado.evidenciaValidadaPor = params.actor;
                chamado.evidenciaValidadaEmUtc = nowIso;
              }
            }
            ac.providenciaRelatada = cleanNota || `Protocolo relatado: ${cleanProto}`;
            ac.estado = 'Em tratamento';
            alerta.status = 'reconhecido';
            ac.ultimaRespostaTexto = `${horaLabel} — "${ac.providenciaRelatada}"`;
            ac.ultimaRespostaAutor = params.actor;
            ac.ultimaRespostaEmIso = nowIso;
            ac.acaoSugerida = 'Resolver c/ evidência';
            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Painel NOC',
              autor: params.actor,
              texto: `Providência registrada: ${ac.providenciaRelatada}${
                chamado.evidenciaVerificada
                  ? ` · Evidência verificada (${chamado.evidenciaOrigem}: ${chamado.evidenciaReferencia})`
                  : cleanProto
                    ? ` · Protocolo relatado (pendente validação de origem): ${cleanProto}`
                    : ''
              }.`,
              tipo: 'commitment',
            });
            break;
          }

          case 'informar_atualizacao': {
            const mins = Math.min(120, Math.max(5, params.minutosAtualizacao || 15));
            const nextIso = addMinutesUtc(nowIso, mins);
            ac.estado = 'Aguardando atualização';
            ac.proximaAtualizacaoIso = nextIso;
            ac.proximaAtualizacaoLabel = `${formatSaoPauloTime(nextIso)} (+${mins}min)`;
            ac.proximaExecucaoMonitorIso = nextIso;
            alerta.status = 'reconhecido';
            if (cleanNota) ac.providenciaRelatada = cleanNota;
            ac.acaoSugerida = 'Ver compromisso';
            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Compromisso',
              autor: params.actor,
              texto: `Compromisso de atualização agendado para ${formatSaoPauloTime(nextIso)}.`,
              tipo: 'commitment',
            });
            break;
          }

          case 'adiar': {
            if (!cleanNota) {
              throw Object.assign(
                new Error('Justificativa obrigatória para adiar acompanhamento.'),
                { httpStatus: 400 },
              );
            }
            const mins = Math.min(120, Math.max(5, params.minutosAtualizacao || 15));
            const nextIso = addMinutesUtc(nowIso, mins);
            alerta.status = 'adiado';
            alerta.justificativaAdiamento = cleanNota;
            alerta.adiadoAteIso = nextIso;
            ac.estado = 'Aguardando atualização';
            ac.proximaAtualizacaoIso = nextIso;
            ac.proximaAtualizacaoLabel = `Adiado até ${formatSaoPauloTime(nextIso)}`;
            ac.proximaExecucaoMonitorIso = nextIso;
            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Painel NOC',
              autor: params.actor,
              texto: `Adiamento até ${formatSaoPauloTime(nextIso)}. Justificativa: ${cleanNota}`,
              tipo: 'commitment',
            });
            break;
          }

          case 'escalar': {
            const escalationTarget = resolveEscalationTarget(draft.escala, rule?.escalarParaPerfil);
            ac.estado = 'Escalado';
            ac.nivelEscalonamento = 2;
            ac.tentativasCobranca += 1;
            ac.deliveryState = 'solicitada';
            ac.ultimaCobrancaEmIso = nowIso;
            ac.ultimaCobrancaTexto = `${horaLabel} — Escalonamento Nível 2 solicitado para ${escalationTarget}.${cleanNota ? ` Motivo: ${cleanNota}` : ''}`;
            ac.proximaExecucaoMonitorIso = addMinutesUtc(nowIso, rule?.intervaloCobrancaMin || 10);
            ac.acaoSugerida = 'Registrar providência';

            // Transactional outbox record for external Teams dispatch
            draft.outbox.unshift({
              id: `ob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              destino: 'teams',
              operacao: 'escalonamento_nivel_2',
              chamadoId: chamado.id,
              chamadoKey: chamado.key,
              acionamentoId: ac.id,
              payload: {
                conversationId: ac.teamsConversationId,
                replyToId: ac.teamsMessageId,
                text: `[Escalonamento N2] ${chamado.key} (${chamado.cliente}) — ${ac.ultimaCobrancaTexto}`,
              },
              estado: 'solicitada',
              tentativas: 0,
              maxTentativas: 5,
              proximaTentativaIso: nowIso,
              erro: null,
              externalId: null,
              idempotencyKey: `esc:${chamado.key}:${ac.id}:${ac.tentativasCobranca}:${nowIso}`,
              criadoEmIso: nowIso,
              atualizadoEmIso: nowIso,
            });

            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Escalonamento',
              autor: params.actor,
              texto: `Escalonamento solicitado para ${escalationTarget} (aguardando confirmação Teams).`,
              tipo: 'escalation',
              deliveryState: 'solicitada',
            });
            break;
          }

          case 'resolver': {
            // Require verified evidence (either already verified or verified now with origin + reference!)
            const hasNewVerification = Boolean(cleanProto && params.evidenciaOrigem && cleanRef);
            if (hasNewVerification) {
              chamado.protocoloRelatado = cleanProto;
              chamado.protocoloVerificado = cleanProto;
              chamado.evidenciaVerificada = true;
              chamado.evidenciaOrigem = params.evidenciaOrigem!;
              chamado.evidenciaReferencia = cleanRef;
              chamado.evidenciaValidadaPor = params.actor;
              chamado.evidenciaValidadaEmUtc = nowIso;
            } else if (cleanNota && params.evidenciaOrigem && cleanRef) {
              chamado.evidenciaVerificada = true;
              chamado.evidenciaOrigem = params.evidenciaOrigem;
              chamado.evidenciaReferencia = cleanRef;
              chamado.evidenciaValidadaPor = params.actor;
              chamado.evidenciaValidadaEmUtc = nowIso;
            }

            if (!chamado.evidenciaVerificada) {
              throw Object.assign(
                new Error(
                  'Resolução bloqueada: texto livre ou protocolo apenas relatado não comprova evidência. Informe origem (Jira/Chatwoot/Validação humana) e referência verificável.',
                ),
                { httpStatus: 400 },
              );
            }

            // Separate QA alert & Teams outreach resolution from Jira incident closure!
            alerta.status = 'resolvido';
            alerta.resolvidoPor = params.actor;
            alerta.resolvidoEmIso = nowIso;
            ac.estado = 'Resolvido';
            chamado.emFilaUrgencia = false;
            // NOTE: chamado.incidenteJiraEncerrado remains FALSE! Resolving QA deviation does not close Jira incident.
            ac.proximaAtualizacaoLabel = 'Desvio QA resolvido (incidente Jira segue independente)';
            ac.acaoSugerida = 'Concluído';
            ac.eventos.push({
              id: `ev-${Date.now()}`,
              horaIso: nowIso,
              horaLabel,
              origem: 'Resolução QA',
              autor: params.actor,
              texto: `Desvio QA e acionamento concluídos com evidência verificada (${chamado.evidenciaOrigem}: ${chamado.evidenciaReferencia}). Chamado Jira permanece sob controle próprio.`,
              tipo: 'resolution',
            });
            break;
          }
        }

        draft.auditoria.unshift({
          id: `aud-${Date.now()}`,
          horaIso: nowIso,
          horaLabel,
          ator: params.actor,
          perfil: params.role,
          entidade: chamado.key,
          acao: `Ação: ${params.action}`,
          detalhe: cleanNota || cleanProto || `Estado atualizado para "${ac.estado}".`,
          aceita: true,
        });
      });

      // Trigger immediate outbox dispatch for any queued Teams/Jira action
      await this.outboxWorker.processPendingBatch(nowIso);

      const full = await this.getQueue({
        incluirNominais: true,
        pageSize: 50,
        role: params.role,
        actorName: params.actor,
      });
      const updatedItem = full.items.find((i) => i.chamado.key === params.key);

      return {
        ok: true,
        status: 200,
        message: `Ação "${params.action}" persistida para ${params.key}.`,
        item: updatedItem,
      };
    } catch (err) {
      if (err instanceof ConflictError) {
        return { ok: false, status: 409, message: err.message };
      }
      const status =
        typeof (err as { httpStatus?: number })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 500;
      return {
        ok: false,
        status,
        message: err instanceof Error ? err.message : 'Erro interno ao persistir ação.',
      };
    }
  }

  private buildBoundedTeamsContext(chamado: Chamado, ac: AcionamentoTeams): string {
    const recentEvents = ac.eventos
      .slice(-2)
      .map((ev) => `[${ev.horaLabel} ${ev.autor}] ${ev.texto.slice(0, 120)}`)
      .join(' | ');
    return [
      `Chamado: ${chamado.key} | Cliente: ${chamado.cliente} | Operadora: ${chamado.operadora} | Estado: ${ac.estado}`,
      `Última cobrança do bot: ${ac.ultimaCobrancaTexto.slice(0, 220)}`,
      recentEvents ? `Histórico recente: ${recentEvents}` : '',
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 800);
  }

  private buildTransactionMutationForInbox(params: {
    inbox: PersistentInboxEvent;
    llmJob: PersistentLlmJob | null;
    interpretation: LlmInterpretation;
    outcomeMeta: {
      resultadoLlm: LlmInterpretation | null;
      resultadoFallback: LlmInterpretation | null;
      erroInterpretacao: string | null;
      usedFallback: boolean;
      doneReason: string | null;
      evalCount: number | null;
      filaEsperaMs: number | null;
      latencyMs: number | null;
    };
    nowUtcIso: string;
  }) {
    const { inbox, interpretation: parsed, outcomeMeta, nowUtcIso } = params;
    const rawText = String(inbox.rawPayload.text || '').trim();
    const displaySnippet = sanitizeForLog(rawText, 240);
    const receivedAtUtc = inbox.recebidoEmIso;
    const receivedDate = new Date(receivedAtUtc);
    const horaLabel = formatSaoPauloTime(receivedDate);

    return (draft: NocDataSnapshot) => {
      const chDraft = draft.chamados.find((c) => c.id === inbox.chamadoId);
      const acDraft = draft.acionamentos.find((a) => a.id === inbox.acionamentoId);
      if (!chDraft || !acDraft) {
        throw Object.assign(new Error('Chamado ou acionamento associado não encontrado na aplicação.'), {
          rejectInbox: true,
        });
      }
      const alDraft = draft.alertas.find((al) => al.id === acDraft.alertaId);
      if (!alDraft) {
        throw Object.assign(new Error('Alerta associado não encontrado na aplicação.'), {
          rejectInbox: true,
        });
      }

      const check = validateStateTransition({
        currentState: acDraft.estado,
        action: 'registrar_providencia',
        incomingEventUtc: receivedAtUtc,
        lastReplyUtc: acDraft.ultimaRespostaEmIso,
      });

      if (!check.valid) {
        draft.auditoria.unshift({
          id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          horaIso: nowUtcIso,
          horaLabel: formatSaoPauloTime(nowUtcIso),
          ator: inbox.senderName,
          perfil: 'analista',
          entidade: chDraft.key,
          acao: 'Resposta Teams rejeitada',
          detalhe: check.reason || 'Mensagem atrasada ou acionamento resolvido.',
          aceita: false,
        });
        throw Object.assign(new Error(check.reason || 'Transição rejeitada.'), {
          httpStatus: 409,
          rejectInbox: true,
        });
      }

      acDraft.ultimaRespostaTexto = `${horaLabel} — "${displaySnippet}" (${inbox.senderName})`;
      acDraft.ultimaRespostaAutor = inbox.senderName;
      acDraft.ultimaRespostaEmIso = receivedAtUtc;

      // Protocol extracted from chat is REPORTED only, NEVER sets evidenciaVerificada=true!
      if (parsed.protocolo) {
        chDraft.protocoloRelatado = parsed.protocolo;
      }
      if (parsed.impedimento) {
        alDraft.informacaoAusente = `Impedimento relatado: ${parsed.impedimento}`;
      }

      // Resolve commitment deadline relative to receivedAtUtc
      let nextCommitmentUtc: string | null = null;
      if (parsed.proxima_atualizacao_em_minutos) {
        nextCommitmentUtc = addMinutesUtc(receivedAtUtc, parsed.proxima_atualizacao_em_minutos);
      } else if (parsed.horario_absoluto_combinado) {
        const [hhStr, mmStr] = parsed.horario_absoluto_combinado.split(':');
        const resolved = resolveAbsoluteSaoPauloTimeToUtc(
          receivedDate,
          Number.parseInt(hhStr, 10),
          Number.parseInt(mmStr, 10),
        );
        nextCommitmentUtc = resolved.toISOString();
      }

      if (!parsed.reconheceu) {
        acDraft.estado = 'Aguardando esclarecimento';
        acDraft.acaoSugerida = 'Confirmar responsável';
        acDraft.eventos.push({
          id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          horaIso: receivedAtUtc,
          horaLabel,
          origem: 'Teams (Bidirecional)',
          autor: inbox.senderName,
          texto: `Respondeu "${displaySnippet}" — não confirmou ciência/acionamento; esclarecimento solicitado.`,
          tipo: 'reply',
        });
      } else if (nextCommitmentUtc) {
        acDraft.estado = 'Aguardando atualização';
        alDraft.status = 'reconhecido';
        acDraft.providenciaRelatada =
          parsed.providencia_relatada || acDraft.providenciaRelatada || 'Compromisso informado via Teams';
        acDraft.proximaAtualizacaoIso = nextCommitmentUtc;
        acDraft.proximaAtualizacaoLabel = `${formatSaoPauloTime(nextCommitmentUtc)} (compromisso)`;
        acDraft.proximaExecucaoMonitorIso = nextCommitmentUtc;
        acDraft.acaoSugerida = 'Ver compromisso';
        acDraft.eventos.push({
          id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          horaIso: receivedAtUtc,
          horaLabel,
          origem: 'Teams (Bidirecional)',
          autor: inbox.senderName,
          texto: `Compromisso registrado para ${formatSaoPauloTime(nextCommitmentUtc)}${
            parsed.protocolo ? ` · Protocolo relatado: ${parsed.protocolo}` : ''
          }.`,
          tipo: 'commitment',
        });
      } else if (parsed.acao_tipo === 'passada' && parsed.providencia_relatada) {
        acDraft.providenciaRelatada = parsed.providencia_relatada;
        alDraft.status = 'reconhecido';
        if (parsed.precisa_esclarecimento) {
          acDraft.estado = 'Aguardando esclarecimento';
          acDraft.acaoSugerida = 'Solicitar protocolo';
        } else {
          acDraft.estado = 'Em tratamento';
          acDraft.acaoSugerida = 'Validar evidência';
        }
        acDraft.eventos.push({
          id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          horaIso: receivedAtUtc,
          horaLabel,
          origem: 'Teams (Bidirecional)',
          autor: inbox.senderName,
          texto: `Providência passada relatada: "${parsed.providencia_relatada}"${
            parsed.protocolo ? ` · Protocolo relatado (não verificado): ${parsed.protocolo}` : ' (sem protocolo)'
          }.`,
          tipo: 'reply',
        });
      } else if (parsed.precisa_esclarecimento) {
        acDraft.estado = parsed.providencia_relatada ? 'Aguardando esclarecimento' : 'Reconhecido';
        alDraft.status = 'reconhecido';
        if (parsed.providencia_relatada) {
          acDraft.providenciaRelatada = parsed.providencia_relatada;
        }
        acDraft.proximaExecucaoMonitorIso = acDraft.prazoTratamentoIso;
        acDraft.acaoSugerida = 'Registrar providência';
        acDraft.eventos.push({
          id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          horaIso: receivedAtUtc,
          horaLabel,
          origem: 'Teams (Bidirecional)',
          autor: inbox.senderName,
          texto: `Reconhecido ("${displaySnippet}") — cobrança de aceite interrompida; aguardando providência/protocolo.`,
          tipo: 'ack',
        });
      } else {
        acDraft.estado = 'Em tratamento';
        alDraft.status = 'reconhecido';
        if (parsed.providencia_relatada) {
          acDraft.providenciaRelatada = parsed.providencia_relatada;
        }
        acDraft.acaoSugerida = 'Resolver c/ evidência';
      }

      draft.agentLogs.unshift({
        id: `ag-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        hora: horaLabel,
        chamadoKey: chDraft.key,
        acao: 'Interpretação de resposta no Teams',
        modelo: this.cfg.ollamaModel,
        promptVersao: params.llmJob?.promptVersao || PROMPT_VERSION,
        schemaVersao: params.llmJob?.schemaVersao || SCHEMA_VERSION,
        doneReason: outcomeMeta.doneReason,
        filaEsperaMs: outcomeMeta.filaEsperaMs,
        evalCount: outcomeMeta.evalCount,
        resultadoLlm: outcomeMeta.resultadoLlm,
        resultadoFallback: outcomeMeta.resultadoFallback,
        erroInterpretacao: outcomeMeta.erroInterpretacao,
        latenciaMs: outcomeMeta.latencyMs,
        conclusao: `Estado atualizado para "${acDraft.estado}" pelo motor determinístico.`,
        status: outcomeMeta.erroInterpretacao
          ? outcomeMeta.resultadoFallback
            ? 'Fallback determinístico'
            : 'Falha de interpretação'
          : 'LLM validada',
      });

      draft.auditoria.unshift({
        id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        horaIso: nowUtcIso,
        horaLabel: formatSaoPauloTime(nowUtcIso),
        ator: inbox.senderName,
        perfil: 'analista',
        entidade: chDraft.key,
        acao: 'Resposta Teams processada',
        detalhe: `${
          outcomeMeta.usedFallback ? 'Fallback determinístico' : 'LLM local'
        } → estado "${acDraft.estado}".`,
        aceita: true,
      });
    };
  }

  /**
   * Idempotent applicator: drains inbox_eventos in state 'inferencia_concluida' and commits
   * domain entities + inbox_eventos='aplicado' + eventos_externos_dedup='completed' atomically.
   */
  async applyReadyInboxEvents(): Promise<{ applied: number; rejected: number }> {
    if (this.applyingInbox) return { applied: 0, rejected: 0 };
    this.applyingInbox = true;
    let applied = 0;
    let rejected = 0;

    try {
      while (true) {
        const claimed = await this.repo.claimReadyInboxEventForApplication(
          this.instanceOwnerId,
          this.cfg.inboxLeaseSeconds,
        );
        if (!claimed) break;

        const { inbox, llmJob } = claimed;
        const nowIso = this.clock.now().toISOString();
        const rawText = String(inbox.rawPayload.text || '');
        const parsed =
          llmJob?.resultadoLlm ||
          llmJob?.resultadoFallback ||
          parsePortugueseReplyDeterministically(rawText);

        try {
          await this.repo.updateEntitiesTransaction(
            this.buildTransactionMutationForInbox({
              inbox,
              llmJob,
              interpretation: parsed,
              outcomeMeta: {
                resultadoLlm: llmJob?.resultadoLlm || null,
                resultadoFallback: llmJob?.resultadoFallback || null,
                erroInterpretacao: llmJob?.erro || null,
                usedFallback: !llmJob?.resultadoLlm,
                doneReason: llmJob?.doneReason || null,
                evalCount: llmJob?.evalCount ?? null,
                filaEsperaMs: llmJob?.filaEsperaMs ?? null,
                latencyMs: llmJob?.latenciaMs ?? null,
              },
              nowUtcIso: nowIso,
            }),
            {
              inboxFinalize: {
                inboxEventId: inbox.id,
                dedupKey: inbox.dedupKey,
                estado: 'aplicado',
                dedupStatus: 'completed',
                nowUtcIso: nowIso,
              },
            },
          );
          applied += 1;
        } catch (err) {
          const rejectInbox = Boolean((err as { rejectInbox?: boolean })?.rejectInbox);
          const msg = err instanceof Error ? err.message : 'Erro ao aplicar evento da caixa de entrada.';
          if (rejectInbox) {
            await this.repo.updateEntitiesTransaction(() => {}, {
              inboxFinalize: {
                inboxEventId: inbox.id,
                dedupKey: inbox.dedupKey,
                estado: 'rejeitado',
                dedupStatus: 'completed',
                erro: msg,
                nowUtcIso: nowIso,
              },
            });
            rejected += 1;
          } else {
            await this.repo.releaseInboxLock(inbox.id, msg, inbox.tentativas >= 4);
            if (inbox.tentativas >= 4) {
              await this.repo.failDedupEvent(inbox.dedupKey, msg);
            }
          }
        }
      }
      return { applied, rejected };
    } finally {
      this.applyingInbox = false;
    }
  }

  /**
   * Bidirectional Teams reply handler (Durable Inbox + Async 202 or Sync waitForResult):
   * Persists raw message atomically before LLM inference and survives restarts/full queues.
   */
  async processTeamsReply(params: {
    conversationId?: string;
    replyToMessageId?: string;
    chamadoKeyHint?: string;
    messageId: string;
    verifiedSenderName: string;
    senderRole?: UserRole;
    senderExternalId?: string | null;
    text: string;
    receivedAtUtc?: string;
    waitForResult?: boolean;
  }): Promise<{
    ok: boolean;
    accepted?: boolean;
    status: number;
    deduplicated: boolean;
    inboxEventId?: string;
    statusUrl?: string;
    jobId?: string | null;
    deferred?: boolean;
    message: string;
    llmOutcome?: {
      resultadoLlm: unknown;
      resultadoFallback: unknown;
      erroInterpretacao: string | null;
      usedFallback: boolean;
    };
    item?: QueueItemDTO;
  }> {
    const receivedAtUtc = params.receivedAtUtc || this.clock.now().toISOString();
    const horaLabel = formatSaoPauloTime(receivedAtUtc);
    const dedupKey = `teams:${params.messageId}`;
    const rawText = redactSecretsPreserveText(params.text, 4000);

    const snap = await this.repo.getSnapshot();

    // Correlate message strictly to AcionamentoTeams
    let targetAc = params.replyToMessageId
      ? snap.acionamentos.find((a) => a.teamsMessageId === params.replyToMessageId)
      : undefined;

    if (!targetAc && params.chamadoKeyHint) {
      const ch = snap.chamados.find((c) => c.key === params.chamadoKeyHint);
      if (ch) {
        targetAc =
          snap.acionamentos.find((a) => a.chamadoId === ch.id && a.estado !== 'Resolvido') ||
          snap.acionamentos.find((a) => a.chamadoId === ch.id);
      }
    }
    if (!targetAc && params.conversationId) {
      const candidates = snap.acionamentos.filter(
        (a) => a.teamsConversationId === params.conversationId && a.estado !== 'Resolvido',
      );
      if (candidates.length === 1) {
        targetAc = candidates[0];
      }
    }

    if (!targetAc) {
      return {
        ok: false,
        status: 404,
        deduplicated: false,
        message:
          'Não foi possível correlacionar a resposta do Teams a um acionamento específico (replyToId/conversa ambígua).',
      };
    }

    const chamado = snap.chamados.find((c) => c.id === targetAc!.chamadoId);
    if (!chamado) {
      return { ok: false, status: 404, deduplicated: false, message: 'Chamado não encontrado.' };
    }

    // Verify sender authorization
    const isCoordinator =
      params.senderRole === 'coordenador' ||
      snap.escala.some(
        (m) => m.nome === params.verifiedSenderName && m.roleSistema === 'coordenador',
      );
    const isAuthorizedResponder =
      isCoordinator ||
      chamado.analistaResponsavel === null ||
      targetAc.analistaDestinatario === params.verifiedSenderName ||
      chamado.analistaResponsavel === params.verifiedSenderName;

    if (!isAuthorizedResponder) {
      await this.repo.addAudit({
        horaIso: receivedAtUtc,
        horaLabel,
        ator: params.verifiedSenderName,
        perfil: 'analista',
        entidade: chamado.key,
        acao: 'Resposta Teams rejeitada',
        detalhe: `${params.verifiedSenderName} não é destinatário nem coordenador para ${chamado.key}.`,
        aceita: false,
      });
      return {
        ok: false,
        status: 403,
        deduplicated: false,
        message: `Remetente "${params.verifiedSenderName}" não tem permissão para responder por este acionamento.`,
      };
    }

    // Immediate rejection check for resolved/stale events before queuing LLM inference
    const preCheck = validateStateTransition({
      currentState: targetAc.estado,
      action: 'registrar_providencia',
      incomingEventUtc: receivedAtUtc,
      lastReplyUtc: targetAc.ultimaRespostaEmIso,
    });
    if (!preCheck.valid) {
      await this.repo.addAudit({
        horaIso: receivedAtUtc,
        horaLabel,
        ator: params.verifiedSenderName,
        perfil: 'analista',
        entidade: chamado.key,
        acao: 'Resposta Teams rejeitada',
        detalhe: preCheck.reason || 'Mensagem atrasada ou acionamento resolvido.',
        aceita: false,
      });
      return {
        ok: false,
        status: 409,
        deduplicated: false,
        message: preCheck.reason || 'Transição rejeitada.',
      };
    }

    const stats = await this.repo.getLlmJobStats();
    const queueFull = stats.pending >= this.cfg.llmQueueMaxPending;
    const inboxId = `inb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const jobId = queueFull
      ? null
      : `llm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const contextText = this.buildBoundedTeamsContext(chamado, targetAc);

    const created = await this.repo.createInboxAndLlmJob({
      dedupKey,
      origem: 'teams',
      inbox: {
        id: inboxId,
        dedupKey,
        origem: 'teams',
        chamadoId: chamado.id,
        chamadoKey: chamado.key,
        acionamentoId: targetAc.id,
        teamsConversationId: params.conversationId || targetAc.teamsConversationId,
        teamsReplyToId: params.replyToMessageId || targetAc.teamsMessageId,
        externalMessageId: params.messageId,
        senderName: params.verifiedSenderName,
        senderExternalId: params.senderExternalId || null,
        rawPayload: {
          text: rawText,
          messageId: params.messageId,
          conversationId: params.conversationId || targetAc.teamsConversationId,
          replyToMessageId: params.replyToMessageId || targetAc.teamsMessageId,
        },
        contextSnapshot: {
          promptText: contextText,
          promptVersao: PROMPT_VERSION,
          schemaVersao: SCHEMA_VERSION,
        },
        llmJobId: jobId,
        estado: queueFull ? 'recebido' : 'aguardando_inferencia',
        recebidoEmIso: receivedAtUtc,
      },
      llmJob: jobId
        ? {
            id: jobId,
            inboxEventId: inboxId,
            taskType: 'teams_reply',
            chamadoKey: chamado.key,
            acionamentoId: targetAc.id,
            autor: params.verifiedSenderName,
            mensagem: rawText,
            contextoPrompt: contextText,
            promptVersao: PROMPT_VERSION,
            schemaVersao: SCHEMA_VERSION,
            modeloConfig: this.llmQueue.buildModelConfigSnapshot(),
            criadoEmIso: receivedAtUtc,
          }
        : null,
    });

    if (created.deduplicated) {
      return {
        ok: true,
        status: 200,
        deduplicated: true,
        message: `Mensagem ${params.messageId} já processada ou em andamento (${created.existingStatus}).`,
      };
    }

    this.llmQueue.nudge();

    if (!params.waitForResult || !jobId) {
      return {
        ok: true,
        accepted: true,
        status: 202,
        deduplicated: false,
        inboxEventId: inboxId,
        statusUrl: `/api/inbox/${inboxId}`,
        jobId,
        deferred: queueFull,
        message: queueFull
          ? `Evento persistido na caixa de entrada (${inboxId}) para promoção automática assim que a fila da LLM liberar capacidade.`
          : `Resposta aceita para processamento assíncrono (${inboxId}).`,
      };
    }

    const llmOutcome = await this.llmQueue.waitForJob(jobId);
    await this.applyReadyInboxEvents();

    const full = await this.getQueue({
      incluirNominais: true,
      pageSize: 50,
      role: 'coordenador',
      actorName: params.verifiedSenderName,
    });

    const inboxStatus = await this.repo.getInboxEventById(inboxId);
    if (inboxStatus?.estado === 'rejeitado') {
      return {
        ok: false,
        status: 409,
        deduplicated: false,
        inboxEventId: inboxId,
        jobId,
        message: inboxStatus.erro || 'Transição rejeitada na aplicação idempotente.',
      };
    }

    return {
      ok: true,
      accepted: true,
      status: 200,
      deduplicated: false,
      inboxEventId: inboxId,
      jobId,
      deferred: false,
      message: `Resposta de ${params.verifiedSenderName} processada para ${chamado.key}.`,
      llmOutcome: {
        resultadoLlm: llmOutcome.resultadoLlm,
        resultadoFallback: llmOutcome.resultadoFallback,
        erroInterpretacao: llmOutcome.erroInterpretacao,
        usedFallback: llmOutcome.usedFallback,
      },
      item: full.items.find((i) => i.chamado.key === chamado.key),
    };
  }

  /** Ingests Chatwoot message with 5-level evidence-prioritized correlation + focused QA extraction */
  async ingestChatwootMessage(msg: IncomingChatwootMessage): Promise<{
    ok: boolean;
    deduplicated: boolean;
    ambiguous: boolean;
    chamadoKey: string | null;
    protocoloExtraido: string | null;
    message: string;
  }> {
    const dedupKey = `chatwoot:${msg.conversationId}:${msg.messageId}`;
    const dedup = await this.repo.beginDedupEvent(dedupKey, 'chatwoot');
    if (!dedup.allowed) {
      return {
        ok: true,
        deduplicated: true,
        ambiguous: false,
        chamadoKey: null,
        protocoloExtraido: null,
        message: `Mensagem Chatwoot ${msg.messageId} já processada.`,
      };
    }

    try {
      const snap = await this.repo.getSnapshot();
      const previewEval = evaluateMessageCorrelation({
        msg,
        chamados: snap.chamados,
        existingCorrelations: snap.correlacoes,
      });

      // Run focused QA extraction ONLY when correlation is unambiguous (bounded single message)
      let qaResult: Awaited<ReturnType<PersistentSerializedLlmQueue['extractChatwootQa']>> | null = null;
      if (!previewEval.ambiguous && previewEval.correlation.chamadoId) {
        qaResult = await this.llmQueue.extractChatwootQa({ text: msg.text });
      }

      let evaluationResult: ReturnType<typeof evaluateMessageCorrelation> | null = null;
      await this.repo.updateEntitiesTransaction(
        (draft) => {
          evaluationResult = evaluateMessageCorrelation({
            msg,
            chamados: draft.chamados,
            existingCorrelations: draft.correlacoes,
          });
          draft.correlacoes.unshift(evaluationResult.correlation);

          if (!evaluationResult.ambiguous && evaluationResult.correlation.chamadoId) {
            const ch = draft.chamados.find((c) => c.id === evaluationResult!.correlation.chamadoId);
            if (ch) {
              ch.ultimaMsgChatwootIso = msg.createdAtUtc;
              if (qaResult?.extraction.protocolo && !ch.protocoloRelatado) {
                // Reported protocol extracted by QA helper (still NEVER auto-sets evidenciaVerificada=true without origin validation policy!)
                ch.protocoloRelatado = qaResult.extraction.protocolo;
              }
              if (qaResult) {
                const ac = draft.acionamentos.find((a) => a.chamadoId === ch.id);
                if (ac && qaResult.extraction.impedimento) {
                  const al = draft.alertas.find((a) => a.id === ac.alertaId);
                  if (al) al.informacaoAusente = `Operadora relatou: ${qaResult.extraction.impedimento}`;
                }
                draft.agentLogs.unshift({
                  id: `ag-cw-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                  hora: formatSaoPauloTime(msg.createdAtUtc),
                  chamadoKey: ch.key,
                  acao: 'Extração QA de mensagem Chatwoot',
                  modelo: this.cfg.ollamaModel,
                  promptVersao: CHATWOOT_PROMPT_VERSION,
                  schemaVersao: CHATWOOT_SCHEMA_VERSION,
                  resultadoLlm: null,
                  resultadoFallback: null,
                  erroInterpretacao: qaResult.error,
                  latenciaMs: null,
                  conclusao: qaResult.extraction.ultima_acao_operadora
                    ? `Operadora: ${qaResult.extraction.ultima_acao_operadora}${
                        qaResult.extraction.protocolo ? ` · Protocolo: ${qaResult.extraction.protocolo}` : ''
                      }`
                    : 'Mensagem Chatwoot processada.',
                  status: qaResult.usedFallback ? 'Fallback determinístico' : 'LLM validada',
                });
              }
            }
          } else {
            // Do NOT alter any ticket on ambiguous correlation — log pending confirmation!
            draft.auditoria.unshift({
              id: `aud-${Date.now()}`,
              horaIso: msg.createdAtUtc,
              horaLabel: formatSaoPauloTime(msg.createdAtUtc),
              ator: 'Correlator Chatwoot',
              perfil: 'sistema',
              entidade: `CW-${msg.conversationId}`,
              acao: 'Vínculo ambíguo pendente',
              detalhe: `Mensagem #${msg.messageId} aguardando confirmação humana (${evaluationResult.correlation.candidatos.join(', ') || 'sem candidatos'}).`,
              aceita: true,
            });
          }
        },
        { completeDedupKey: dedupKey },
      );

      const res = evaluationResult!;
      return {
        ok: true,
        deduplicated: false,
        ambiguous: res.ambiguous,
        chamadoKey: res.correlation.chamadoKey,
        protocoloExtraido: qaResult?.extraction.protocolo || null,
        message: res.ambiguous
          ? `Correlação ambígua registrada para validação humana (candidatos: ${res.correlation.candidatos.join(', ') || 'nenhum'}).`
          : `Mensagem correlacionada a ${res.correlation.chamadoKey} via ${res.correlation.metodoAssociacao}.`,
      };
    } catch (err) {
      await this.repo.failDedupEvent(
        dedupKey,
        err instanceof Error ? err.message : 'Erro na ingestão Chatwoot',
      );
      throw err;
    }
  }

  /**
   * Complete n8n ingest: validates payload contract, upserts (INSERT or UPDATE) Chamado,
   * evaluates active QaRules + maintenance suppression to create AlertaDesvio + AcionamentoTeams + Outbox,
   * and completes dedup atomically in a single transaction.
   */
  async ingestN8nEvent(body: Record<string, unknown>): Promise<{
    ok: boolean;
    status: number;
    deduplicated: boolean;
    createdTicket: boolean;
    createdAlert: boolean;
    chamadoKey: string | null;
    message: string;
    monitorRes?: Awaited<ReturnType<NocMonitorEngine['runMonitorCycle']>>;
  }> {
    const eventId = typeof body?.eventId === 'string' ? body.eventId.trim() : '';
    const chInput =
      body?.chamado && typeof body.chamado === 'object' && !Array.isArray(body.chamado)
        ? (body.chamado as Record<string, unknown>)
        : null;
    const jiraKey = chInput && typeof chInput.key === 'string' ? chInput.key.trim() : '';

    if (!eventId || !chInput || !jiraKey) {
      return {
        ok: false,
        status: 400,
        deduplicated: false,
        createdTicket: false,
        createdAlert: false,
        chamadoKey: jiraKey || null,
        message: 'Contrato n8n inválido: eventId e chamado.key são obrigatórios.',
      };
    }

    const validPriorities: TicketPriority[] = ['Crítico', 'Atenção', 'Normal'];
    if (
      chInput.prioridade !== undefined &&
      !validPriorities.includes(chInput.prioridade as TicketPriority)
    ) {
      return {
        ok: false,
        status: 400,
        deduplicated: false,
        createdTicket: false,
        createdAlert: false,
        chamadoKey: jiraKey,
        message: 'chamado.prioridade deve ser "Crítico", "Atenção" ou "Normal".',
      };
    }

    const dedupKey = `n8n:${eventId}`;
    const dedup = await this.repo.beginDedupEvent(dedupKey, 'n8n');
    if (!dedup.allowed) {
      return {
        ok: true,
        status: 200,
        deduplicated: true,
        createdTicket: false,
        createdAlert: false,
        chamadoKey: jiraKey,
        message: `Evento n8n ${eventId} já processado (${dedup.existingStatus}).`,
      };
    }

    const nowUtc = this.clock.now();
    const nowIso = nowUtc.toISOString();
    const horaLabel = formatSaoPauloTime(nowUtc);
    let createdTicket = false;
    let createdAlert = false;

    try {
      await this.repo.updateEntitiesTransaction(
        (draft) => {
          draft.ultimaSincronizacaoUtc = nowIso;
          draft.atrasoDadosMinutos = 0;

          let target = draft.chamados.find((item) => item.key === jiraKey);
          if (target) {
            if (typeof chInput.titulo === 'string') target.titulo = sanitizeForLog(chInput.titulo, 200);
            if (chInput.prioridade) target.prioridade = chInput.prioridade as TicketPriority;
            if (typeof chInput.cliente === 'string' && chInput.cliente.trim()) {
              target.cliente = sanitizeForLog(chInput.cliente, 100);
            }
            if (typeof chInput.circuito === 'string' && chInput.circuito.trim()) {
              target.circuito = sanitizeForLog(chInput.circuito, 80);
            }
            if (typeof chInput.operadora === 'string' && chInput.operadora.trim()) {
              target.operadora = sanitizeForLog(chInput.operadora, 80);
            }
            if (typeof chInput.chatwootConversationId === 'string') {
              target.chatwootConversationId = sanitizeForLog(chInput.chatwootConversationId, 80);
            }
            if (chInput.analistaResponsavel !== undefined) {
              target.analistaResponsavel = chInput.analistaResponsavel
                ? sanitizeForLog(String(chInput.analistaResponsavel), 120)
                : null;
            }
            if (typeof chInput.slaConsumidoPercent === 'number' && Number.isFinite(chInput.slaConsumidoPercent)) {
              target.slaConsumidoPercent = Math.min(100, Math.max(0, Math.round(chInput.slaConsumidoPercent)));
            }
            if (typeof chInput.incidenteJiraEncerrado === 'boolean') {
              target.incidenteJiraEncerrado = chInput.incidenteJiraEncerrado;
            }
            target.ultimaAtualizacaoJiraIso = nowIso;
          } else {
            if (typeof chInput.titulo !== 'string' || !chInput.titulo.trim()) {
              throw Object.assign(
                new Error(`Novo chamado ${jiraKey} exige chamado.titulo no ingest n8n.`),
                { httpStatus: 400 },
              );
            }
            createdTicket = true;
            const prioridade: TicketPriority =
              (chInput.prioridade as TicketPriority) || 'Atenção';
            const aberturaIso =
              typeof chInput.aberturaEmIso === 'string' && chInput.aberturaEmIso.trim()
                ? chInput.aberturaEmIso
                : nowIso;
            const slaVenceIso =
              typeof chInput.slaVenceEmIso === 'string' && chInput.slaVenceEmIso.trim()
                ? chInput.slaVenceEmIso
                : addMinutesUtc(nowIso, prioridade === 'Crítico' ? 60 : 240);
            const slaPct =
              typeof chInput.slaConsumidoPercent === 'number' && Number.isFinite(chInput.slaConsumidoPercent)
                ? Math.min(100, Math.max(0, Math.round(chInput.slaConsumidoPercent)))
                : 0;

            target = {
              id: `ch-${jiraKey.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${Date.now().toString(36)}`,
              key: jiraKey,
              chatwootConversationId:
                typeof chInput.chatwootConversationId === 'string'
                  ? sanitizeForLog(chInput.chatwootConversationId, 80)
                  : '',
              titulo: sanitizeForLog(chInput.titulo, 200),
              cliente: sanitizeForLog(String(chInput.cliente || 'Cliente NOC'), 100),
              circuito: sanitizeForLog(String(chInput.circuito || ''), 80),
              operadora: sanitizeForLog(String(chInput.operadora || 'Operadora'), 80),
              prioridade,
              analistaResponsavel: chInput.analistaResponsavel
                ? sanitizeForLog(String(chInput.analistaResponsavel), 120)
                : null,
              protocoloRelatado: null,
              protocoloVerificado: null,
              evidenciaVerificada: false,
              evidenciaOrigem: null,
              evidenciaReferencia: null,
              evidenciaValidadaPor: null,
              evidenciaValidadaEmUtc: null,
              vinculoAmbiguo: false,
              slaConsumidoPercent: slaPct,
              slaVenceEmIso: slaVenceIso,
              aberturaEmIso: aberturaIso,
              ultimaAtualizacaoJiraIso: nowIso,
              ultimaMsgChatwootIso: nowIso,
              jiraUrl: typeof chInput.jiraUrl === 'string' ? chInput.jiraUrl.slice(0, 300) : null,
              chatwootUrl: typeof chInput.chatwootUrl === 'string' ? chInput.chatwootUrl.slice(0, 300) : null,
              emFilaUrgencia: false,
              periodo: prioridade === 'Crítico' ? '2h' : 'turno',
              incidenteJiraEncerrado: Boolean(chInput.incidenteJiraEncerrado),
              version: 1,
            };
            draft.chamados.unshift(target);
          }

          // Evaluate active QA rules if ticket has no open alert yet and is not closed in Jira
          const hasActiveAlert = draft.alertas.some(
            (al) => al.chamadoId === target!.id && al.status !== 'resolvido',
          );
          const suppressedByMaint = isInsideSuppressedMaintenance({
            windows: draft.janelasManutencao,
            operadora: target.operadora,
            circuito: target.circuito,
            nowUtc,
          });

          if (!hasActiveAlert && !target.incidenteJiraEncerrado && !suppressedByMaint) {
            const matchingRule = draft.regras.find((r) => {
              if (
                !isRuleApplicable({
                  rule: r,
                  prioridade: target!.prioridade,
                  cliente: target!.cliente,
                  operadora: target!.operadora,
                  nowUtc,
                })
              ) {
                return false;
              }
              if (r.id === 'R-01') {
                return !target!.analistaResponsavel && target!.prioridade === 'Crítico';
              }
              if (r.id === 'R-05') {
                return target!.slaConsumidoPercent >= 75;
              }
              if (r.id === 'R-02') {
                return (
                  !target!.evidenciaVerificada &&
                  (target!.prioridade === 'Crítico' || target!.prioridade === 'Atenção')
                );
              }
              if (r.id === 'R-04' || r.id === 'R-07') return false;
              return true;
            });

            if (matchingRule) {
              createdAlert = true;
              target.emFilaUrgencia = true;
              matchingRule.disparosTurno += 1;

              const tipoDesvio: AlertaDesvio['tipoDesvio'] =
                matchingRule.id === 'R-01'
                  ? 'Sem responsável'
                  : matchingRule.id === 'R-05'
                    ? 'SLA em risco'
                    : 'Operadora sem retorno';
              const resumoCurto =
                matchingRule.id === 'R-01'
                  ? 'Crítico sem responsável'
                  : matchingRule.id === 'R-05'
                    ? 'SLA em risco'
                    : 'Operadora sem retorno';

              const alertaId = `al-${target.key.toLowerCase()}-${Date.now().toString(36)}`;
              const acId = `ac-${target.key.toLowerCase()}-${Date.now().toString(36)}`;
              const recipient =
                target.analistaResponsavel ||
                draft.escala.find((m) => m.status === 'Em plantão')?.nome ||
                draft.escala[0]?.nome ||
                'Plantonista NOC';
              const teamsConvId = this.cfg.teamsChannelId || '19:noc-plantao-noturno@thread.tacv2';
              const ackDeadline = addMinutesUtc(nowIso, matchingRule.prazoReconhecimentoMin);
              const tratDeadline = addMinutesUtc(nowIso, matchingRule.prazoTratamentoMin);
              const outreachText = `${horaLabel} — "${target.key} (${target.cliente}) [${resumoCurto}]. Confirme quem assume/atua até ${formatSaoPauloTime(ackDeadline)}."`;

              draft.alertas.unshift({
                id: alertaId,
                chamadoId: target.id,
                dedupKey: `${target.key}:${matchingRule.id}:${nowIso.slice(0, 10)}`,
                regraId: matchingRule.id,
                regraVersao: matchingRule.versao,
                tipoDesvio,
                resumoCurto,
                descricaoCompleta: `${target.titulo}. Regra ${matchingRule.id} (${matchingRule.nome}) disparada na ingestão n8n.`,
                criticidade: target.prioridade,
                fatosRegistrados: [
                  `Ingestão n8n (${eventId}) recebida às ${horaLabel}.`,
                  `Prioridade ${target.prioridade} · SLA ${target.slaConsumidoPercent}% · Operadora ${target.operadora}.`,
                ],
                inferenciaLlm: 'Aguardando retorno e triagem inicial do plantonista.',
                informacaoAusente: target.analistaResponsavel
                  ? 'Protocolo verificado e plano de ação ausentes.'
                  : 'Analista responsável e protocolo ausentes.',
                status: 'ativo',
                criadoEmIso: nowIso,
                adiadoAteIso: null,
                justificativaAdiamento: null,
                resolvidoPor: null,
                resolvidoEmIso: null,
                version: 1,
              });

              draft.acionamentos.unshift({
                id: acId,
                chamadoId: target.id,
                alertaId,
                analistaDestinatario: recipient,
                teamsConversationId: teamsConvId,
                teamsMessageId: null,
                estado: 'Aguardando resposta',
                deliveryState: 'solicitada',
                enviadoEmIso: nowIso,
                prazoReconhecimentoIso: ackDeadline,
                prazoTratamentoIso: tratDeadline,
                ultimaCobrancaTexto: outreachText,
                ultimaCobrancaEmIso: nowIso,
                ultimaRespostaTexto: null,
                ultimaRespostaAutor: null,
                ultimaRespostaEmIso: null,
                providenciaRelatada: null,
                proximaAtualizacaoIso: ackDeadline,
                proximaAtualizacaoLabel: formatSaoPauloTime(ackDeadline),
                proximaExecucaoMonitorIso: ackDeadline,
                nivelEscalonamento: 0,
                tentativasCobranca: 1,
                acaoSugerida: target.analistaResponsavel ? 'Reconhecer alerta' : 'Assumir chamado',
                eventos: [
                  {
                    id: `ev-n8n-${Date.now()}`,
                    horaIso: nowIso,
                    horaLabel,
                    origem: 'n8n / Jira',
                    autor: 'NOC Sentinel',
                    texto: `Alerta ${matchingRule.id} gerado e acionamento Teams enfileirado para ${recipient}.`,
                    tipo: 'outreach',
                    deliveryState: 'solicitada',
                  },
                ],
                version: 1,
              });

              draft.outbox.unshift({
                id: `ob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                destino: 'teams',
                operacao: 'cobranca_inicial',
                chamadoId: target.id,
                chamadoKey: target.key,
                acionamentoId: acId,
                payload: {
                  conversationId: teamsConvId,
                  text: outreachText,
                },
                estado: 'solicitada',
                tentativas: 0,
                maxTentativas: 5,
                proximaTentativaIso: nowIso,
                erro: null,
                externalId: null,
                idempotencyKey: `n8n-init:${target.key}:${matchingRule.id}:${nowIso}`,
                criadoEmIso: nowIso,
                atualizadoEmIso: nowIso,
              });
            }
          }

          draft.auditoria.unshift({
            id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            horaIso: nowIso,
            horaLabel,
            ator: 'n8n Ingest',
            perfil: 'sistema',
            entidade: jiraKey,
            acao: createdTicket ? 'Chamado inserido via n8n' : 'Chamado atualizado via n8n',
            detalhe: `Evento ${eventId}${createdAlert ? ' gerou alerta QA e acionamento Teams.' : '.'}`,
            aceita: true,
          });
        },
        { completeDedupKey: dedupKey },
      );

      const monitorRes = await this.runMonitorCycle('n8n-ingest');
      return {
        ok: true,
        status: createdTicket ? 201 : 200,
        deduplicated: false,
        createdTicket,
        createdAlert,
        chamadoKey: jiraKey,
        message: createdTicket
          ? `Chamado ${jiraKey} inserido${createdAlert ? ' com alerta QA e cobrança gerados' : ''}.`
          : `Chamado ${jiraKey} atualizado via n8n.`,
        monitorRes,
      };
    } catch (err) {
      await this.repo.failDedupEvent(
        dedupKey,
        err instanceof Error ? err.message : 'Erro n8n ingest',
      );
      const status =
        typeof (err as { httpStatus?: number })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 500;
      return {
        ok: false,
        status,
        deduplicated: false,
        createdTicket: false,
        createdAlert: false,
        chamadoKey: jiraKey,
        message: err instanceof Error ? err.message : 'Erro ao ingerir evento n8n.',
      };
    }
  }

  /**
   * Periodic background monitoring cycle executing full registered policy:
   * - Applies any completed LLM inbox events idempotently first
   * - Respects rule applicability, validity dates, and maintenance windows
   * - Checks Aguardando resposta, Reconhecido, Aguardando esclarecimento, Em tratamento, Aguardando atualização
   * - Uses non-concurrent lock + persists next scheduled execution + dispatches via Outbox
   */
  async runMonitorCycle(ownerId = 'worker-main'): Promise<{
    acquired: boolean;
    checkedCount: number;
    remindedKeys: string[];
    escalatedKeys: string[];
    overdueKeys: string[];
  }> {
    await this.applyReadyInboxEvents().catch(() => {});

    const acquired = await this.repo.acquireMonitorLock('noc-monitor-cycle', ownerId, 25);
    if (!acquired) {
      return {
        acquired: false,
        checkedCount: 0,
        remindedKeys: [],
        escalatedKeys: [],
        overdueKeys: [],
      };
    }

    const nowUtc = this.clock.now();
    const nowIso = nowUtc.toISOString();
    const horaLabel = formatSaoPauloTime(nowUtc);
    const remindedKeys: string[] = [];
    const escalatedKeys: string[] = [];
    const overdueKeys: string[] = [];
    let checkedCount = 0;

    try {
      await this.repo.updateEntitiesTransaction((draft) => {
        for (const ac of draft.acionamentos) {
          const chamado = draft.chamados.find((c) => c.id === ac.chamadoId);
          const alerta = draft.alertas.find((a) => a.id === ac.alertaId);
          if (!chamado || !alerta || alerta.status === 'resolvido' || ac.estado === 'Resolvido') {
            continue;
          }

          checkedCount += 1;

          const maint = isInsideSuppressedMaintenance({
            windows: draft.janelasManutencao,
            operadora: chamado.operadora,
            circuito: chamado.circuito,
            nowUtc,
          });
          if (maint) {
            ac.proximaExecucaoMonitorIso = maint.fimIso;
            continue;
          }

          if (alerta.status === 'adiado' && alerta.adiadoAteIso) {
            if (new Date(alerta.adiadoAteIso).getTime() > nowUtc.getTime()) {
              continue;
            }
            alerta.status = 'ativo';
          }

          const rule = draft.regras.find((r) => r.id === alerta.regraId);
          if (
            rule &&
            !isRuleApplicable({
              rule,
              prioridade: chamado.prioridade,
              cliente: chamado.cliente,
              operadora: chamado.operadora,
              nowUtc,
            })
          ) {
            continue;
          }

          const ackLimit = rule?.limiteCobrancas ?? 2;
          const intervalMin = rule?.intervaloCobrancaMin ?? 10;
          const escalationTarget = resolveEscalationTarget(draft.escala, rule?.escalarParaPerfil);

          const nowMs = nowUtc.getTime();
          const lastOutreachMs = new Date(ac.ultimaCobrancaEmIso).getTime();
          const minIntervalElapsed = nowMs - lastOutreachMs >= intervalMin * 60_000;

          if (ac.estado === 'Aguardando resposta') {
            if (nowMs >= new Date(ac.prazoReconhecimentoIso).getTime()) {
              if (ac.tentativasCobranca < ackLimit && minIntervalElapsed) {
                ac.tentativasCobranca += 1;
                ac.ultimaCobrancaEmIso = nowIso;
                ac.ultimaCobrancaTexto = `${horaLabel} — Reiteração #${ac.tentativasCobranca} para ${ac.analistaDestinatario} (${chamado.key}).`;
                ac.proximaExecucaoMonitorIso = addMinutesUtc(nowIso, intervalMin);
                ac.deliveryState = 'solicitada';
                remindedKeys.push(chamado.key);

                draft.outbox.unshift({
                  id: `ob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  destino: 'teams',
                  operacao: 'reiteracao_reconhecimento',
                  chamadoId: chamado.id,
                  chamadoKey: chamado.key,
                  acionamentoId: ac.id,
                  payload: {
                    conversationId: ac.teamsConversationId,
                    replyToId: ac.teamsMessageId,
                    text: ac.ultimaCobrancaTexto,
                  },
                  estado: 'solicitada',
                  tentativas: 0,
                  maxTentativas: 5,
                  proximaTentativaIso: nowIso,
                  erro: null,
                  externalId: null,
                  idempotencyKey: `rem:${chamado.key}:${ac.id}:${ac.tentativasCobranca}`,
                  criadoEmIso: nowIso,
                  atualizadoEmIso: nowIso,
                });
              } else if (ac.tentativasCobranca >= ackLimit && ac.nivelEscalonamento < 2) {
                ac.estado = 'Escalado';
                ac.nivelEscalonamento = 2;
                ac.ultimaCobrancaEmIso = nowIso;
                ac.ultimaCobrancaTexto = `${horaLabel} — Escalonado para ${escalationTarget} após ${ac.tentativasCobranca} cobranças sem aceite.`;
                ac.proximaExecucaoMonitorIso = addMinutesUtc(nowIso, intervalMin);
                ac.deliveryState = 'solicitada';
                escalatedKeys.push(chamado.key);

                draft.outbox.unshift({
                  id: `ob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  destino: 'teams',
                  operacao: 'escalonamento_automatico',
                  chamadoId: chamado.id,
                  chamadoKey: chamado.key,
                  acionamentoId: ac.id,
                  payload: {
                    conversationId: ac.teamsConversationId,
                    replyToId: ac.teamsMessageId,
                    text: `[Escalonamento ${rule?.id || 'QA'}] ${chamado.key} escalado para ${escalationTarget}.`,
                  },
                  estado: 'solicitada',
                  tentativas: 0,
                  maxTentativas: 5,
                  proximaTentativaIso: nowIso,
                  erro: null,
                  externalId: null,
                  idempotencyKey: `auto-esc:${chamado.key}:${ac.id}:lvl2`,
                  criadoEmIso: nowIso,
                  atualizadoEmIso: nowIso,
                });

                ac.eventos.push({
                  id: `ev-${Date.now()}`,
                  horaIso: nowIso,
                  horaLabel,
                  origem: 'Motor QA',
                  autor: 'NOC Sentinel',
                  texto: `Escalonado automaticamente para ${escalationTarget} (${rule?.id || 'política'}).`,
                  tipo: 'escalation',
                  deliveryState: 'solicitada',
                });
              }
            }
          }

          if (
            (ac.estado === 'Reconhecido' ||
              ac.estado === 'Aguardando esclarecimento' ||
              ac.estado === 'Em tratamento') &&
            nowMs >= new Date(ac.prazoTratamentoIso).getTime()
          ) {
            overdueKeys.push(chamado.key);
            if (alerta.tipoDesvio !== 'Tratamento vencido' && ac.estado === 'Em tratamento') {
              alerta.tipoDesvio = 'Tratamento vencido';
              alerta.resumoCurto = 'Prazo de tratamento vencido';
            }
            if (minIntervalElapsed && ac.nivelEscalonamento < 2) {
              if (ac.tentativasCobranca < ackLimit) {
                ac.tentativasCobranca += 1;
                ac.ultimaCobrancaEmIso = nowIso;
                ac.ultimaCobrancaTexto = `${horaLabel} — Prazo de providência/tratamento vencido em ${chamado.key}. Informe protocolo ou ETR.`;
                ac.proximaExecucaoMonitorIso = addMinutesUtc(nowIso, intervalMin);
                remindedKeys.push(chamado.key);
              } else {
                ac.estado = 'Escalado';
                ac.nivelEscalonamento = 2;
                ac.ultimaCobrancaEmIso = nowIso;
                ac.ultimaCobrancaTexto = `${horaLabel} — Escalonado para ${escalationTarget} por prazo de tratamento vencido.`;
                escalatedKeys.push(chamado.key);
              }
            }
          }

          if (
            ac.estado === 'Aguardando atualização' &&
            ac.proximaAtualizacaoIso &&
            nowMs >= new Date(ac.proximaAtualizacaoIso).getTime()
          ) {
            overdueKeys.push(chamado.key);
            alerta.tipoDesvio = 'Compromisso vencido';
            alerta.resumoCurto = 'Compromisso de atualização vencido';
            if (minIntervalElapsed) {
              ac.tentativasCobranca += 1;
              ac.ultimaCobrancaEmIso = nowIso;
              ac.ultimaCobrancaTexto = `${horaLabel} — Compromisso de atualização para ${chamado.key} venceu. Envie nova posição.`;
              ac.proximaExecucaoMonitorIso = addMinutesUtc(nowIso, intervalMin);
              remindedKeys.push(chamado.key);
            }
          }
        }
      });

      await this.outboxWorker.processPendingBatch(nowIso);
      this.lastMonitorRunUtc = nowIso;

      return { acquired: true, checkedCount, remindedKeys, escalatedKeys, overdueKeys };
    } finally {
      await this.repo.releaseMonitorLock('noc-monitor-cycle', ownerId);
    }
  }

  /** Honest sync: executes real Jira query if configured + monitor cycle, NEVER clears errors artificially */
  async syncNow(actor: string, role: UserRole): Promise<{
    ok: boolean;
    message: string;
    jiraSynced: boolean;
    queue: QueueResponseDTO;
  }> {
    const nowUtc = this.clock.now();
    const nowIso = nowUtc.toISOString();
    let jiraSynced = false;
    let syncMessage = '';

    if (this.jira.isConfigured()) {
      const res = await this.jira.fetchIssuesPaginated(2);
      if (res.ok) {
        jiraSynced = true;
        await this.repo.updateEntitiesTransaction((draft) => {
          draft.ultimaSincronizacaoUtc = nowIso;
          draft.atrasoDadosMinutos = 0;
          for (const issue of res.issues) {
            const existing = draft.chamados.find((c) => c.key === issue.key);
            if (existing) {
              existing.ultimaAtualizacaoJiraIso = issue.ultimaAtualizacaoIso;
              existing.analistaResponsavel = issue.analistaResponsavel;
              existing.incidenteJiraEncerrado = issue.incidenteEncerrado;
            }
          }
        });
        syncMessage = `Jira sincronizado (${res.issues.length} chamados consultados).`;
      } else {
        syncMessage = `Falha ao sincronizar Jira: ${res.error}`;
      }
    } else {
      syncMessage =
        'Jira não configurado (JIRA_BASE_URL / JIRA_API_TOKEN ausentes). Executado apenas monitoramento local.';
    }

    await this.runMonitorCycle('manual-sync');
    await this.repo.addAudit({
      horaIso: nowIso,
      horaLabel: formatSaoPauloTime(nowUtc),
      ator: actor,
      perfil: role,
      entidade: 'Sincronização',
      acao: 'Reconciliação solicitada',
      detalhe: syncMessage,
      aceita: true,
    });

    const queue = await this.getQueue({ role, actorName: actor });
    return {
      ok: jiraSynced,
      message: syncMessage,
      jiraSynced,
      queue,
    };
  }
}

function resolveEscalationTarget(
  escala: NocDataSnapshot['escala'],
  perfil?: 'Coordenador' | 'Substituto',
): string {
  const isAvailable = (status: NocDataSnapshot['escala'][number]['status']) =>
    status === 'Em plantão' || status === 'Sobreaviso';
  if (perfil === 'Substituto') {
    const sub = escala.find(
      (m) => isAvailable(m.status) && m.perfil.toLowerCase().includes('substit'),
    );
    if (sub) return sub.nome;
  }
  const coord = escala.find(
    (m) =>
      isAvailable(m.status) &&
      (m.roleSistema === 'coordenador' || m.perfil.toLowerCase().includes('coorden')),
  );
  if (coord) return coord.nome;
  return perfil === 'Substituto' ? 'Substituto de Plantão' : 'Coordenador de Plantão';
}
