import type {
  AcionamentoTeams,
  AgentExecutionLog,
  AlertaDesvio,
  AuditLogEntry,
  Chamado,
  HandoffReportDTO,
  MaintenanceWindow,
  MessageCorrelation,
  OutboxActionItem,
  QaRule,
  ShiftMember,
} from '../shared/contracts.ts';

export interface NocDataSnapshot {
  ultimaSincronizacaoUtc: string | null;
  atrasoDadosMinutos: number;
  chamados: Chamado[];
  alertas: AlertaDesvio[];
  acionamentos: AcionamentoTeams[];
  regras: QaRule[];
  escala: ShiftMember[];
  janelasManutencao: MaintenanceWindow[];
  correlacoes: MessageCorrelation[];
  outbox: OutboxActionItem[];
  auditoria: AuditLogEntry[];
  agentLogs: AgentExecutionLog[];
  handoff: HandoffReportDTO;
}

export function buildDefaultRules(): QaRule[] {
  return [
    {
      id: 'R-01',
      versao: 'v2.4',
      vigenciaInicio: '2026-01-01',
      vigenciaFim: null,
      nome: 'Chamado crítico sem responsável',
      condicaoDeteccao: 'Prioridade = Crítico E analistaResponsavel = vazio (> 5 min)',
      prioridadesAplicaveis: ['Crítico'],
      clientesAplicaveis: ['Todos'],
      operadorasAplicaveis: ['Todas'],
      prazoReconhecimentoMin: 4,
      prazoTratamentoMin: 15,
      intervaloCobrancaMin: 4,
      limiteCobrancas: 2,
      matrizEscalonamento: 'N1 Plantonista → N2 Coordenador após 2 cobranças sem aceite',
      escalarParaPerfil: 'Coordenador',
      criterioResolucao: 'Analista atribuído no Jira e protocolo/ação inicial confirmados',
      ativa: true,
      disparosTurno: 0,
    },
    {
      id: 'R-02',
      versao: 'v1.8',
      vigenciaInicio: '2026-01-01',
      vigenciaFim: null,
      nome: 'Operadora sem retorno ou protocolo ausente',
      condicaoDeteccao: 'Última msg no Chatwoot > 30 min sem retorno OU protocolo verificado ausente',
      prioridadesAplicaveis: ['Crítico', 'Atenção'],
      clientesAplicaveis: ['Todos'],
      operadorasAplicaveis: ['Todas'],
      prazoReconhecimentoMin: 10,
      prazoTratamentoMin: 25,
      intervaloCobrancaMin: 15,
      limiteCobrancas: 3,
      matrizEscalonamento: 'Plantonista → Substituto → Coordenador',
      escalarParaPerfil: 'Substituto',
      criterioResolucao: 'Protocolo válido confirmado no Jira/Chatwoot',
      ativa: true,
      disparosTurno: 0,
    },
    {
      id: 'R-04',
      versao: 'v3.1',
      vigenciaInicio: '2026-01-01',
      vigenciaFim: null,
      nome: 'Escalonamento automático Nível 2 ao Coordenador',
      condicaoDeteccao: 'Acionamento sem resposta >= limite de cobranças em incidente Crítico',
      prioridadesAplicaveis: ['Crítico'],
      clientesAplicaveis: ['Todos'],
      operadorasAplicaveis: ['Todas'],
      prazoReconhecimentoMin: 5,
      prazoTratamentoMin: 10,
      intervaloCobrancaMin: 10,
      limiteCobrancas: 2,
      matrizEscalonamento: 'Escalonamento imediato ao Coordenador de Plantão',
      escalarParaPerfil: 'Coordenador',
      criterioResolucao: 'Providência objetiva registrada e ETR atualizado',
      ativa: true,
      disparosTurno: 0,
    },
    {
      id: 'R-05',
      versao: 'v2.0',
      vigenciaInicio: '2026-01-01',
      vigenciaFim: null,
      nome: 'SLA contratual em risco (>= 75%)',
      condicaoDeteccao: 'SLA consumido >= 75% e desvio ainda não resolvido',
      prioridadesAplicaveis: ['Crítico', 'Atenção'],
      clientesAplicaveis: ['Todos'],
      operadorasAplicaveis: ['Todas'],
      prazoReconhecimentoMin: 8,
      prazoTratamentoMin: 20,
      intervaloCobrancaMin: 15,
      limiteCobrancas: 3,
      matrizEscalonamento: 'Plantonista → Coordenador se SLA >= 90%',
      escalarParaPerfil: 'Coordenador',
      criterioResolucao: 'Compromisso de atualização com horário ou encerramento com evidência',
      ativa: true,
      disparosTurno: 0,
    },
    {
      id: 'R-07',
      versao: 'v1.2',
      vigenciaInicio: '2026-01-01',
      vigenciaFim: null,
      nome: 'Vínculo Jira–Chatwoot ambíguo',
      condicaoDeteccao: 'Mensagem cita circuito sem chave Jira explícita ou múltiplos candidatos',
      prioridadesAplicaveis: ['Crítico', 'Atenção', 'Normal'],
      clientesAplicaveis: ['Todos'],
      operadorasAplicaveis: ['Todas'],
      prazoReconhecimentoMin: 15,
      prazoTratamentoMin: 35,
      intervaloCobrancaMin: 20,
      limiteCobrancas: 2,
      matrizEscalonamento: 'Validação humana pelo analista responsável',
      escalarParaPerfil: 'Substituto',
      criterioResolucao: 'Associação confirmada entre chave Jira e mensagem Chatwoot',
      ativa: true,
      disparosTurno: 0,
    },
  ];
}

export function createEmptySnapshot(): NocDataSnapshot {
  return {
    ultimaSincronizacaoUtc: null,
    atrasoDadosMinutos: 0,
    chamados: [],
    alertas: [],
    acionamentos: [],
    regras: buildDefaultRules(),
    escala: [],
    janelasManutencao: [],
    correlacoes: [],
    outbox: [],
    auditoria: [],
    agentLogs: [],
    handoff: {
      turnoOrigem: 'Noturno (22:00–06:00 BRT)',
      turnoDestino: 'Diurno (06:00–14:00 BRT)',
      responsavelAtual: '—',
      proximoPlantonista: '—',
      coordenador: '—',
      observacoes: '',
      atualizadoEmLabel: '—',
      resumoCriticos: 0,
      resumoEscalonados: 0,
      resumoCompromissos: 0,
    },
  };
}
