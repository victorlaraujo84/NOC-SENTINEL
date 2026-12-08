import React, { useEffect, useRef } from 'react';
import type { NavSectionId, UserRole } from '../shared/contracts';

interface SidebarProps {
  activeSection: NavSectionId;
  onSelectSection: (section: NavSectionId) => void;
  totalMonitoredCount: number;
  activeAlertsCount: number;
  escalationsCount: number;
  llmDegradada: boolean;
  userRole: UserRole;
  userName: string;
  userEmail: string;
  onLogout: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  onSelectSection,
  totalMonitoredCount,
  activeAlertsCount,
  escalationsCount,
  llmDegradada,
  userRole,
  userName,
  userEmail,
  onLogout,
  mobileOpen,
  onCloseMobile,
}) => {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (mobileOpen) {
      lastTriggerRef.current = document.activeElement as HTMLElement | null;
      const t = setTimeout(() => {
        closeButtonRef.current?.focus();
      }, 20);
      return () => clearTimeout(t);
    } else if (lastTriggerRef.current) {
      lastTriggerRef.current.focus();
      lastTriggerRef.current = null;
    }
  }, [mobileOpen]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen, onCloseMobile]);

  const navItems: Array<{
    id: NavSectionId;
    label: string;
    icon: string;
    count?: number;
    badgeType?: 'plain' | 'critical' | 'warning';
  }> = [
    { id: 'visao-do-plantao', label: 'Visão do plantão', icon: 'dashboard' },
    {
      id: 'chamados-monitorados',
      label: 'Chamados monitorados',
      icon: 'confirmation_number',
      count: totalMonitoredCount,
      badgeType: 'plain',
    },
    {
      id: 'alertas-e-desvios',
      label: 'Alertas e desvios',
      icon: 'notifications_active',
      count: activeAlertsCount,
      badgeType: 'critical',
    },
    {
      id: 'operadoras',
      label: 'Operadoras e acionamentos',
      icon: 'hub',
    },
    {
      id: 'escalonamentos',
      label: 'Escalonamentos',
      icon: 'trending_up',
      count: escalationsCount,
      badgeType: 'warning',
    },
    {
      id: 'regras',
      label: 'Regras e procedimentos',
      icon: 'rule',
    },
    {
      id: 'escala',
      label: 'Escala de plantão',
      icon: 'calendar_month',
    },
    {
      id: 'passagem-de-turno',
      label: 'Passagem de turno',
      icon: 'assignment_turned_in',
    },
    {
      id: 'integracoes',
      label: 'Integrações e auditoria',
      icon: 'settings_input_component',
    },
  ];

  const handleNavClick = (id: NavSectionId) => {
    onSelectSection(id);
    onCloseMobile();
  };

  const renderAside = (isMobileDrawer: boolean) => (
    <aside className="w-[248px] max-w-full shrink-0 bg-surface-container-low border-r border-outline-variant min-h-screen flex flex-col justify-between">
      <div>
        {/* Brand Header */}
        <div className="px-4 py-4 border-b border-outline-variant flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className="material-symbols-outlined text-[22px] text-primary shrink-0"
                aria-hidden="true"
              >
                shield_with_heart
              </span>
              <span className="font-headline text-title-md text-on-surface whitespace-nowrap">
                NOC Sentinel
              </span>
            </div>
            {isMobileDrawer && (
              <button
                ref={closeButtonRef}
                type="button"
                onClick={onCloseMobile}
                aria-label="Fechar menu"
                className="lg:hidden inline-flex items-center justify-center w-9 h-9 rounded bg-surface-container-high text-on-surface"
              >
                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                  close
                </span>
              </button>
            )}
          </div>
          <p className="font-body text-body-sm text-on-surface-variant">
            Coordenador Virtual &amp; QA Noturno
          </p>
          <span className="mt-0.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-primary-container text-on-primary-container border border-primary/50 w-fit">
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              verified_user
            </span>
            <span className="font-label text-label-sm">Operação real</span>
          </span>
        </div>

        {/* Primary Navigation */}
        <nav aria-label="Navegação principal" className="p-3 flex flex-col gap-1">
          {navItems.map((item) => {
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavClick(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`w-full min-h-[40px] text-left flex items-center justify-between gap-2 px-3 py-2 rounded transition-colors duration-100 ${
                  isActive
                    ? 'bg-primary-container text-on-primary-container border border-primary'
                    : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <span
                    className="material-symbols-outlined text-[18px] shrink-0"
                    aria-hidden="true"
                  >
                    {item.icon}
                  </span>
                  <span className="font-label text-label-md truncate">{item.label}</span>
                </span>

                {item.count !== undefined && item.badgeType === 'plain' && (
                  <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums shrink-0">
                    {item.count}
                  </span>
                )}

                {item.count !== undefined && item.badgeType === 'critical' && (
                  <span
                    role="status"
                    aria-label={`${item.count} alertas críticos`}
                    className="inline-flex items-center justify-center min-w-6 h-5 px-1.5 rounded bg-critical-container text-on-critical-container border border-critical/50 tabular-nums shrink-0"
                  >
                    <span className="font-mono text-mono-sm">{item.count}</span>
                  </span>
                )}

                {item.count !== undefined && item.badgeType === 'warning' && (
                  <span
                    role="status"
                    aria-label={`${item.count} escalonamentos`}
                    className="inline-flex items-center justify-center min-w-6 h-5 px-1.5 rounded bg-warning-container text-on-warning-container border border-warning/50 tabular-nums shrink-0"
                  >
                    <span className="font-mono text-mono-sm">{item.count}</span>
                  </span>
                )}
              </button>
            );
          })}

          <div className="my-1.5 border-t border-outline-variant" />

          <button
            type="button"
            onClick={() => handleNavClick('agente-do-plantao')}
            aria-current={activeSection === 'agente-do-plantao' ? 'page' : undefined}
            className={`w-full min-h-[44px] text-left flex flex-col gap-1 px-3 py-2.5 rounded transition-colors duration-100 ${
              activeSection === 'agente-do-plantao'
                ? 'bg-primary-container text-on-primary-container border border-primary'
                : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface border border-transparent'
            }`}
          >
            <span className="flex items-center gap-2.5">
              <span
                className="material-symbols-outlined text-[18px] text-primary"
                aria-hidden="true"
              >
                smart_toy
              </span>
              <span className="font-label text-label-lg">Agente do plantão</span>
            </span>
            <span
              className={`pl-7 font-mono text-mono-sm tabular-nums ${
                llmDegradada ? 'text-warning' : 'text-normal'
              }`}
            >
              {llmDegradada
                ? 'LLM degradada · Fallback ativo'
                : 'Fila Qwen3 1.7B · ctx 2048'}
            </span>
          </button>
        </nav>
      </div>

      {/* Shift Role Footer */}
      <div className="p-4 border-t border-outline-variant bg-surface-container-lowest flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-label text-label-lg text-on-surface truncate">{userName}</span>
          <span className="px-2 py-0.5 rounded bg-surface-container-high font-mono text-mono-sm text-primary shrink-0">
            {userRole === 'coordenador' ? 'Coordenador' : 'Analista'}
          </span>
        </div>

        <div className="flex flex-col gap-2">
          <span className="font-mono text-mono-sm text-on-surface-variant truncate">
            {userEmail}
          </span>
          <button
            type="button"
            onClick={onLogout}
            className="w-full min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded bg-surface-container-high text-on-surface border border-outline-variant hover:bg-surface-container-highest font-label text-label-sm"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              logout
            </span>
            <span>Encerrar sessão</span>
          </button>
        </div>

        <p className="font-body text-body-sm text-on-surface-variant tabular-nums">
          Fuso: America/Sao_Paulo (BRT)
        </p>
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden lg:flex shrink-0">{renderAside(false)}</div>

      {mobileOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Menu de navegação"
        >
          <div
            className="fixed inset-0 bg-black/70"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full overflow-y-auto">{renderAside(true)}</div>
        </div>
      )}
    </>
  );
};
