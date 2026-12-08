import React from 'react';
import type {
  ExternalDeliveryState,
  OutreachState,
  ServiceReadinessState,
  TicketPriority,
} from '../shared/contracts';

interface StatusBadgeProps {
  nivel: TicketPriority | 'critical' | 'warning' | 'normal' | 'unavailable';
  label: string;
}

export const StatusBadge: React.FC<StatusBadgeProps> = ({ nivel, label }) => {
  if (nivel === 'Crítico' || nivel === 'critical') {
    return (
      <span
        role="status"
        className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-critical-container text-on-critical-container border border-critical/40 whitespace-nowrap shrink-0"
      >
        <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
          error
        </span>
        <span className="font-label text-label-sm">{label}</span>
      </span>
    );
  }

  if (nivel === 'Atenção' || nivel === 'warning') {
    return (
      <span
        role="status"
        className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-warning-container text-on-warning-container border border-warning/40 whitespace-nowrap shrink-0"
      >
        <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
          warning
        </span>
        <span className="font-label text-label-sm">{label}</span>
      </span>
    );
  }

  if (nivel === 'unavailable') {
    return (
      <span
        role="status"
        className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-unavailable-container text-on-unavailable-container border border-outline/40 whitespace-nowrap shrink-0"
      >
        <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
          cloud_off
        </span>
        <span className="font-label text-label-sm">{label}</span>
      </span>
    );
  }

  return (
    <span
      role="status"
      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-normal-container text-on-normal-container border border-normal/40 whitespace-nowrap shrink-0"
    >
      <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
        check_circle
      </span>
      <span className="font-label text-label-sm">{label}</span>
    </span>
  );
};

interface TeamsStateCellProps {
  estado: OutreachState;
  subTexto?: string | null;
}

export function getOutreachVisual(estado: OutreachState): {
  colorClass: string;
  badgeNivel: 'critical' | 'warning' | 'normal';
  icon: string;
} {
  switch (estado) {
    case 'Escalado':
      return { colorClass: 'text-critical', badgeNivel: 'critical', icon: 'trending_up' };
    case 'Aguardando resposta':
      return { colorClass: 'text-critical', badgeNivel: 'critical', icon: 'mark_chat_unread' };
    case 'Aguardando esclarecimento':
      return { colorClass: 'text-warning', badgeNivel: 'warning', icon: 'help' };
    case 'Reconhecido':
      return { colorClass: 'text-warning', badgeNivel: 'warning', icon: 'thumb_up' };
    case 'Aguardando atualização':
      return { colorClass: 'text-normal', badgeNivel: 'normal', icon: 'event_available' };
    case 'Em tratamento':
      return { colorClass: 'text-primary', badgeNivel: 'normal', icon: 'engineering' };
    case 'Resolvido':
      return { colorClass: 'text-normal', badgeNivel: 'normal', icon: 'verified' };
  }
}

export function getDeliveryVisual(state: ExternalDeliveryState): {
  label: string;
  nivel: 'critical' | 'warning' | 'normal' | 'unavailable';
  icon: string;
} {
  switch (state) {
    case 'solicitada':
      return { label: 'Solicitada (Outbox)', nivel: 'warning', icon: 'schedule_send' };
    case 'em_processamento':
      return { label: 'Em processamento', nivel: 'warning', icon: 'sync' };
    case 'confirmada_externamente':
      return { label: 'Confirmada externamente', nivel: 'normal', icon: 'mark_email_read' };
    case 'falha':
      return { label: 'Falha no envio', nivel: 'critical', icon: 'error' };
    case 'resultado_desconhecido':
      return { label: 'Resultado desconhecido (timeout)', nivel: 'unavailable', icon: 'help_outline' };
  }
}

export function getReadinessVisual(state: ServiceReadinessState): {
  label: string;
  nivel: 'critical' | 'warning' | 'normal' | 'unavailable';
  icon: string;
} {
  switch (state) {
    case 'ativo':
      return { label: 'Ativo', nivel: 'normal', icon: 'check_circle' };
    case 'pronto_para_operar':
      return { label: 'Pronto para operar', nivel: 'normal', icon: 'task_alt' };
    case 'degradado':
      return { label: 'Degradado', nivel: 'warning', icon: 'warning' };
    case 'indisponivel':
      return { label: 'Indisponível', nivel: 'critical', icon: 'cloud_off' };
    case 'nao_configurado':
      return { label: 'Não configurado', nivel: 'unavailable', icon: 'settings_alert' };
    case 'nao_implementado':
      return { label: 'Não implementada', nivel: 'unavailable', icon: 'block' };
  }
}

export const TeamsStateCell: React.FC<TeamsStateCellProps> = ({ estado, subTexto }) => {
  const visual = getOutreachVisual(estado);
  return (
    <div className="flex items-start gap-2 min-w-0">
      <span
        className={`material-symbols-outlined text-[17px] mt-0.5 shrink-0 ${visual.colorClass}`}
        aria-hidden="true"
      >
        {visual.icon}
      </span>
      <div className="flex flex-col gap-0.5 min-w-0">
        <span className={`font-label text-label-md ${visual.colorClass}`}>{estado}</span>
        {subTexto ? (
          <span className="font-body text-body-sm text-on-surface-variant line-clamp-1">
            {subTexto}
          </span>
        ) : null}
      </div>
    </div>
  );
};
