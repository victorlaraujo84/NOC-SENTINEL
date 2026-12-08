import React from 'react';
import type {
  IntegrationSystemStatus,
  QueueResponseDTO,
  UserRole,
} from '../shared/contracts';
import { getReadinessVisual } from './StatusBadge';

interface TopBarProps {
  queueData: QueueResponseDTO | null;
  integrations: IntegrationSystemStatus[];
  userName: string;
  userRole: UserRole;
  onOpenMobileMenu: () => void;
  onNavigateIntegrations: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  queueData,
  integrations,
  userName,
  userRole,
  onOpenMobileMenu,
  onNavigateIntegrations,
}) => {
  const isStale = Boolean(queueData?.dadosDesatualizados);
  const syncLabel = queueData?.ultimaSincronizacaoLabel || 'Não sincronizado';
  const clockLabel = queueData?.horaAtualLabel || '—';

  const pillOrder: Array<{ id: IntegrationSystemStatus['id']; shortName: string; hideSm?: boolean }> = [
    { id: 'jira', shortName: 'Jira' },
    { id: 'chatwoot', shortName: 'Chatwoot' },
    { id: 'teams', shortName: 'Teams', hideSm: true },
    { id: 'ollama', shortName: 'LLM' },
  ];

  const getBadgeStyle = (id: IntegrationSystemStatus['id'], shortName: string) => {
    const intg = integrations.find((i) => i.id === id);
    if (!intg) {
      return {
        cls: 'bg-unavailable-container text-on-unavailable-container',
        icon: 'help_outline',
        text: `${shortName}: —`,
      };
    }
    const vis = getReadinessVisual(intg.estadoOperacional);
    const cls =
      vis.nivel === 'normal'
        ? 'bg-normal-container text-on-normal-container'
        : vis.nivel === 'warning'
          ? 'bg-warning-container text-on-warning-container'
          : vis.nivel === 'critical'
            ? 'bg-critical-container text-on-critical-container'
            : 'bg-unavailable-container text-on-unavailable-container';

    const suffix =
      id === 'chatwoot' && isStale && queueData?.atrasoDadosMinutos != null
        ? `Atraso ${queueData.atrasoDadosMinutos}m`
        : vis.label;

    return {
      cls,
      icon: vis.icon,
      text: `${shortName}: ${suffix}`,
    };
  };

  return (
    <header className="bg-surface-container-low border-b border-outline-variant px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Abrir menu de navegação"
          className="lg:hidden inline-flex items-center justify-center w-11 h-11 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest shrink-0"
        >
          <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
            menu
          </span>
        </button>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
              person
            </span>
            <span className="font-body text-body-sm text-on-surface-variant">Operador:</span>
            <span className="font-label text-label-md text-on-surface">{userName}</span>
          </div>

          <span className="text-outline-variant hidden sm:inline" aria-hidden="true">
            |
          </span>

          <div className="hidden sm:flex items-center gap-1.5 whitespace-nowrap">
            <span className="material-symbols-outlined text-[18px] text-secondary" aria-hidden="true">
              verified_user
            </span>
            <span className="font-body text-body-sm text-on-surface-variant">Perfil:</span>
            <span className="font-label text-label-md text-on-surface">
              {userRole === 'coordenador' ? 'Coordenador' : 'Analista'}
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
        <button
          type="button"
          onClick={onNavigateIntegrations}
          className="flex flex-wrap items-center gap-1.5 text-left hover:opacity-90 transition-opacity"
          title="Ver detalhes reais de conectividade, outbox e fila da LLM"
        >
          {pillOrder.map((p) => {
            const st = getBadgeStyle(p.id, p.shortName);
            return (
              <span
                key={p.id}
                role="status"
                className={`${p.hideSm ? 'hidden md:inline-flex' : 'inline-flex'} items-center gap-1 px-2 py-0.5 rounded whitespace-nowrap shrink-0 ${st.cls}`}
              >
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                  {st.icon}
                </span>
                <span className="font-label text-label-sm">{st.text}</span>
              </span>
            );
          })}
        </button>

        <span className="text-outline-variant hidden xl:inline" aria-hidden="true">
          |
        </span>

        <div className="flex flex-wrap items-center gap-2 font-mono text-mono-sm text-on-surface tabular-nums whitespace-nowrap">
          <span className={isStale ? 'text-warning' : 'text-on-surface-variant'}>
            Sync: {syncLabel}
          </span>
          <span className="px-2 py-0.5 rounded bg-surface-container text-on-surface border border-outline-variant">
            {clockLabel}
          </span>
        </div>
      </div>
    </header>
  );
};
