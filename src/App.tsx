import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  EvidenceOrigin,
  IntegrationSystemStatus,
  ModeConfigDTO,
  NavSectionId,
  QueueItemDTO,
  QueueResponseDTO,
  TicketActionType,
  UserRole,
} from './shared/contracts';
import { nocApi, setAuthToken } from './services/nocApi';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { ShiftOverview, type QueueFiltersState } from './components/ShiftOverview';
import { TicketDrawer } from './components/TicketDrawer';
import { SecondaryViews } from './components/SecondaryViews';

const INITIAL_FILTERS: QueueFiltersState = {
  prioridade: '',
  operadora: '',
  cliente: '',
  analista: '',
  estado: '',
  desvio: '',
  periodo: 'turno',
  somenteVencidos: false,
};

export default function App() {
  const [modeConfig, setModeConfig] = useState<ModeConfigDTO | null>(null);
  const [userRole, setUserRole] = useState<UserRole>('analista');
  const [userName, setUserName] = useState<string>('');
  const [userEmail, setUserEmail] = useState<string>('');
  const [sessionReady, setSessionReady] = useState(false);

  // Auth / Bootstrap Form state
  const [authNome, setAuthNome] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPass, setAuthPass] = useState('');
  const [authTeams, setAuthTeams] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeSection, setActiveSection] = useState<NavSectionId>('visao-do-plantao');
  const [filters, setFilters] = useState<QueueFiltersState>(INITIAL_FILTERS);
  const [page, setPage] = useState(1);

  const [queueData, setQueueData] = useState<QueueResponseDTO | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationSystemStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const [selectedItem, setSelectedItem] = useState<QueueItemDTO | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [originPreview, setOriginPreview] = useState<{
    system: 'Jira' | 'Chatwoot';
    item: QueueItemDTO;
  } | null>(null);

  const originModalCloseRef = useRef<HTMLButtonElement | null>(null);
  const originModalPrevFocusRef = useRef<HTMLElement | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 4500);
    return () => clearTimeout(t);
  }, [toastMsg]);

  useEffect(() => {
    if (originPreview) {
      originModalPrevFocusRef.current = document.activeElement as HTMLElement | null;
      const t = setTimeout(() => originModalCloseRef.current?.focus(), 20);
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setOriginPreview(null);
      };
      window.addEventListener('keydown', onKey);
      return () => {
        clearTimeout(t);
        window.removeEventListener('keydown', onKey);
      };
    } else if (originModalPrevFocusRef.current) {
      originModalPrevFocusRef.current.focus();
      originModalPrevFocusRef.current = null;
    }
  }, [originPreview]);

  // Discover database status and bootstrap state before login
  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        const cfg = await nocApi.getModeConfig();
        if (!active) return;
        setModeConfig(cfg);
        setLoading(false);
      } catch (err) {
        if (active) {
          setErrorMsg(
            err instanceof Error ? err.message : 'Falha ao consultar configuração do backend.',
          );
          setLoading(false);
        }
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, []);

  const fetchQueue = useCallback(async () => {
    if (!sessionReady || !modeConfig) return;

    setLoading(true);
    setErrorMsg(null);
    try {
      const [res, intRes] = await Promise.all([
        nocApi.getQueue({
          ...filters,
          page,
          pageSize: 20,
        }),
        nocApi.getIntegrations(),
      ]);
      setQueueData(res);
      setIntegrations(intRes.integracoes);
      setSelectedItem((prev) => {
        if (!prev) return null;
        return res.items.find((i) => i.chamado.key === prev.chamado.key) || prev;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao consultar fila.');
    } finally {
      setLoading(false);
    }
  }, [sessionReady, modeConfig, filters, page]);

  useEffect(() => {
    void fetchQueue();
  }, [fetchQueue]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modeConfig) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const session = modeConfig.needsBootstrapAdmin
        ? await nocApi.bootstrapAdmin({
            nome: authNome.trim(),
            email: authEmail.trim(),
            password: authPass,
            canalTeams: authTeams.trim() || 'Plantão NOC',
          })
        : await nocApi.login({
            email: authEmail.trim(),
            password: authPass,
          });
      setUserRole(session.role);
      setUserName(session.nome);
      setUserEmail(session.email);
      setSessionReady(true);
      setAuthPass('');
      setModeConfig((prev) => (prev ? { ...prev, needsBootstrapAdmin: false } : prev));
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Falha na autenticação.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = () => {
    setAuthToken(null);
    setSessionReady(false);
    setQueueData(null);
    setSelectedItem(null);
    setUserName('');
    setUserEmail('');
  };

  const handleSyncNow = async () => {
    try {
      const res = await nocApi.syncNow();
      setQueueData(res.queue);
      const intRes = await nocApi.getIntegrations();
      setIntegrations(intRes.integracoes);
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Erro na sincronização.');
    }
  };

  const handlePerformAction = async (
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
  ) => {
    setBusyAction(true);
    try {
      const res = await nocApi.performTicketAction(key, payload);
      showToast(res.message);
      if (res.item) setSelectedItem(res.item);
      await fetchQueue();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Erro ao executar ação.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmCorrelation = async (correlationId: string, chamadoKey: string) => {
    setBusyAction(true);
    try {
      const res = await nocApi.confirmCorrelation(correlationId, chamadoKey);
      showToast(res.message);
      await fetchQueue();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Erro ao confirmar vínculo.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRejectCorrelation = async (correlationId: string) => {
    setBusyAction(true);
    try {
      const res = await nocApi.rejectCorrelation(correlationId);
      showToast(res.message);
      await fetchQueue();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Erro ao rejeitar vínculo.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleChangeFilter = <K extends keyof QueueFiltersState>(
    key: K,
    value: QueueFiltersState[K],
  ) => {
    setPage(1);
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  // Authentication & Initial Admin Bootstrap View
  if (!sessionReady) {
    if (!modeConfig) {
      return (
        <main className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-4">
          <section className="w-full max-w-md bg-surface-container-low border border-outline-variant rounded-lg p-6 flex flex-col gap-3 text-center">
            <div className="flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-[24px] text-primary" aria-hidden="true">
                shield_with_heart
              </span>
              <h1 className="font-headline text-headline-md text-on-surface">
                NOC Sentinel · Acesso Operacional
              </h1>
            </div>
            <p className="font-body text-body-sm text-on-surface-variant">
              {errorMsg || 'Verificando conexão com o servidor...'}
            </p>
          </section>
        </main>
      );
    }

    return (
      <main className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-4">
        <section className="w-full max-w-md bg-surface-container-low border border-outline-variant rounded-lg p-6 flex flex-col gap-5">
          <div className="flex flex-col gap-1 border-b border-outline-variant pb-4">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[24px] text-primary" aria-hidden="true">
                shield_with_heart
              </span>
              <h1 className="font-headline text-headline-md text-on-surface">
                NOC Sentinel · Acesso Operacional
              </h1>
            </div>
            <p className="font-body text-body-sm text-on-surface-variant">
              {modeConfig.needsBootstrapAdmin
                ? 'Primeiro acesso: cadastre o Coordenador inicial no PostgreSQL.'
                : 'Autentique-se com suas credenciais para acessar a fila do plantão.'}
            </p>
          </div>

          {!modeConfig.databaseConnected && (
            <div
              role="alert"
              className="rounded p-3 bg-critical-container text-on-critical-container border border-critical/50 text-body-sm"
            >
              PostgreSQL indisponível. Verifique <code className="font-mono">DATABASE_URL</code> antes de continuar.
            </div>
          )}

          {authError && (
            <div
              role="alert"
              className="rounded p-3 bg-critical-container text-on-critical-container border border-critical/50 text-body-sm"
            >
              {authError}
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="flex flex-col gap-3">
            {modeConfig.needsBootstrapAdmin && (
              <>
                <div className="flex flex-col gap-1">
                  <label htmlFor="auth-nome" className="font-label text-label-sm text-on-surface-variant">
                    Nome do Coordenador inicial
                  </label>
                  <input
                    id="auth-nome"
                    required
                    value={authNome}
                    onChange={(e) => setAuthNome(e.target.value)}
                    placeholder="Nome completo"
                    className="min-h-[42px] bg-surface-container text-on-surface border border-outline-variant rounded px-3 py-2 text-body-md"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="auth-teams" className="font-label text-label-sm text-on-surface-variant">
                    Canal no Teams
                  </label>
                  <input
                    id="auth-teams"
                    value={authTeams}
                    onChange={(e) => setAuthTeams(e.target.value)}
                    placeholder="Canal de plantão no Teams"
                    className="min-h-[42px] bg-surface-container text-on-surface border border-outline-variant rounded px-3 py-2 text-body-md"
                  />
                </div>
              </>
            )}

            <div className="flex flex-col gap-1">
              <label htmlFor="auth-email" className="font-label text-label-sm text-on-surface-variant">
                E-mail corporativo
              </label>
              <input
                id="auth-email"
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="operador@empresa.com"
                className="min-h-[42px] bg-surface-container text-on-surface border border-outline-variant rounded px-3 py-2 text-body-md"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="auth-pass" className="font-label text-label-sm text-on-surface-variant">
                Senha {modeConfig.needsBootstrapAdmin ? '(mínimo 8 caracteres)' : ''}
              </label>
              <input
                id="auth-pass"
                type="password"
                required
                minLength={8}
                value={authPass}
                onChange={(e) => setAuthPass(e.target.value)}
                className="min-h-[42px] bg-surface-container text-on-surface border border-outline-variant rounded px-3 py-2 text-body-md"
              />
            </div>

            <button
              type="submit"
              disabled={authBusy || !modeConfig.databaseConnected}
              className="mt-2 min-h-[44px] px-4 py-2.5 rounded bg-primary text-on-primary font-label text-label-md hover:bg-on-primary-container disabled:opacity-45"
            >
              {authBusy
                ? 'Validando...'
                : modeConfig.needsBootstrapAdmin
                  ? 'Criar Coordenador e entrar'
                  : 'Entrar no NOC Sentinel'}
            </button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <div className="min-h-screen flex bg-surface text-on-surface">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        totalMonitoredCount={queueData?.totalMonitorados ?? 0}
        activeAlertsCount={queueData?.alertasAtivosCount ?? 0}
        escalationsCount={queueData?.escalonamentosCount ?? 0}
        llmDegradada={Boolean(queueData?.llmDegradada)}
        userRole={userRole}
        userName={userName || 'Carregando...'}
        userEmail={userEmail}
        onLogout={handleLogout}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <TopBar
          queueData={queueData}
          integrations={integrations}
          userName={userName || '—'}
          userRole={userRole}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onNavigateIntegrations={() => setActiveSection('integracoes')}
        />

        <main className="flex-1 p-4 sm:p-6 min-w-0">
          {activeSection === 'visao-do-plantao' ? (
            <ShiftOverview
              queueData={queueData}
              loading={loading}
              errorMsg={errorMsg}
              filters={filters}
              selectedKey={selectedItem?.chamado.key || null}
              page={page}
              onChangeFilter={handleChangeFilter}
              onResetFilters={() => {
                setPage(1);
                setFilters(INITIAL_FILTERS);
              }}
              onSyncNow={handleSyncNow}
              onSelectTicket={(it) => setSelectedItem(it)}
              onPageChange={setPage}
            />
          ) : (
            <SecondaryViews
              section={activeSection}
              userRole={userRole}
              onSelectTicket={(it) => setSelectedItem(it)}
              onNotify={showToast}
            />
          )}
        </main>
      </div>

      <TicketDrawer
        item={selectedItem}
        userRole={userRole}
        busy={busyAction}
        onClose={() => setSelectedItem(null)}
        onPerformAction={handlePerformAction}
        onConfirmCorrelation={handleConfirmCorrelation}
        onRejectCorrelation={handleRejectCorrelation}
        onOpenOriginPreview={(system, item) => setOriginPreview({ system, item })}
      />

      {/* Origin System Reference Preview Modal */}
      {originPreview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Referência ${originPreview.system}`}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70"
          onClick={() => setOriginPreview(null)}
        >
          <div
            className="w-full max-w-lg bg-surface-container-low border border-outline-variant rounded-lg p-5 flex flex-col gap-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-outline-variant">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">
                  {originPreview.system === 'Jira' ? 'confirmation_number' : 'chat'}
                </span>
                <h2 className="font-headline text-title-md text-on-surface">
                  Referência {originPreview.system}
                </h2>
              </div>
              <button
                ref={originModalCloseRef}
                type="button"
                onClick={() => setOriginPreview(null)}
                aria-label="Fechar janela"
                className="w-9 h-9 inline-flex items-center justify-center rounded bg-surface-container-high text-on-surface"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  close
                </span>
              </button>
            </div>

            <div className="bg-surface-container rounded p-4 flex flex-col gap-2 text-body-sm">
              {(() => {
                const url =
                  originPreview.system === 'Jira'
                    ? originPreview.item.chamado.jiraUrl
                    : originPreview.item.chamado.chatwootUrl;
                return url ? (
                  <p className="font-mono text-mono-sm text-primary break-all">{url}</p>
                ) : (
                  <p className="font-mono text-mono-sm text-warning">
                    URL externa não configurada ({originPreview.system === 'Jira' ? 'JIRA_BASE_URL' : 'CHATWOOT_BASE_URL'} ausente no backend).
                  </p>
                );
              })()}
              <p className="text-on-surface">
                <strong>Chamado:</strong> {originPreview.item.chamado.key} ·{' '}
                {originPreview.item.chamado.titulo}
              </p>
              <p className="text-on-surface-variant">
                <strong>Cliente / Circuito:</strong> {originPreview.item.chamado.cliente} ·{' '}
                {originPreview.item.chamado.circuito} ({originPreview.item.chamado.operadora})
              </p>
              <p className="text-on-surface-variant">
                <strong>Conversa Chatwoot ID:</strong>{' '}
                {originPreview.item.chamado.chatwootConversationId || 'Não vinculada'}
              </p>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setOriginPreview(null)}
                className="min-h-[40px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toastMsg && (
        <div
          role="status"
          className="fixed bottom-4 right-4 left-4 sm:left-auto z-50 bg-surface-container-highest text-on-surface border border-primary rounded px-4 py-3 flex items-center gap-2.5 sm:max-w-md shadow-xl"
        >
          <span className="material-symbols-outlined text-[18px] text-primary shrink-0" aria-hidden="true">
            info
          </span>
          <span className="font-body text-body-sm">{toastMsg}</span>
        </div>
      )}
    </div>
  );
}
