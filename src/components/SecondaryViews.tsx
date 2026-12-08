import React, { useEffect, useState } from 'react';
import type {
  AgentExecutionLog,
  AuditLogEntry,
  HandoffReportDTO,
  InboxEventDTO,
  IntegrationSystemStatus,
  LlmQueueTelemetry,
  MaintenanceWindow,
  MessageCorrelation,
  NavSectionId,
  OutboxActionItem,
  QaRule,
  QueueItemDTO,
  ShiftMember,
  UserRole,
} from '../shared/contracts';
import { nocApi } from '../services/nocApi';
import {
  StatusBadge,
  TeamsStateCell,
  getDeliveryVisual,
  getReadinessVisual,
} from './StatusBadge';

interface SecondaryViewsProps {
  section: Exclude<NavSectionId, 'visao-do-plantao'>;
  userRole: UserRole;
  onSelectTicket: (item: QueueItemDTO) => void;
  onNotify: (msg: string) => void;
}

export const SecondaryViews: React.FC<SecondaryViewsProps> = ({
  section,
  userRole,
  onSelectTicket,
  onNotify,
}) => {
  const [allItems, setAllItems] = useState<QueueItemDTO[]>([]);
  const [searchText, setSearchText] = useState('');
  const [rules, setRules] = useState<QaRule[]>([]);
  const [shiftMembers, setShiftMembers] = useState<ShiftMember[]>([]);
  const [maintenanceWindows, setMaintenanceWindows] = useState<MaintenanceWindow[]>([]);
  const [integrations, setIntegrations] = useState<IntegrationSystemStatus[]>([]);
  const [llmTelemetry, setLlmTelemetry] = useState<LlmQueueTelemetry | null>(null);
  const [retryQueue, setRetryQueue] = useState<OutboxActionItem[]>([]);
  const [correlacoes, setCorrelacoes] = useState<MessageCorrelation[]>([]);
  const [inboxEventos, setInboxEventos] = useState<InboxEventDTO[]>([]);
  const [agentLogs, setAgentLogs] = useState<AgentExecutionLog[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [handoff, setHandoff] = useState<HandoffReportDTO | null>(null);
  const [handoffNotes, setHandoffNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [probingOllama, setProbingOllama] = useState(false);
  const [probeSummary, setProbeSummary] = useState<string | null>(null);

  // New rule form state (Coordenador)
  const [newRuleOpen, setNewRuleOpen] = useState(false);
  const [ruleNome, setRuleNome] = useState('');
  const [ruleCondicao, setRuleCondicao] = useState('');
  const [ruleAckMin, setRuleAckMin] = useState(5);
  const [ruleTratMin, setRuleTratMin] = useState(20);
  const [ruleIntervaloMin, setRuleIntervaloMin] = useState(10);
  const [ruleLimite, setRuleLimite] = useState(2);
  const [ruleClientes, setRuleClientes] = useState('Todos');
  const [ruleOperadoras, setRuleOperadoras] = useState('Todas');
  const [ruleMatriz, setRuleMatriz] = useState('Plantonista → Substituto → Coordenador');

  // New maintenance window state (Coordenador)
  const [mwOperadora, setMwOperadora] = useState('');
  const [mwCircuito, setMwCircuito] = useState('');
  const [mwInicio, setMwInicio] = useState('02:00 BRT');
  const [mwFim, setMwFim] = useState('06:00 BRT');
  const [mwDesc, setMwDesc] = useState('');

  // New user form state (Coordenador)
  const [usrNome, setUsrNome] = useState('');
  const [usrEmail, setUsrEmail] = useState('');
  const [usrPass, setUsrPass] = useState('');
  const [usrRole, setUsrRole] = useState<UserRole>('analista');
  const [usrTeams, setUsrTeams] = useState('');
  const [usrTeamsId, setUsrTeamsId] = useState('');

  useEffect(() => {
    let active = true;
    const loadSection = async () => {
      setLoading(true);
      try {
        if (
          section === 'chamados-monitorados' ||
          section === 'alertas-e-desvios' ||
          section === 'operadoras' ||
          section === 'escalonamentos'
        ) {
          const res = await nocApi.getQueue({ incluirNominais: true, pageSize: 50 });
          if (active) setAllItems(res.items);
        } else if (section === 'regras') {
          const res = await nocApi.getRules();
          if (active) setRules(res.regras);
        } else if (section === 'escala') {
          const res = await nocApi.getShift();
          if (active) {
            setShiftMembers(res.escala);
            setMaintenanceWindows(res.janelasManutencao);
          }
        } else if (section === 'integracoes' || section === 'agente-do-plantao') {
          const [intRes, audRes] = await Promise.all([
            nocApi.getIntegrations(),
            nocApi.getAuditLog(1),
          ]);
          if (active) {
            setIntegrations(intRes.integracoes);
            setLlmTelemetry(intRes.llm);
            setRetryQueue(intRes.retryQueue);
            setCorrelacoes(intRes.correlacoes || []);
            setInboxEventos(intRes.inboxEventos || []);
            setAgentLogs(intRes.agentLogs);
            setAuditLogs(audRes.items);
          }
        } else if (section === 'passagem-de-turno') {
          const res = await nocApi.getHandoff();
          if (active) {
            setHandoff(res);
            setHandoffNotes(res.observacoes);
          }
        }
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao carregar seção.');
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadSection();
    return () => {
      active = false;
    };
  }, [section, onNotify]);

  if (loading) {
    return (
      <div className="bg-surface-container border border-outline-variant rounded p-10 flex flex-col items-center justify-center gap-3">
        <span className="material-symbols-outlined text-[32px] text-primary" aria-hidden="true">
          hourglass_top
        </span>
        <p className="font-body text-body-md text-on-surface-variant">
          Carregando dados do backend...
        </p>
      </div>
    );
  }

  // === 1. CHAMADOS MONITORADOS ===
  if (section === 'chamados-monitorados') {
    const filtered = allItems.filter((it) => {
      if (!searchText.trim()) return true;
      const q = searchText.toLowerCase();
      return (
        it.chamado.key.toLowerCase().includes(q) ||
        it.chamado.cliente.toLowerCase().includes(q) ||
        it.chamado.circuito.toLowerCase().includes(q) ||
        it.chamado.operadora.toLowerCase().includes(q)
      );
    });

    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="font-headline text-headline-lg text-on-surface">
              Chamados monitorados
            </h1>
            <p className="font-body text-body-md text-on-surface-variant">
              Catálogo completo ({allItems.length} ocorrência(s) no turno) com controle independente do incidente Jira e dos desvios QA.
            </p>
          </div>
          <input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Filtrar por chave, cliente ou circuito..."
            aria-label="Filtrar chamados monitorados"
            className="min-h-[40px] w-full sm:w-72 bg-surface-container text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
          />
        </div>

        {filtered.length === 0 ? (
          <div className="bg-surface-container border border-outline-variant rounded p-8 text-center text-on-surface-variant">
            Nenhum chamado monitorado encontrado.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {filtered.map((item) => (
              <article
                key={item.chamado.key}
                className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col justify-between gap-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="font-mono text-mono-md text-primary tabular-nums">
                        {item.chamado.key}
                      </span>
                      <StatusBadge nivel={item.chamado.prioridade} label={item.chamado.prioridade} />
                      <StatusBadge
                        nivel={item.chamado.evidenciaVerificada ? 'normal' : 'warning'}
                        label={item.chamado.evidenciaVerificada ? 'Evidência OK' : 'Sem evidência'}
                      />
                    </div>
                    <h2 className="font-title text-title-md text-on-surface">
                      {item.chamado.titulo}
                    </h2>
                    <p className="font-body text-body-sm text-on-surface-variant mt-0.5">
                      {item.chamado.cliente} · {item.chamado.circuito} · {item.chamado.operadora}
                    </p>
                  </div>
                  <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums shrink-0">
                    SLA {item.chamado.slaConsumidoPercent}%
                  </span>
                </div>

                <div className="w-full h-1.5 rounded bg-surface-container-highest overflow-hidden">
                  <div
                    className={`h-full ${
                      item.chamado.slaConsumidoPercent >= 80
                        ? 'bg-critical'
                        : item.chamado.slaConsumidoPercent >= 60
                          ? 'bg-warning'
                          : 'bg-normal'
                    }`}
                    style={{ width: `${Math.min(100, item.chamado.slaConsumidoPercent)}%` }}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <TeamsStateCell estado={item.acionamento.estado} />
                  <button
                    type="button"
                    onClick={() => onSelectTicket(item)}
                    className="min-h-[38px] px-3.5 py-1.5 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest border border-outline-variant font-label text-label-sm"
                  >
                    Inspecionar ocorrência
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    );
  }

  // === 2. ALERTAS E DESVIOS ===
  if (section === 'alertas-e-desvios') {
    const activeAlerts = allItems.filter(
      (it) => it.chamado.emFilaUrgencia && it.alerta.status !== 'resolvido',
    );
    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div>
          <h1 className="font-headline text-headline-lg text-on-surface">
            Alertas e desvios
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Entidade separada de desvios detectados por regras versionadas e deduplicados no banco.
          </p>
        </div>

        {activeAlerts.length === 0 ? (
          <div className="bg-surface-container border border-outline-variant rounded p-8 text-center text-on-surface-variant">
            Nenhum alerta de desvio ativo no momento.
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {activeAlerts.map((item) => (
              <article
                key={item.alerta.id}
                className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="flex flex-col gap-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-mono-md text-primary tabular-nums">
                      {item.chamado.key}
                    </span>
                    <StatusBadge nivel={item.alerta.criticidade} label={item.alerta.tipoDesvio} />
                    <span className="font-mono text-mono-sm text-on-surface-variant">
                      {item.alerta.regraId} ({item.alerta.regraVersao})
                    </span>
                  </div>
                  <p className="font-body text-body-md text-on-surface">
                    {item.alerta.descricaoCompleta}
                  </p>
                  <span className="font-mono text-mono-sm text-on-surface-variant">
                    Dedup key: {item.alerta.dedupKey}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectTicket(item)}
                  className="min-h-[42px] shrink-0 px-4 py-2 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md whitespace-nowrap"
                >
                  Tratar desvio
                </button>
              </article>
            ))}
          </div>
        )}
      </div>
    );
  }

  // === 3. OPERADORAS E ACIONAMENTOS ===
  if (section === 'operadoras') {
    const carrierGroups = Array.from(
      allItems.reduce((map, it) => {
        const list = map.get(it.chamado.operadora) || [];
        list.push(it);
        map.set(it.chamado.operadora, list);
        return map;
      }, new Map<string, QueueItemDTO[]>()),
    );

    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div>
          <h1 className="font-headline text-headline-lg text-on-surface">
            Operadoras e acionamentos (Chatwoot)
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Distinção entre protocolo apenas relatado no chat e protocolo com evidência verificada.
          </p>
        </div>

        {carrierGroups.length === 0 ? (
          <div className="bg-surface-container border border-outline-variant rounded p-8 text-center text-on-surface-variant">
            Nenhum atendimento de operadora registrado neste ciclo.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {carrierGroups.map(([carrier, list]) => {
              const semRetorno = list.filter(
                (i) => i.alerta.tipoDesvio === 'Operadora sem retorno',
              ).length;
              return (
                <article
                  key={carrier}
                  className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-title text-title-md text-on-surface">{carrier}</h2>
                    <StatusBadge
                      nivel={semRetorno > 0 ? 'warning' : 'normal'}
                      label={semRetorno > 0 ? `${semRetorno} sem retorno` : 'Em dia'}
                    />
                  </div>
                  <div className="divide-y divide-outline-variant">
                    {list.map((it) => (
                      <div
                        key={it.chamado.key}
                        className="py-2.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span className="font-mono text-mono-sm text-primary">
                            {it.chamado.key}
                          </span>{' '}
                          <span className="font-body text-body-sm text-on-surface-variant">
                            ({it.chamado.chatwootConversationId || '—'})
                          </span>
                          <p className="font-body text-body-sm text-on-surface truncate">
                            {it.chamado.protocoloVerificado
                              ? `Verificado: ${it.chamado.protocoloVerificado}`
                              : it.chamado.protocoloRelatado
                                ? `Relatado (não verificado): ${it.chamado.protocoloRelatado}`
                                : 'Protocolo pendente'}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => onSelectTicket(it)}
                          className="min-h-[36px] px-3 py-1 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-sm shrink-0"
                        >
                          Ver
                        </button>
                      </div>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // === 4. ESCALONAMENTOS ===
  if (section === 'escalonamentos') {
    const escalados = allItems.filter(
      (i) => i.acionamento.estado === 'Escalado' || i.acionamento.nivelEscalonamento > 0,
    );
    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div>
          <h1 className="font-headline text-headline-lg text-on-surface">
            Escalonamentos
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Ocorrências escaladas conforme política ativa e estado de entrega no Outbox.
          </p>
        </div>

        {escalados.length === 0 ? (
          <div className="bg-surface-container border border-outline-variant rounded p-8 text-center">
            <p className="font-body text-body-md text-on-surface-variant">
              Nenhum escalonamento ativo no momento.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {escalados.map((item) => {
              const delVis = getDeliveryVisual(item.acionamento.deliveryState);
              return (
                <article
                  key={item.chamado.key}
                  className="bg-surface-container border border-critical/50 rounded p-4 flex flex-col gap-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-mono-md text-primary">
                        {item.chamado.key}
                      </span>
                      <StatusBadge
                        nivel="critical"
                        label={`Nível ${item.acionamento.nivelEscalonamento} · Coordenador`}
                      />
                      <StatusBadge nivel={delVis.nivel} label={delVis.label} />
                    </div>
                    <span className="font-mono text-mono-sm text-critical tabular-nums">
                      {item.prazoTexto}
                    </span>
                  </div>
                  <p className="font-title text-title-md text-on-surface">{item.chamado.titulo}</p>
                  <p className="font-body text-body-sm text-on-surface-variant">
                    {item.acionamento.ultimaCobrancaTexto}
                  </p>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => onSelectTicket(item)}
                      className="min-h-[40px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
                    >
                      Abrir linha do tempo e agir
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // === 5. REGRAS E PROCEDIMENTOS ===
  if (section === 'regras') {
    const canEdit = userRole === 'coordenador';

    const handleToggleRule = async (rule: QaRule) => {
      try {
        const res = await nocApi.updateRule(rule.id, { ativa: !rule.ativa });
        setRules(res.regras);
        onNotify(`Regra ${res.rule.id} (${res.rule.versao}) ${res.rule.ativa ? 'ativada' : 'desativada'}.`);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Sem permissão.');
      }
    };

    const handleCreateRule = async (e: React.FormEvent) => {
      e.preventDefault();
      try {
        const res = await nocApi.createRule({
          nome: ruleNome,
          condicaoDeteccao: ruleCondicao,
          prazoReconhecimentoMin: ruleAckMin,
          prazoTratamentoMin: ruleTratMin,
          intervaloCobrancaMin: ruleIntervaloMin,
          limiteCobrancas: ruleLimite,
          clientesAplicaveis: ruleClientes.split(',').map((s) => s.trim()).filter(Boolean),
          operadorasAplicaveis: ruleOperadoras.split(',').map((s) => s.trim()).filter(Boolean),
          matrizEscalonamento: ruleMatriz,
        });
        setRules(res.regras);
        setNewRuleOpen(false);
        setRuleNome('');
        setRuleCondicao('');
        onNotify(`Regra ${res.rule.id} criada e registrada em auditoria.`);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao criar regra.');
      }
    };

    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-headline text-headline-lg text-on-surface">
              Regras e procedimentos (QA Noturno)
            </h1>
            <p className="font-body text-body-md text-on-surface-variant">
              Política determinística aplicada pelo motor em segundo plano (prazos, clientes, operadoras e vigência).
            </p>
          </div>
          {canEdit ? (
            <button
              type="button"
              onClick={() => setNewRuleOpen((v) => !v)}
              className="min-h-[42px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
            >
              {newRuleOpen ? 'Fechar formulário' : 'Nova regra QA'}
            </button>
          ) : (
            <span className="px-3 py-2 rounded bg-surface-container border border-outline-variant font-body text-body-sm text-on-surface-variant">
              Alteração restrita ao perfil Coordenador
            </span>
          )}
        </div>

        {newRuleOpen && canEdit && (
          <form
            onSubmit={handleCreateRule}
            className="bg-surface-container border border-primary/50 rounded p-4 grid grid-cols-1 md:grid-cols-2 gap-3"
          >
            <div className="flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Nome da regra
              </label>
              <input
                required
                value={ruleNome}
                onChange={(e) => setRuleNome(e.target.value)}
                placeholder="Ex: Link crítico sem atualização por 20 min"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Condição de detecção
              </label>
              <input
                required
                value={ruleCondicao}
                onChange={(e) => setRuleCondicao(e.target.value)}
                placeholder="Ex: Prioridade = Crítico E sem update > 20m"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Prazo reconhecimento (min)
              </label>
              <input
                type="number"
                min={1}
                value={ruleAckMin}
                onChange={(e) => setRuleAckMin(Number(e.target.value))}
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Prazo tratamento (min)
              </label>
              <input
                type="number"
                min={5}
                value={ruleTratMin}
                onChange={(e) => setRuleTratMin(Number(e.target.value))}
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Intervalo de cobrança (min) / Limite
              </label>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  min={2}
                  value={ruleIntervaloMin}
                  onChange={(e) => setRuleIntervaloMin(Number(e.target.value))}
                  aria-label="Intervalo de cobrança em minutos"
                  className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
                />
                <input
                  type="number"
                  min={1}
                  value={ruleLimite}
                  onChange={(e) => setRuleLimite(Number(e.target.value))}
                  aria-label="Limite de cobranças"
                  className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
                />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Clientes / Operadoras aplicáveis
              </label>
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={ruleClientes}
                  onChange={(e) => setRuleClientes(e.target.value)}
                  placeholder="Todos ou vírgula"
                  className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
                />
                <input
                  value={ruleOperadoras}
                  onChange={(e) => setRuleOperadoras(e.target.value)}
                  placeholder="Todas ou vírgula"
                  className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
                />
              </div>
            </div>
            <div className="md:col-span-2 flex flex-col gap-1">
              <label className="font-label text-label-sm text-on-surface-variant">
                Matriz de escalonamento
              </label>
              <input
                value={ruleMatriz}
                onChange={(e) => setRuleMatriz(e.target.value)}
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
              />
            </div>
            <div className="md:col-span-2 flex justify-end">
              <button
                type="submit"
                className="min-h-[42px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
              >
                Salvar nova regra
              </button>
            </div>
          </form>
        )}

        <div className="flex flex-col gap-3">
          {rules.map((rule) => (
            <article
              key={rule.id}
              className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-mono-md text-primary">
                    {rule.id} ({rule.versao})
                  </span>
                  <h2 className="font-title text-title-md text-on-surface">{rule.nome}</h2>
                  <StatusBadge
                    nivel={rule.ativa ? 'normal' : 'unavailable'}
                    label={rule.ativa ? 'Ativa' : 'Pausada'}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-mono-sm text-on-surface-variant">
                    Vigência: {rule.vigenciaInicio}
                    {rule.vigenciaFim ? ` → ${rule.vigenciaFim}` : ''} · {rule.disparosTurno} disparo(s)
                  </span>
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => handleToggleRule(rule)}
                    className="min-h-[36px] px-3 py-1 rounded bg-surface-container-high text-on-surface border border-outline-variant hover:bg-surface-container-highest font-label text-label-sm disabled:opacity-45"
                  >
                    {rule.ativa ? 'Desativar' : 'Ativar'}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-body-sm bg-surface-container-low rounded p-3">
                <div>
                  <span className="text-on-surface-variant block">Condição e escopo:</span>
                  <span className="font-mono text-mono-sm text-on-surface block">
                    {rule.condicaoDeteccao}
                  </span>
                  <span className="text-on-surface-variant">
                    Clientes: {rule.clientesAplicaveis.join(', ')} · Operadoras:{' '}
                    {rule.operadorasAplicaveis.join(', ')}
                  </span>
                </div>
                <div>
                  <span className="text-on-surface-variant block">Prazos &amp; Limites:</span>
                  <span className="text-on-surface tabular-nums">
                    Aceite {rule.prazoReconhecimentoMin}m · Tratamento {rule.prazoTratamentoMin}m · Intervalo {rule.intervaloCobrancaMin}m · Máx {rule.limiteCobrancas}
                  </span>
                </div>
                <div>
                  <span className="text-on-surface-variant block">Escalonamento &amp; Resolução:</span>
                  <span className="text-on-surface">{rule.matrizEscalonamento}</span>
                </div>
              </div>
            </article>
          ))}
        </div>
      </div>
    );
  }

  // === 6. ESCALA DE PLANTÃO, USUÁRIOS & JANELAS ===
  if (section === 'escala') {
    const canEdit = userRole === 'coordenador';

    const handleAddWindow = async (e: React.FormEvent) => {
      e.preventDefault();
      try {
        const res = await nocApi.createMaintenanceWindow({
          operadora: mwOperadora,
          circuito: mwCircuito,
          inicioLabel: mwInicio,
          fimLabel: mwFim,
          descricao: mwDesc,
          suprimirAlertas: true,
        });
        setMaintenanceWindows(res.janelasManutencao);
        setMwCircuito('');
        setMwDesc('');
        onNotify('Janela de manutenção registrada com sucesso.');
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao cadastrar janela.');
      }
    };

    const handleCreateUser = async (e: React.FormEvent) => {
      e.preventDefault();
      try {
        const created = await nocApi.createUser({
          nome: usrNome,
          email: usrEmail,
          password: usrPass,
          role: usrRole,
          canalTeams: usrTeams,
          teamsUserId: usrTeamsId.trim() || undefined,
        });
        setUsrNome('');
        setUsrEmail('');
        setUsrPass('');
        setUsrTeamsId('');
        onNotify(`Usuário ${created.nome} (${created.role}) cadastrado no PostgreSQL.`);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao cadastrar usuário.');
      }
    };

    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div>
          <h1 className="font-headline text-headline-lg text-on-surface">
            Escala de plantão e janelas de manutenção
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Escala operacional e janelas de manutenção com supressão automática no motor QA.
          </p>
        </div>

        {shiftMembers.length === 0 ? (
          <div className="bg-surface-container border border-outline-variant rounded p-6 text-body-md text-on-surface-variant">
            Nenhum membro cadastrado na escala de plantão no PostgreSQL.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {shiftMembers.map((m) => (
              <article
                key={m.id}
                className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-title text-title-md text-on-surface">{m.nome}</h2>
                  <StatusBadge
                    nivel={m.status === 'Em plantão' ? 'normal' : 'warning'}
                    label={`${m.perfil} · ${m.status}`}
                  />
                </div>
                <p className="font-body text-body-sm text-on-surface-variant">
                  {m.turno} · Teams: <span className="font-mono text-primary">{m.canalTeams}</span>
                </p>
                <p className="font-mono text-mono-sm text-on-surface tabular-nums">
                  Chamados atribuídos: {m.chamadosAtribuidos} · Taxa de resposta: {m.taxaResposta}
                </p>
              </article>
            ))}
          </div>
        )}

        {canEdit && (
          <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3">
            <h2 className="font-title text-title-md text-on-surface">
              Cadastrar operador no sistema
            </h2>
            <form
              onSubmit={handleCreateUser}
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
            >
              <input
                required
                value={usrNome}
                onChange={(e) => setUsrNome(e.target.value)}
                placeholder="Nome completo"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 text-body-sm"
              />
              <input
                required
                type="email"
                value={usrEmail}
                onChange={(e) => setUsrEmail(e.target.value)}
                placeholder="E-mail corporativo"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 text-body-sm"
              />
              <input
                required
                type="password"
                minLength={8}
                value={usrPass}
                onChange={(e) => setUsrPass(e.target.value)}
                placeholder="Senha inicial (>= 8 caracteres)"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 text-body-sm"
              />
              <select
                value={usrRole}
                onChange={(e) => setUsrRole(e.target.value as UserRole)}
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 text-body-sm"
              >
                <option value="analista">Perfil: Analista</option>
                <option value="coordenador">Perfil: Coordenador</option>
              </select>
              <input
                value={usrTeams}
                onChange={(e) => setUsrTeams(e.target.value)}
                placeholder="Canal Teams"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 text-body-sm"
              />
              <input
                value={usrTeamsId}
                onChange={(e) => setUsrTeamsId(e.target.value)}
                placeholder="ID Teams / AAD Object ID (opcional)"
                aria-label="ID Teams ou AAD Object ID opcional"
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
              />
              <button
                type="submit"
                className="sm:col-span-2 lg:col-span-3 min-h-[40px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
              >
                Criar usuário
              </button>
            </form>
          </section>
        )}

        <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-4">
          <h2 className="font-title text-title-md text-on-surface">
            Janelas de manutenção cadastradas
          </h2>

          {canEdit && (
            <form
              onSubmit={handleAddWindow}
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 bg-surface-container-low p-3 rounded border border-outline-variant"
            >
              <input
                required
                value={mwOperadora}
                onChange={(e) => setMwOperadora(e.target.value)}
                placeholder="Operadora"
                className="min-h-[40px] bg-surface-container text-on-surface border border-outline-variant rounded px-2.5 py-1.5 text-body-sm"
              />
              <input
                required
                value={mwCircuito}
                onChange={(e) => setMwCircuito(e.target.value)}
                placeholder="Circuito (ex: SPO-BGP-104)"
                className="min-h-[40px] bg-surface-container text-on-surface border border-outline-variant rounded px-2.5 py-1.5 text-body-sm"
              />
              <input
                value={mwInicio}
                onChange={(e) => setMwInicio(e.target.value)}
                placeholder="Início (ex: 02:00 BRT)"
                className="min-h-[40px] bg-surface-container text-on-surface border border-outline-variant rounded px-2.5 py-1.5 text-body-sm"
              />
              <input
                value={mwFim}
                onChange={(e) => setMwFim(e.target.value)}
                placeholder="Fim (ex: 06:00 BRT)"
                className="min-h-[40px] bg-surface-container text-on-surface border border-outline-variant rounded px-2.5 py-1.5 text-body-sm"
              />
              <button
                type="submit"
                className="min-h-[40px] px-3 py-1.5 rounded bg-primary text-on-primary font-label text-label-sm"
              >
                Adicionar janela
              </button>
              <input
                value={mwDesc}
                onChange={(e) => setMwDesc(e.target.value)}
                placeholder="Descrição da manutenção programada..."
                className="sm:col-span-2 lg:col-span-5 min-h-[40px] bg-surface-container text-on-surface border border-outline-variant rounded px-2.5 py-1.5 text-body-sm"
              />
            </form>
          )}

          {maintenanceWindows.length === 0 ? (
            <p className="font-body text-body-sm text-on-surface-variant">
              Nenhuma janela de manutenção ativa ou agendada.
            </p>
          ) : (
            <div className="divide-y divide-outline-variant">
              {maintenanceWindows.map((w) => (
                <div key={w.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono text-mono-sm text-primary">{w.circuito}</span>{' '}
                    <span className="font-label text-label-md text-on-surface">
                      · {w.operadora}
                    </span>
                    <p className="font-body text-body-sm text-on-surface-variant">{w.descricao}</p>
                  </div>
                  <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                    {w.inicioLabel} – {w.fimLabel}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // === 7. PASSAGEM DE TURNO ===
  if (section === 'passagem-de-turno' && handoff) {
    const handleSaveHandoff = async (e: React.FormEvent) => {
      e.preventDefault();
      try {
        const updated = await nocApi.saveHandoff(handoffNotes);
        setHandoff(updated);
        onNotify('Notas de passagem de turno persistidas no backend.');
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao salvar.');
      }
    };

    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div>
          <h1 className="font-headline text-headline-lg text-on-surface">
            Passagem de turno (06:00 BRT)
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            {handoff.turnoOrigem} → {handoff.turnoDestino} · Próximo plantonista: {handoff.proximoPlantonista}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-surface-container border border-outline-variant rounded p-4">
            <span className="font-label text-label-sm text-on-surface-variant">Críticos em aberto</span>
            <p className="font-headline text-headline-lg text-critical tabular-nums mt-1">
              {handoff.resumoCriticos}
            </p>
          </div>
          <div className="bg-surface-container border border-outline-variant rounded p-4">
            <span className="font-label text-label-sm text-on-surface-variant">Escalonamentos ativos</span>
            <p className="font-headline text-headline-lg text-warning tabular-nums mt-1">
              {handoff.resumoEscalonados}
            </p>
          </div>
          <div className="bg-surface-container border border-outline-variant rounded p-4">
            <span className="font-label text-label-sm text-on-surface-variant">Compromissos agendados</span>
            <p className="font-headline text-headline-lg text-normal tabular-nums mt-1">
              {handoff.resumoCompromissos}
            </p>
          </div>
        </div>

        <form
          onSubmit={handleSaveHandoff}
          className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3"
        >
          <label htmlFor="handoff-notes" className="font-label text-label-md text-on-surface">
            Resumo consolidado para {handoff.proximoPlantonista}:
          </label>
          <textarea
            id="handoff-notes"
            rows={5}
            value={handoffNotes}
            onChange={(e) => setHandoffNotes(e.target.value)}
            className="bg-surface-container-low text-on-surface border border-outline-variant rounded p-3 font-body text-body-md"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-mono-sm text-on-surface-variant">
              Última gravação: {handoff.atualizadoEmLabel}
            </span>
            <button
              type="submit"
              className="min-h-[42px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
            >
              Salvar passagem de turno
            </button>
          </div>
        </form>
      </div>
    );
  }

  // === 8. INTEGRAÇÕES, OUTBOX, CORRELAÇÕES & AUDITORIA ===
  if (section === 'integracoes') {
    const handleConfirmCorr = async (id: string, key: string) => {
      try {
        const res = await nocApi.confirmCorrelation(id, key);
        onNotify(res.message);
        const intRes = await nocApi.getIntegrations();
        setCorrelacoes(intRes.correlacoes || []);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao confirmar vínculo.');
      }
    };

    const handleRejectCorr = async (id: string) => {
      try {
        const res = await nocApi.rejectCorrelation(id);
        onNotify(res.message);
        const intRes = await nocApi.getIntegrations();
        setCorrelacoes(intRes.correlacoes || []);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao rejeitar vínculo.');
      }
    };

    const handleProbeOllama = async () => {
      setProbingOllama(true);
      setProbeSummary(null);
      try {
        const res = await nocApi.probeOllama();
        setLlmTelemetry(res.telemetry);
        const d = res.diagnostic;
        if (!d.reachable) {
          setProbeSummary(`Ollama inacessível: ${d.error || 'sem resposta em /api/tags'}`);
        } else if (!d.modelPresent) {
          setProbeSummary(`Modelo "${d.model}" ausente em /api/tags: ${d.error || 'execute ollama pull'}`);
        } else if (!d.schemaValid) {
          setProbeSummary(
            `Modelo ${d.model} respondeu com falha de schema (${d.latencyMs ?? '—'}ms): ${d.error || 'inválido'}`,
          );
        } else {
          setProbeSummary(
            `Sonda OK: ${d.model} (${d.latencyMs}ms · think=${d.thinkSupported ? 'desativado' : 'fallback sem parâmetro'} · done=${d.doneReason || 'stop'} · tokens=${d.evalCount ?? '—'})`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Erro ao executar sonda no Ollama.';
        setProbeSummary(msg);
        onNotify(msg);
      } finally {
        setProbingOllama(false);
      }
    };

    return (
      <div className="flex flex-col gap-5 min-w-0">
        <div>
          <h1 className="font-headline text-headline-lg text-on-surface">
            Integrações, Outbox, Correlações e Auditoria
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Estado real por adaptador (Ativo, Pronto para operar, Degradado, Indisponível, Não configurado), entregas externas e fila serializada Ollama.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {integrations.map((intg) => {
            const vis = getReadinessVisual(intg.estadoOperacional);
            return (
              <article
                key={intg.id}
                className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h2 className="font-title text-title-md text-on-surface">{intg.nome}</h2>
                  <StatusBadge nivel={vis.nivel} label={vis.label} />
                </div>

                <div className="grid grid-cols-2 gap-2 text-body-sm bg-surface-container-low rounded p-3">
                  <div>
                    <span className="text-on-surface-variant block">Escrita externa</span>
                    <span className="font-label text-label-sm text-on-surface">
                      {intg.suporteEscritaReal ? 'Habilitada c/ credenciais' : 'Somente leitura / Pendente'}
                    </span>
                  </div>
                  <div>
                    <span className="text-on-surface-variant block">Última sinc. OK</span>
                    <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                      {intg.ultimaSincronizacaoOk || '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-on-surface-variant block">Último monitoramento</span>
                    <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                      {intg.ultimaExecucaoMonitoramento || '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-on-surface-variant block">Outbox (Pend/Falha/Desc)</span>
                    <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                      {intg.entregasPendentes} / {intg.entregasFalhas} / {intg.entregasDesconhecidas}
                    </span>
                  </div>
                </div>

                {intg.ultimoErro && (
                  <p className="font-body text-body-sm text-warning">{intg.ultimoErro}</p>
                )}

                <div className="text-body-sm text-on-surface-variant">
                  <span className="font-label text-label-sm text-on-surface">
                    Variáveis necessárias (.env):
                  </span>
                  <p className="font-mono text-mono-sm mt-1 break-all">
                    {intg.configuracaoExternaNecessaria.join(' · ')}
                  </p>
                </div>
              </article>
            );
          })}
        </div>

        {/* LLM Queue Card */}
        {llmTelemetry && (
          <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-title text-title-md text-on-surface">
                  Estado da LLM Local e Fila Serializada Persistente (1 por vez)
                </h2>
                <StatusBadge
                  nivel={
                    llmTelemetry.modeloPresenteNoOllama === true
                      ? 'normal'
                      : llmTelemetry.modeloPresenteNoOllama === false
                        ? 'critical'
                        : 'unavailable'
                  }
                  label={
                    llmTelemetry.modeloPresenteNoOllama === true
                      ? 'Modelo presente (/api/tags)'
                      : llmTelemetry.modeloPresenteNoOllama === false
                        ? 'Modelo ausente (/api/tags)'
                        : 'Presença não verificada'
                  }
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={probingOllama}
                  onClick={handleProbeOllama}
                  className="min-h-[36px] px-3 py-1.5 rounded bg-surface-container-high text-primary border border-primary/40 hover:bg-surface-container-highest font-label text-label-sm disabled:opacity-50"
                >
                  {probingOllama ? 'Testando Ollama...' : 'Testar inferência Ollama'}
                </button>
                {(() => {
                  const v = getReadinessVisual(llmTelemetry.estadoOperacional);
                  return <StatusBadge nivel={v.nivel} label={v.label} />;
                })()}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-body-sm bg-surface-container-low rounded p-3">
              <div>
                <span className="text-on-surface-variant block">Modelo / Contexto / Think</span>
                <span className="font-mono text-mono-sm text-on-surface">
                  {llmTelemetry.modelo} ({llmTelemetry.contextoTokens} ctx / {llmTelemetry.timeoutMs}ms ·{' '}
                  {llmTelemetry.thinkDesabilitado ? 'think=false' : 'think=ativo'})
                </span>
              </div>
              <div>
                <span className="text-on-surface-variant block">Versões Prompt &amp; Schema / URL</span>
                <span className="font-mono text-mono-sm text-primary break-all">
                  {llmTelemetry.promptVersao} · {llmTelemetry.schemaVersao} · {llmTelemetry.ollamaUrlHint}
                </span>
              </div>
              <div>
                <span className="text-on-surface-variant block">Fila LLM / Inbox / Fallbacks</span>
                <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                  LLM {llmTelemetry.filaPendentes}/{llmTelemetry.filaMaxPendentes} · Inbox {llmTelemetry.inboxPendentes} · {llmTelemetry.totalFalhasLlm} falhas · {llmTelemetry.totalFallbacks} fallback
                </span>
              </div>
              <div>
                <span className="text-on-surface-variant block">Schema / Latência (méd / p50 / p95)</span>
                <span className="font-mono text-mono-sm text-normal tabular-nums">
                  {llmTelemetry.taxaValidacaoSchema} · {llmTelemetry.latenciaMediaMs ?? '—'} /{' '}
                  {llmTelemetry.p50LatenciaMs ?? '—'} / {llmTelemetry.p95LatenciaMs ?? '—'} ms
                </span>
                <span className="font-mono text-mono-sm text-on-surface-variant block tabular-nums">
                  Espera fila: {llmTelemetry.esperaMediaMs ?? '—'} ms · done:{' '}
                  {llmTelemetry.ultimoDoneReason || '—'}
                </span>
              </div>
            </div>

            {probeSummary && (
              <p className="font-mono text-mono-sm text-on-surface bg-surface-container-low border border-outline-variant rounded px-3 py-2">
                {probeSummary}
              </p>
            )}

            {llmTelemetry.ultimoErro && (
              <p className="font-body text-body-sm text-warning">
                Último erro LLM: {llmTelemetry.ultimoErro}
              </p>
            )}
          </section>
        )}

        {/* Durable Inbox Events */}
        {inboxEventos.length > 0 && (
          <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3">
            <h2 className="font-title text-title-md text-on-surface">
              Caixa de entrada durável (Teams / Inbox · últimos {inboxEventos.length})
            </h2>
            <div className="divide-y divide-outline-variant">
              {inboxEventos.slice(0, 15).map((ib) => (
                <div
                  key={ib.id}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-body-sm"
                >
                  <div className="min-w-0">
                    <span className="font-mono text-mono-sm text-primary mr-2">
                      {ib.chamadoKey || '—'}
                    </span>
                    <span className="font-label text-label-sm text-on-surface mr-2">
                      {ib.origem.toUpperCase()} · {ib.senderName}
                    </span>
                    <span className="font-mono text-mono-sm text-on-surface-variant">
                      {ib.dedupKey}
                      {ib.llmJobId ? ` · job ${ib.llmJobId}` : ''}
                      {ib.erro ? ` · ${ib.erro}` : ''}
                    </span>
                  </div>
                  <StatusBadge
                    nivel={
                      ib.estado === 'aplicado'
                        ? 'normal'
                        : ib.estado === 'rejeitado' || ib.estado === 'falha'
                          ? 'critical'
                          : 'warning'
                    }
                    label={ib.estado}
                  />
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Outbox Queue */}
        {retryQueue.length > 0 && (
          <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3">
            <h2 className="font-title text-title-md text-on-surface">
              Outbox de ações externas ({retryQueue.length})
            </h2>
            <div className="divide-y divide-outline-variant">
              {retryQueue.slice(0, 15).map((ob) => {
                const dv = getDeliveryVisual(ob.estado);
                return (
                  <div
                    key={ob.id}
                    className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-body-sm"
                  >
                    <div className="min-w-0">
                      <span className="font-mono text-mono-sm text-primary mr-2">
                        {ob.chamadoKey}
                      </span>
                      <span className="font-label text-label-sm text-on-surface mr-2">
                        {ob.destino.toUpperCase()} · {ob.operacao}
                      </span>
                      <span className="font-mono text-mono-sm text-on-surface-variant">
                        tentativa {ob.tentativas}/{ob.maxTentativas}
                        {ob.externalId ? ` · ID: ${ob.externalId}` : ''}
                        {ob.erro ? ` · ${ob.erro}` : ''}
                      </span>
                    </div>
                    <StatusBadge nivel={dv.nivel} label={dv.label} />
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Chatwoot Message Correlations */}
        {correlacoes.length > 0 && (
          <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3">
            <h2 className="font-title text-title-md text-on-surface">
              Correlações Chatwoot ↔ Jira ({correlacoes.length})
            </h2>
            <div className="divide-y divide-outline-variant">
              {correlacoes.slice(0, 15).map((corr) => (
                <div
                  key={corr.id}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-body-sm"
                >
                  <div className="min-w-0">
                    <span className="font-mono text-mono-sm text-primary mr-2">
                      CW-{corr.chatwootConversationId} #{corr.chatwootMessageId}
                    </span>
                    <span className="font-label text-label-sm text-on-surface mr-2">
                      {corr.chamadoKey || 'Sem vínculo confirmado'} ({corr.metodoAssociacao})
                    </span>
                    <p className="text-on-surface-variant truncate">{corr.mensagemTextoResumo}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <StatusBadge
                      nivel={
                        corr.estadoConfirmacao === 'confirmada'
                          ? 'normal'
                          : corr.estadoConfirmacao === 'pendente_confirmacao'
                            ? 'warning'
                            : 'unavailable'
                      }
                      label={corr.estadoConfirmacao}
                    />
                    {corr.estadoConfirmacao === 'pendente_confirmacao' &&
                      corr.candidatos[0] && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleConfirmCorr(corr.id, corr.candidatos[0])}
                            className="min-h-[34px] px-2.5 py-1 rounded bg-primary text-on-primary font-label text-label-sm"
                          >
                            Vincular {corr.candidatos[0]}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRejectCorr(corr.id)}
                            className="min-h-[34px] px-2.5 py-1 rounded bg-surface-container-high text-on-surface border border-outline-variant font-label text-label-sm"
                          >
                            Rejeitar
                          </button>
                        </>
                      )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Audit Log */}
        <section className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-3">
          <h2 className="font-title text-title-md text-on-surface">
            Auditoria de ações e alterações de regras
          </h2>
          {auditLogs.length === 0 ? (
            <p className="font-body text-body-sm text-on-surface-variant">
              Nenhum registro de auditoria ainda.
            </p>
          ) : (
            <div className="divide-y divide-outline-variant">
              {auditLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-body-sm"
                >
                  <div className="min-w-0">
                    <span className="font-mono text-mono-sm text-primary tabular-nums mr-2">
                      {entry.horaLabel}
                    </span>
                    <span className="font-label text-label-sm text-on-surface mr-2">
                      [{entry.entidade}] {entry.acao}
                    </span>
                    <span className="text-on-surface-variant">{entry.detalhe}</span>
                  </div>
                  <span className="font-mono text-mono-sm text-on-surface-variant shrink-0">
                    {entry.ator} ({entry.perfil})
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // === 9. AGENTE DO PLANTÃO (LLM LOCAL + FALLBACK + ERROS) ===
  return (
    <div className="flex flex-col gap-5 min-w-0">
      <div>
        <h1 className="font-headline text-headline-lg text-on-surface">
          Agente do plantão (Ollama {llmTelemetry?.modelo || 'qwen3:1.7b'})
        </h1>
        <p className="font-body text-body-md text-on-surface-variant">
          Registro separado da saída validada pela LLM, resultado do fallback determinístico e erro original de interpretação.
        </p>
      </div>

      {agentLogs.length === 0 ? (
        <div className="bg-surface-container border border-outline-variant rounded p-8 text-center text-on-surface-variant">
          Nenhuma interpretação registrada até o momento.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {agentLogs.map((log) => (
            <article
              key={log.id}
              className="bg-surface-container border border-outline-variant rounded p-4 flex flex-col gap-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-mono-sm text-primary tabular-nums">{log.hora}</span>
                  <span className="font-mono text-mono-md text-on-surface">{log.chamadoKey}</span>
                  <span className="font-label text-label-md text-on-surface-variant">
                    · {log.acao}
                  </span>
                  {log.latenciaMs != null && (
                    <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                      ({log.latenciaMs}ms{log.filaEsperaMs != null ? ` · fila ${log.filaEsperaMs}ms` : ''})
                    </span>
                  )}
                  {(log.promptVersao || log.doneReason || log.evalCount != null) && (
                    <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                      [{[
                        log.promptVersao,
                        log.schemaVersao,
                        log.doneReason ? `done=${log.doneReason}` : null,
                        log.evalCount != null ? `tok=${log.evalCount}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}]
                    </span>
                  )}
                </div>
                <StatusBadge
                  nivel={
                    log.status === 'Falha de interpretação' || log.status === 'Escalado'
                      ? 'critical'
                      : log.status === 'LLM validada'
                        ? 'normal'
                        : 'warning'
                  }
                  label={log.status}
                />
              </div>

              <p className="font-body text-body-md text-on-surface">{log.conclusao}</p>

              {log.erroInterpretacao && (
                <p className="font-mono text-mono-sm text-critical bg-critical-container/30 border border-critical/40 rounded px-3 py-2">
                  Erro original: {log.erroInterpretacao}
                </p>
              )}

              {log.resultadoLlm && (
                <div className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-normal">
                    Saída validada da LLM ({log.modelo}):
                  </span>
                  <pre className="bg-surface-container-low border border-outline-variant rounded p-3 font-mono text-mono-sm text-primary overflow-x-auto">
                    {JSON.stringify(log.resultadoLlm, null, 2)}
                  </pre>
                </div>
              )}

              {log.resultadoFallback && (
                <div className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-warning">
                    Saída do fallback determinístico (PT-BR):
                  </span>
                  <pre className="bg-surface-container-low border border-warning/40 rounded p-3 font-mono text-mono-sm text-warning overflow-x-auto">
                    {JSON.stringify(log.resultadoFallback, null, 2)}
                  </pre>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
};
