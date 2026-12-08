export type AppMode = 'real';
export type UserRole = 'analista' | 'coordenador';

export type NavSectionId =
  | 'visao-do-plantao'
  | 'chamados-monitorados'
  | 'alertas-e-desvios'
  | 'operadoras'
  | 'escalonamentos'
  | 'regras'
  | 'escala'
  | 'passagem-de-turno'
  | 'integracoes'
  | 'agente-do-plantao';

export type TicketPriority = 'Crítico' | 'Atenção' | 'Normal';

export type OutreachState =
  | 'Aguardando resposta'
  | 'Reconhecido'
  | 'Aguardando esclarecimento'
  | 'Em tratamento'
  | 'Aguardando atualização'
  | 'Escalado'
  | 'Resolvido';

export type DeviationType =
  | 'Sem responsável'
  | 'Escalonamento'
  | 'Operadora sem retorno'
  | 'SLA em risco'
  | 'Vínculo ambíguo'
  | 'Compromisso vencido'
  | 'Tratamento vencido';


export type TicketActionType =
  | 'reconhecer'
  | 'assumir'
  | 'registrar_providencia'
  | 'informar_atualizacao'
  | 'adiar'
  | 'escalar'
  | 'resolver';

export type ExternalDeliveryState =
  | 'solicitada'
  | 'em_processamento'
  | 'confirmada_externamente'
  | 'falha'
  | 'resultado_desconhecido';

export type EvidenceOrigin = 'jira' | 'chatwoot' | 'validacao_humana';

/** Entity 1: Chamado (Jira + Chatwoot core operational record) */
export interface Chamado {
  id: string;
  key: string;
  chatwootConversationId: string;
  titulo: string;
  cliente: string;
  circuito: string;
  operadora: string;
  prioridade: TicketPriority;
  analistaResponsavel: string | null;
  protocoloRelatado: string | null;
  protocoloVerificado: string | null;
  evidenciaVerificada: boolean;
  evidenciaOrigem: EvidenceOrigin | null;
  evidenciaReferencia: string | null;
  evidenciaValidadaPor: string | null;
  evidenciaValidadaEmUtc: string | null;
  vinculoAmbiguo: boolean;
  slaConsumidoPercent: number;
  slaVenceEmIso: string;
  aberturaEmIso: string;
  ultimaAtualizacaoJiraIso: string;
  ultimaMsgChatwootIso: string;
  jiraUrl: string | null;
  chatwootUrl: string | null;
  emFilaUrgencia: boolean;
  periodo: 'turno' | '2h' | '24h';
  incidenteJiraEncerrado: boolean;
  version: number;
}

/** Entity 2: Alerta de desvio */
export interface AlertaDesvio {
  id: string;
  chamadoId: string;
  dedupKey: string;
  regraId: string;
  regraVersao: string;
  tipoDesvio: DeviationType;
  resumoCurto: string;
  descricaoCompleta: string;
  criticidade: TicketPriority;
  fatosRegistrados: string[];
  inferenciaLlm: string;
  informacaoAusente: string;
  status: 'ativo' | 'reconhecido' | 'adiado' | 'resolvido';
  criadoEmIso: string;
  adiadoAteIso: string | null;
  justificativaAdiamento: string | null;
  resolvidoPor: string | null;
  resolvidoEmIso: string | null;
  version: number;
}

export interface TeamsEventEntry {
  id: string;
  horaIso: string;
  horaLabel: string;
  origem: string;
  autor: string;
  texto: string;
  tipo: 'outreach' | 'reply' | 'ack' | 'commitment' | 'escalation' | 'resolution' | 'system';
  deliveryState?: ExternalDeliveryState;
  externalId?: string | null;
}

/** Entity 3: Acionamento e acompanhamento no Microsoft Teams */
export interface AcionamentoTeams {
  id: string;
  chamadoId: string;
  alertaId: string;
  analistaDestinatario: string;
  teamsConversationId: string;
  teamsMessageId: string | null;
  estado: OutreachState;
  deliveryState: ExternalDeliveryState;
  enviadoEmIso: string;
  prazoReconhecimentoIso: string;
  prazoTratamentoIso: string;
  ultimaCobrancaTexto: string;
  ultimaCobrancaEmIso: string;
  ultimaRespostaTexto: string | null;
  ultimaRespostaAutor: string | null;
  ultimaRespostaEmIso: string | null;
  providenciaRelatada: string | null;
  proximaAtualizacaoIso: string | null;
  proximaAtualizacaoLabel: string;
  proximaExecucaoMonitorIso: string;
  nivelEscalonamento: 0 | 1 | 2;
  tentativasCobranca: number;
  acaoSugerida: string;
  eventos: TeamsEventEntry[];
  version: number;
}

/** Correlation between Chatwoot conversation message and Jira ticket */
export type CorrelationMethod =
  | 'vinculo_estruturado'
  | 'chave_jira_explicita'
  | 'protocolo_ou_circuito'
  | 'referencia_mensagem_anterior'
  | 'hipotese_contexto_recente';

export interface MessageCorrelation {
  id: string;
  chatwootAccountId: string;
  chatwootConversationId: string;
  chatwootMessageId: string;
  mensagemTextoResumo: string;
  chamadoId: string | null;
  chamadoKey: string | null;
  metodoAssociacao: CorrelationMethod;
  evidencias: string[];
  estadoConfirmacao: 'confirmada' | 'pendente_confirmacao' | 'rejeitada';
  candidatos: string[];
  criadoEmIso: string;
  confirmadoPor: string | null;
  confirmadoEmIso: string | null;
}

/** Transactional Outbox item for reliable external delivery */
export interface OutboxActionItem {
  id: string;
  destino: 'teams' | 'jira' | 'chatwoot';
  operacao: string;
  chamadoId: string;
  chamadoKey: string;
  acionamentoId: string | null;
  payload: Record<string, unknown>;
  estado: ExternalDeliveryState;
  tentativas: number;
  maxTentativas: number;
  proximaTentativaIso: string;
  erro: string | null;
  externalId: string | null;
  idempotencyKey: string;
  criadoEmIso: string;
  atualizadoEmIso: string;
}

/** Joined operational queue item sent to UI */
export interface QueueItemDTO {
  chamado: Chamado;
  alerta: AlertaDesvio;
  acionamento: AcionamentoTeams;
  prazoRestanteMinutos: number;
  prazoTexto: string;
  prazoVencido: boolean;
  acoesPermitidas: TicketActionType[];
  correlacoesPendentes: MessageCorrelation[];
  entregasPendentes: OutboxActionItem[];
}

/** Structured LLM Output Schema (validated strictly on backend) */
export interface LlmInterpretation {
  reconheceu: boolean;
  acao_tipo: 'nenhuma' | 'passada' | 'planejada' | 'impedimento';
  providencia_relatada: string | null;
  protocolo: string | null;
  proxima_atualizacao_em_minutos: number | null;
  horario_absoluto_combinado: string | null; // "HH:MM" in America/Sao_Paulo
  impedimento: string | null;
  precisa_esclarecimento: boolean;
}

export interface QaRule {
  id: string;
  versao: string;
  vigenciaInicio: string;
  vigenciaFim: string | null;
  nome: string;
  condicaoDeteccao: string;
  prioridadesAplicaveis: TicketPriority[];
  clientesAplicaveis: string[];
  operadorasAplicaveis: string[];
  prazoReconhecimentoMin: number;
  prazoTratamentoMin: number;
  intervaloCobrancaMin: number;
  limiteCobrancas: number;
  matrizEscalonamento: string;
  escalarParaPerfil: 'Substituto' | 'Coordenador';
  criterioResolucao: string;
  ativa: boolean;
  disparosTurno: number;
}

export interface ShiftMember {
  id: string;
  nome: string;
  email: string;
  perfil: 'Plantonista' | 'Substituto' | 'Coordenador' | 'Próximo turno';
  roleSistema: UserRole;
  turno: string;
  status: 'Em plantão' | 'Sobreaviso' | 'Próximo turno';
  canalTeams: string;
  teamsUserId?: string | null;
  chamadosAtribuidos: number;
  taxaResposta: string;
}

export interface MaintenanceWindow {
  id: string;
  operadora: string;
  circuito: string;
  inicioIso: string;
  fimIso: string;
  inicioLabel: string;
  fimLabel: string;
  descricao: string;
  suprimirAlertas: boolean;
}

export type ServiceReadinessState =
  | 'ativo'
  | 'pronto_para_operar'
  | 'degradado'
  | 'indisponivel'
  | 'nao_configurado'
  | 'nao_implementado';

export interface IntegrationSystemStatus {
  id: 'postgres' | 'jira' | 'chatwoot' | 'teams' | 'n8n' | 'ollama';
  nome: string;
  estadoOperacional: ServiceReadinessState;
  suporteEscritaReal: boolean;
  ultimaSincronizacaoOk: string | null;
  atrasoDadosMinutos: number | null;
  ultimaExecucaoMonitoramento: string | null;
  errosConsecutivos: number;
  entregasPendentes: number;
  entregasFalhas: number;
  entregasDesconhecidas: number;
  ultimoErro: string | null;
  configuracaoExternaNecessaria: string[];
}

export interface LlmQueueTelemetry {
  modelo: string;
  ollamaUrlHint: string;
  contextoTokens: number;
  maxOutputTokens: number;
  timeoutMs: number;
  thinkDesabilitado: boolean;
  promptVersao: string;
  schemaVersao: string;
  estadoOperacional: ServiceReadinessState;
  modeloPresenteNoOllama: boolean | null;
  filaPendentes: number;
  inboxPendentes: number;
  filaMaxPendentes: number;
  processandoAtual: string | null;
  totalProcessados: number;
  totalFalhasLlm: number;
  totalFallbacks: number;
  esperaMediaMs: number | null;
  latenciaMediaMs: number | null;
  p50LatenciaMs: number | null;
  p95LatenciaMs: number | null;
  taxaValidacaoSchema: string;
  ultimaExecucaoValida: string | null;
  ultimoDoneReason: string | null;
  ultimoErro: string | null;
}

export interface ChatwootQaExtraction {
  protocolo: string | null;
  previsao_retorno_min: number | null;
  horario_absoluto: string | null;
  impedimento: string | null;
  ultima_acao_operadora: string | null;
}

export type InboxEventState =
  | 'recebido'
  | 'aguardando_inferencia'
  | 'inferencia_concluida'
  | 'aplicado'
  | 'rejeitado'
  | 'falha';

export interface InboxEventDTO {
  id: string;
  dedupKey: string;
  origem: 'teams' | 'chatwoot' | 'n8n';
  chamadoKey: string | null;
  acionamentoId: string | null;
  senderName: string;
  senderExternalId: string | null;
  estado: InboxEventState;
  llmJobId: string | null;
  erro: string | null;
  recebidoEmIso: string;
  aplicadoEmIso: string | null;
}

export interface AgentExecutionLog {
  id: string;
  hora: string;
  chamadoKey: string;
  acao: string;
  modelo: string;
  promptVersao?: string | null;
  schemaVersao?: string | null;
  doneReason?: string | null;
  filaEsperaMs?: number | null;
  evalCount?: number | null;
  resultadoLlm: LlmInterpretation | null;
  resultadoFallback: LlmInterpretation | null;
  erroInterpretacao: string | null;
  latenciaMs: number | null;
  conclusao: string;
  status: 'LLM validada' | 'Fallback determinístico' | 'Falha de interpretação' | 'Escalado';
}

export interface AuditLogEntry {
  id: string;
  horaIso: string;
  horaLabel: string;
  ator: string;
  perfil: UserRole | 'sistema';
  entidade: string;
  acao: string;
  detalhe: string;
  aceita: boolean;
}

export interface QueueKpis {
  criticosAbertos: number;
  criticosSemResponsavel: number;
  slasEmRisco: number;
  menorPrazoLabel: string;
  operadorasSemRetorno: number;
  maiorEsperaLabel: string;
  aguardandoTeams: number;
  semProvidencia: number;
  escalonamentosAtivos: number;
  conexoesAtivas: number;
  conexoesTotal: number;
  dadosAtualizadosEmDia: boolean;
  atrasoMaximoMinutos: number | null;
}

export interface QueueResponseDTO {
  mode: AppMode;
  horaAtualUtc: string;
  horaAtualLabel: string;
  ultimaSincronizacaoLabel: string | null;
  dadosDesatualizados: boolean;
  atrasoDadosMinutos: number | null;
  llmDegradada: boolean;
  integracaoIndisponivel: boolean;
  kpis: QueueKpis;
  items: QueueItemDTO[];
  totalFiltrado: number;
  totalGeralUrgencia: number;
  totalMonitorados: number;
  alertasAtivosCount: number;
  escalonamentosCount: number;
  page: number;
  pageSize: number;
}

export interface SessionDTO {
  token: string;
  nome: string;
  email: string;
  role: UserRole;
  canalTeams: string;
  mode: AppMode;
}

export interface ModeConfigDTO {
  mode: AppMode;
  databaseConfigured: boolean;
  databaseConnected: boolean;
  needsBootstrapAdmin: boolean;
}

export interface HandoffReportDTO {
  turnoOrigem: string;
  turnoDestino: string;
  responsavelAtual: string;
  proximoPlantonista: string;
  coordenador: string;
  observacoes: string;
  atualizadoEmLabel: string;
  resumoCriticos: number;
  resumoEscalonados: number;
  resumoCompromissos: number;
}
