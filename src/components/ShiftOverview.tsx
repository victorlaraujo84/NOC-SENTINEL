import React, { useMemo, useState } from 'react';
import type {
  QueueItemDTO,
  QueueResponseDTO,
} from '../shared/contracts';
import { StatusBadge, TeamsStateCell, getDeliveryVisual } from './StatusBadge';

export interface QueueFiltersState {
  prioridade: string;
  operadora: string;
  cliente: string;
  analista: string;
  estado: string;
  desvio: string;
  periodo: string;
  somenteVencidos: boolean;
}

interface ShiftOverviewProps {
  queueData: QueueResponseDTO | null;
  loading: boolean;
  errorMsg: string | null;
  filters: QueueFiltersState;
  selectedKey: string | null;
  page: number;
  onChangeFilter: <K extends keyof QueueFiltersState>(
    key: K,
    value: QueueFiltersState[K],
  ) => void;
  onResetFilters: () => void;
  onSyncNow: () => void;
  onSelectTicket: (item: QueueItemDTO) => void;
  onPageChange: (nextPage: number) => void;
}

export const ShiftOverview: React.FC<ShiftOverviewProps> = ({
  queueData,
  loading,
  errorMsg,
  filters,
  selectedKey,
  page,
  onChangeFilter,
  onResetFilters,
  onSyncNow,
  onSelectTicket,
  onPageChange,
}) => {
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const kpis = queueData?.kpis;
  const items = queueData?.items || [];
  const operadoraOptions = useMemo(
    () =>
      Array.from(new Set(items.map((it) => it.chamado.operadora).filter(Boolean))).sort(),
    [items],
  );
  const totalPages = queueData
    ? Math.max(1, Math.ceil(queueData.totalFiltrado / queueData.pageSize))
    : 1;

  const showBanner =
    queueData &&
    (queueData.llmDegradada || queueData.dadosDesatualizados || queueData.integracaoIndisponivel);

  return (
    <div className="flex flex-col gap-5 min-w-0">
      {/* Title + Sync Action */}
      <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-4">
        <div className="flex flex-col gap-1 min-w-0">
          <h1 className="font-headline text-headline-lg text-on-surface">
            Visão do plantão
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Fila ordenada por urgência · Chamados Jira, contatos Chatwoot e cobranças Teams.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSyncNow}
            className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded bg-surface-container-high text-on-surface border border-outline-variant hover:bg-surface-container-highest font-label text-label-sm whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
              sync
            </span>
            <span>Sincronizar</span>
          </button>
        </div>
      </div>

      {/* Dynamic System Alert Banner */}
      {showBanner && queueData && (
        <div
          role="alert"
          className={`rounded p-4 border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            queueData.dadosDesatualizados
              ? 'border-warning bg-warning-container text-on-warning-container'
              : 'border-outline bg-unavailable-container text-on-unavailable-container'
          }`}
        >
          <div className="flex items-start gap-3">
            <span className="material-symbols-outlined text-[22px] mt-0.5 shrink-0" aria-hidden="true">
              {queueData.dadosDesatualizados ? 'update_disabled' : 'cloud_off'}
            </span>
            <div className="flex flex-col gap-1">
              <h2 className="font-title text-title-md">
                {queueData.llmDegradada
                  ? 'LLM local (Qwen3 1.7B) indisponível · Modo degradado por regras ativo'
                  : queueData.atrasoDadosMinutos != null
                    ? `Dados desatualizados (atraso de ${queueData.atrasoDadosMinutos} minutos)`
                    : 'Sem sincronização confirmada com as fontes externas'}
              </h2>
              <p className="font-body text-body-sm">
                {queueData.llmDegradada
                  ? 'Regras determinísticas e parser em português continuam ativos na fila persistente enquanto o Ollama não responde.'
                  : queueData.ultimaSincronizacaoLabel
                    ? `Última sincronização registrada às ${queueData.ultimaSincronizacaoLabel}. Exibição não pode ser considerada operação normal até reconciliar.`
                    : 'Nenhuma sincronização concluída com Jira/Chatwoot neste ciclo. Verifique credenciais em Integrações.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* KPI Summary Strip */}
      <section
        aria-label="Indicadores do plantão"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 items-stretch"
      >
        <article className="h-full bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col justify-between gap-2">
          <header className="flex items-center justify-between gap-2">
            <h2 className="font-label text-label-md text-on-surface-variant">
              Chamados críticos abertos
            </h2>
            <span className="material-symbols-outlined text-[20px] text-critical" aria-hidden="true">
              error
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-2">
            <p className="font-headline text-headline-lg text-on-surface tabular-nums">
              {kpis?.criticosAbertos ?? 0}
            </p>
            <span className="font-body text-body-sm text-critical">
              {kpis?.criticosSemResponsavel ?? 0} sem responsável
            </span>
          </div>
        </article>

        <article className="h-full bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col justify-between gap-2">
          <header className="flex items-center justify-between gap-2">
            <h2 className="font-label text-label-md text-on-surface-variant">
              SLAs em risco
            </h2>
            <span className="material-symbols-outlined text-[20px] text-warning" aria-hidden="true">
              schedule
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-2">
            <p className="font-headline text-headline-lg text-on-surface tabular-nums">
              {kpis?.slasEmRisco ?? 0}
            </p>
            <span className="font-body text-body-sm text-warning tabular-nums">
              {kpis?.menorPrazoLabel ?? '—'}
            </span>
          </div>
        </article>

        <article className="h-full bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col justify-between gap-2">
          <header className="flex items-center justify-between gap-2">
            <h2 className="font-label text-label-md text-on-surface-variant">
              Operadoras sem retorno
            </h2>
            <span className="material-symbols-outlined text-[20px] text-warning" aria-hidden="true">
              phone_missed
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-2">
            <p className="font-headline text-headline-lg text-on-surface tabular-nums">
              {kpis?.operadorasSemRetorno ?? 0}
            </p>
            <span className="font-body text-body-sm text-on-surface-variant tabular-nums">
              {kpis?.maiorEsperaLabel ?? '—'}
            </span>
          </div>
        </article>

        <article className="h-full bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col justify-between gap-2">
          <header className="flex items-center justify-between gap-2">
            <h2 className="font-label text-label-md text-on-surface-variant">
              Aguardando resposta no Teams
            </h2>
            <span className="material-symbols-outlined text-[20px] text-warning" aria-hidden="true">
              mark_chat_unread
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-2">
            <p className="font-headline text-headline-lg text-on-surface tabular-nums">
              {kpis?.aguardandoTeams ?? 0}
            </p>
            <span className="font-body text-body-sm text-on-surface-variant">
              {kpis?.semProvidencia ?? 0} sem providência
            </span>
          </div>
        </article>

        <article className="h-full bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col justify-between gap-2">
          <header className="flex items-center justify-between gap-2">
            <h2 className="font-label text-label-md text-on-surface-variant">
              Escalonamentos ativos
            </h2>
            <span className="material-symbols-outlined text-[20px] text-critical" aria-hidden="true">
              trending_up
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-2">
            <p className="font-headline text-headline-lg text-on-surface tabular-nums">
              {kpis?.escalonamentosAtivos ?? 0}
            </p>
            <span className="font-body text-body-sm text-critical">
              Nível Coordenador
            </span>
          </div>
        </article>

        <article className="h-full bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col justify-between gap-2">
          <header className="flex items-center justify-between gap-2">
            <h2 className="font-label text-label-md text-on-surface-variant">
              Saúde das integrações
            </h2>
            <span
              className={`material-symbols-outlined text-[20px] ${
                kpis?.dadosAtualizadosEmDia ? 'text-normal' : 'text-warning'
              }`}
              aria-hidden="true"
            >
              {kpis?.dadosAtualizadosEmDia ? 'check_circle' : 'warning'}
            </span>
          </header>
          <div className="flex flex-col gap-0.5">
            <p className="font-label text-label-lg text-on-surface tabular-nums">
              Prontos: {kpis?.conexoesAtivas ?? 0}/{kpis?.conexoesTotal ?? 6} serviços
            </p>
            <span
              className={`font-body text-body-sm tabular-nums ${
                kpis?.dadosAtualizadosEmDia ? 'text-normal' : 'text-warning'
              }`}
            >
              {kpis?.dadosAtualizadosEmDia && queueData?.ultimaSincronizacaoLabel
                ? `Atualização em dia (${queueData.ultimaSincronizacaoLabel})`
                : kpis?.atrasoMaximoMinutos != null
                  ? `Dados atrasados (${kpis.atrasoMaximoMinutos} min)`
                  : 'Aguardando sincronização externa'}
            </span>
          </div>
        </article>
      </section>

      {/* Filter Bar */}
      <section
        aria-label="Filtros da fila de trabalho"
        className="bg-surface-container border border-outline-variant/60 rounded p-4 flex flex-col gap-3"
      >
        <div className="flex items-center justify-between md:hidden">
          <button
            type="button"
            onClick={() => setMobileFiltersOpen((v) => !v)}
            className="min-h-[42px] inline-flex items-center gap-2 px-3 py-2 rounded bg-surface-container-high text-on-surface font-label text-label-md"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              filter_list
            </span>
            <span>{mobileFiltersOpen ? 'Ocultar filtros' : 'Filtros da fila'}</span>
          </button>
          <button
            type="button"
            onClick={onResetFilters}
            className="min-h-[42px] inline-flex items-center gap-1.5 px-3 py-2 rounded bg-surface-container-high text-on-surface font-label text-label-sm"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              filter_alt_off
            </span>
            <span>Limpar</span>
          </button>
        </div>

        <div
          className={`${
            mobileFiltersOpen ? 'grid' : 'hidden md:grid'
          } grid-cols-1 sm:grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3`}
        >
          <div className="flex flex-col gap-1">
            <label htmlFor="f-prioridade" className="font-label text-label-sm text-on-surface-variant">
              Prioridade
            </label>
            <select
              id="f-prioridade"
              value={filters.prioridade}
              onChange={(e) => onChangeFilter('prioridade', e.target.value)}
              className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-2 font-body text-body-sm"
            >
              <option value="">Todas</option>
              <option value="Crítico">Crítico</option>
              <option value="Atenção">Atenção</option>
              <option value="Normal">Normal</option>
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="f-operadora" className="font-label text-label-sm text-on-surface-variant">
              Operadora
            </label>
            <input
              id="f-operadora"
              type="text"
              list="operadoras-options"
              value={filters.operadora}
              onChange={(e) => onChangeFilter('operadora', e.target.value)}
              placeholder="Todas"
              className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-2 font-body text-body-sm"
            />
            <datalist id="operadoras-options">
              {operadoraOptions.map((op) => (
                <option key={op} value={op} />
              ))}
            </datalist>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="f-analista" className="font-label text-label-sm text-on-surface-variant">
              Analista
            </label>
            <input
              id="f-analista"
              type="text"
              value={filters.analista}
              onChange={(e) => onChangeFilter('analista', e.target.value)}
              placeholder="Todos ou 'Sem responsável'"
              className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-2 font-body text-body-sm"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="f-estado" className="font-label text-label-sm text-on-surface-variant">
              Estado no Teams
            </label>
            <select
              id="f-estado"
              value={filters.estado}
              onChange={(e) => onChangeFilter('estado', e.target.value)}
              className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-2 font-body text-body-sm"
            >
              <option value="">Todos</option>
              <option value="Aguardando resposta">Aguardando resposta</option>
              <option value="Reconhecido">Reconhecido</option>
              <option value="Aguardando esclarecimento">Aguardando esclarecimento</option>
              <option value="Em tratamento">Em tratamento</option>
              <option value="Aguardando atualização">Aguardando atualização</option>
              <option value="Escalado">Escalado</option>
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="f-desvio" className="font-label text-label-sm text-on-surface-variant">
              Tipo de desvio
            </label>
            <select
              id="f-desvio"
              value={filters.desvio}
              onChange={(e) => onChangeFilter('desvio', e.target.value)}
              className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-2 font-body text-body-sm"
            >
              <option value="">Todos</option>
              <option value="Sem responsável">Sem responsável</option>
              <option value="Escalonamento">Escalonamento</option>
              <option value="Operadora sem retorno">Operadora sem retorno</option>
              <option value="SLA em risco">SLA em risco</option>
              <option value="Vínculo ambíguo">Vínculo ambíguo</option>
              <option value="Compromisso vencido">Compromisso vencido</option>
              <option value="Tratamento vencido">Tratamento vencido</option>
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="f-periodo" className="font-label text-label-sm text-on-surface-variant">
              Período
            </label>
            <select
              id="f-periodo"
              value={filters.periodo}
              onChange={(e) => onChangeFilter('periodo', e.target.value)}
              className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-2 font-body text-body-sm"
            >
              <option value="turno">Turno atual (22h–06h)</option>
              <option value="2h">Últimas 2 horas</option>
              <option value="24h">Últimas 24 horas</option>
            </select>
          </div>

          <div className="flex flex-col justify-end">
            <label className="min-h-[40px] flex items-center gap-2 px-3 py-2 rounded bg-surface-container-low border border-outline-variant cursor-pointer">
              <input
                type="checkbox"
                checked={filters.somenteVencidos}
                onChange={(e) => onChangeFilter('somenteVencidos', e.target.checked)}
                className="w-4 h-4 accent-primary"
              />
              <span className="font-label text-label-sm text-on-surface">
                Prazo vencido
              </span>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="font-body text-body-sm text-on-surface-variant tabular-nums">
            Exibindo {items.length} de {queueData?.totalFiltrado ?? 0} ocorrências ordenadas por urgência
          </span>
          <button
            type="button"
            onClick={onResetFilters}
            className="hidden md:inline-flex min-h-[38px] items-center gap-1.5 px-3 py-1.5 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-sm"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              filter_alt_off
            </span>
            <span>Limpar filtros</span>
          </button>
        </div>
      </section>

      {/* Operational Work Queue */}
      <section
        aria-label="Fila de trabalho por urgência"
        className="bg-surface-container border border-outline-variant/60 rounded overflow-hidden"
      >
        {loading ? (
          <div className="p-10 flex flex-col items-center justify-center text-center gap-3">
            <span className="material-symbols-outlined text-[34px] text-primary" aria-hidden="true">
              hourglass_top
            </span>
            <h3 className="font-title text-title-md text-on-surface">
              Consultando chamados e monitoramentos...
            </h3>
            <p className="font-body text-body-md text-on-surface-variant">
              Carregando estado persistido e fila operacional.
            </p>
          </div>
        ) : errorMsg ? (
          <div className="p-10 flex flex-col items-center justify-center text-center gap-3">
            <span className="material-symbols-outlined text-[34px] text-critical" aria-hidden="true">
              error
            </span>
            <h3 className="font-title text-title-md text-on-surface">
              Falha ao consultar a fila operacional no backend
            </h3>
            <p className="font-body text-body-md text-on-surface-variant">
              {errorMsg}
            </p>
            <button
              type="button"
              onClick={onSyncNow}
              className="min-h-[42px] mt-1 px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
            >
              Tentar novamente
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="p-10 flex flex-col items-center justify-center text-center gap-3">
            <span className="material-symbols-outlined text-[34px] text-normal" aria-hidden="true">
              inbox
            </span>
            <h3 className="font-title text-title-md text-on-surface">
              Nenhum desvio urgente ativo na fila
            </h3>
            <p className="font-body text-body-md text-on-surface-variant">
              Chamados ingeridos via Jira, Chatwoot ou n8n aparecerão aqui assim que acionarem uma regra QA.
            </p>
            <button
              type="button"
              onClick={onSyncNow}
              className="min-h-[42px] mt-1 px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
            >
              Executar sincronização
            </button>
          </div>
        ) : (
          <>
            {/* Desktop Table (lg+ : 1024px & 1440px) */}
            <div className="hidden lg:block w-full overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead className="bg-surface-container-low border-b border-outline-variant">
                  <tr>
                    <th scope="col" className="px-3 py-3 text-on-surface-variant whitespace-nowrap">
                      <span className="font-label text-label-sm">Chamado / Cliente</span>
                    </th>
                    <th scope="col" className="px-3 py-3 text-on-surface-variant whitespace-nowrap">
                      <span className="font-label text-label-sm">Desvio</span>
                    </th>
                    <th scope="col" className="px-3 py-3 text-on-surface-variant whitespace-nowrap">
                      <span className="font-label text-label-sm">Analista</span>
                    </th>
                    <th scope="col" className="px-3 py-3 text-on-surface-variant whitespace-nowrap">
                      <span className="font-label text-label-sm">Teams / Entrega</span>
                    </th>
                    <th scope="col" className="px-3 py-3 text-on-surface-variant whitespace-nowrap">
                      <span className="font-label text-label-sm">Prazo</span>
                    </th>
                    <th scope="col" className="px-3 py-3 text-on-surface-variant text-right whitespace-nowrap">
                      <span className="font-label text-label-sm">Ação</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {items.map((item) => {
                    const isCritical = item.chamado.prioridade === 'Crítico' || item.prazoVencido;
                    const isSelected = selectedKey === item.chamado.key;
                    const analistaLabel =
                      item.chamado.analistaResponsavel ||
                      `${item.acionamento.analistaDestinatario} (acionado)`;
                    const delivery = getDeliveryVisual(item.acionamento.deliveryState);

                    return (
                      <tr
                        key={item.chamado.key}
                        tabIndex={0}
                        onClick={() => onSelectTicket(item)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectTicket(item);
                          }
                        }}
                        className={`cursor-pointer transition-colors duration-100 ${
                          isSelected
                            ? 'bg-primary-container/25'
                            : 'hover:bg-surface-container-high'
                        }`}
                      >
                        <td className="px-3 py-3">
                          <div className="flex flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-mono-md text-primary tabular-nums">
                                {item.chamado.key}
                              </span>
                              <StatusBadge
                                nivel={item.chamado.prioridade}
                                label={item.chamado.prioridade}
                              />
                            </div>
                            <span className="font-body text-body-sm text-on-surface-variant">
                              {item.chamado.cliente} · {item.chamado.circuito}
                            </span>
                          </div>
                        </td>

                        <td className="px-3 py-3 max-w-[210px]">
                          <p className="font-body text-body-md text-on-surface line-clamp-2">
                            {item.alerta.resumoCurto}
                          </p>
                          {item.correlacoesPendentes.length > 0 && (
                            <span className="font-label text-label-sm text-warning">
                              {item.correlacoesPendentes.length} vínculo(s) pendente(s)
                            </span>
                          )}
                        </td>

                        <td className="px-3 py-3">
                          <span
                            className={`font-body text-body-sm ${
                              item.chamado.analistaResponsavel
                                ? 'text-on-surface'
                                : 'text-critical'
                            }`}
                          >
                            {analistaLabel}
                          </span>
                        </td>

                        <td className="px-3 py-3 max-w-[220px]">
                          <div className="flex flex-col gap-1">
                            <TeamsStateCell
                              estado={item.acionamento.estado}
                              subTexto={item.acionamento.proximaAtualizacaoLabel}
                            />
                            {item.acionamento.deliveryState !== 'confirmada_externamente' && (
                              <span className="font-mono text-mono-sm text-warning">
                                Entrega: {delivery.label}
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-3 py-3 whitespace-nowrap">
                          <span
                            className={`font-mono text-mono-md tabular-nums ${
                              item.prazoVencido || item.chamado.prioridade === 'Crítico'
                                ? 'text-critical'
                                : 'text-warning'
                            }`}
                          >
                            {item.prazoTexto}
                          </span>
                        </td>

                        <td
                          className="px-3 py-3 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => onSelectTicket(item)}
                            className={`min-h-[38px] px-3 py-1.5 rounded font-label text-label-sm whitespace-nowrap transition-colors ${
                              isCritical
                                ? 'bg-primary text-on-primary hover:bg-on-primary-container'
                                : 'bg-surface-container-high text-on-surface hover:bg-surface-container-highest border border-outline-variant'
                            }`}
                          >
                            {item.acionamento.acaoSugerida}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile & Tablet Cards (360px & 768px) */}
            <div className="lg:hidden divide-y divide-outline-variant">
              {items.map((item) => {
                const isCritical = item.chamado.prioridade === 'Crítico' || item.prazoVencido;
                const delivery = getDeliveryVisual(item.acionamento.deliveryState);
                return (
                  <article
                    key={item.chamado.key}
                    className="p-4 flex flex-col gap-3 bg-surface-container"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-col gap-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-mono-md text-primary tabular-nums">
                            {item.chamado.key}
                          </span>
                          <StatusBadge
                            nivel={item.chamado.prioridade}
                            label={item.chamado.prioridade}
                          />
                        </div>
                        <p className="font-body text-body-sm text-on-surface-variant">
                          {item.chamado.cliente} · {item.chamado.circuito}
                        </p>
                      </div>
                      <span
                        className={`font-mono text-mono-sm tabular-nums whitespace-nowrap ${
                          item.prazoVencido || item.chamado.prioridade === 'Crítico'
                            ? 'text-critical'
                            : 'text-warning'
                        }`}
                      >
                        {item.prazoTexto}
                      </span>
                    </div>

                    <p className="font-title text-title-md text-on-surface">
                      {item.alerta.resumoCurto}
                    </p>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-body-sm bg-surface-container-low rounded p-3">
                      <div>
                        <span className="text-on-surface-variant block">Analista:</span>
                        <span
                          className={`font-label text-label-md ${
                            item.chamado.analistaResponsavel
                              ? 'text-on-surface'
                              : 'text-critical'
                          }`}
                        >
                          {item.chamado.analistaResponsavel ||
                            `${item.acionamento.analistaDestinatario} (sem aceite)`}
                        </span>
                      </div>
                      <div>
                        <span className="text-on-surface-variant block mb-0.5">
                          Estado no Teams:
                        </span>
                        <TeamsStateCell estado={item.acionamento.estado} />
                        {item.acionamento.deliveryState !== 'confirmada_externamente' && (
                          <span className="font-mono text-mono-sm text-warning block mt-1">
                            Entrega: {delivery.label}
                          </span>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onSelectTicket(item)}
                      className={`w-full min-h-[44px] px-4 py-2.5 rounded font-label text-label-md transition-colors ${
                        isCritical
                          ? 'bg-primary text-on-primary hover:bg-on-primary-container'
                          : 'bg-surface-container-high text-on-surface hover:bg-surface-container-highest border border-outline-variant'
                      }`}
                    >
                      {item.acionamento.acaoSugerida} · Abrir detalhes
                    </button>
                  </article>
                );
              })}
            </div>

            {/* Pagination Footer */}
            {totalPages > 1 && (
              <div className="px-4 py-3 border-t border-outline-variant bg-surface-container-low flex items-center justify-between gap-2">
                <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                  Página {page} de {totalPages}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => onPageChange(page - 1)}
                    className="min-h-[38px] px-3 py-1 rounded bg-surface-container-high text-on-surface border border-outline-variant disabled:opacity-40 font-label text-label-sm"
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => onPageChange(page + 1)}
                    className="min-h-[38px] px-3 py-1 rounded bg-surface-container-high text-on-surface border border-outline-variant disabled:opacity-40 font-label text-label-sm"
                  >
                    Próxima
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
};
