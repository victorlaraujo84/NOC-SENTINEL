import React, { useEffect, useRef, useState } from 'react';
import type {
  EvidenceOrigin,
  QueueItemDTO,
  TicketActionType,
  UserRole,
} from '../shared/contracts';
import {
  StatusBadge,
  getDeliveryVisual,
  getOutreachVisual,
} from './StatusBadge';

interface TicketDrawerProps {
  item: QueueItemDTO | null;
  userRole: UserRole;
  busy: boolean;
  onClose: () => void;
  onPerformAction: (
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
  ) => Promise<void>;
  onConfirmCorrelation: (correlationId: string, chamadoKey: string) => Promise<void>;
  onRejectCorrelation: (correlationId: string) => Promise<void>;
  onOpenOriginPreview: (system: 'Jira' | 'Chatwoot', item: QueueItemDTO) => void;
}

type ActionModalMode =
  | 'registrar_providencia'
  | 'informar_atualizacao'
  | 'adiar'
  | 'escalar'
  | 'resolver'
  | null;

export const TicketDrawer: React.FC<TicketDrawerProps> = ({
  item,
  userRole,
  busy,
  onClose,
  onPerformAction,
  onConfirmCorrelation,
  onRejectCorrelation,
  onOpenOriginPreview,
}) => {
  const [actionMode, setActionMode] = useState<ActionModalMode>(null);
  const [nota, setNota] = useState('');
  const [protocolo, setProtocolo] = useState('');
  const [evidenciaOrigem, setEvidenciaOrigem] = useState<EvidenceOrigin>('jira');
  const [evidenciaReferencia, setEvidenciaReferencia] = useState('');
  const [minutos, setMinutos] = useState(15);
  const [corrTargetMap, setCorrTargetMap] = useState<Record<string, string>>({});

  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setActionMode(null);
    setNota('');
    setProtocolo('');
    setEvidenciaOrigem('jira');
    setEvidenciaReferencia('');
    setMinutos(15);
  }, [item?.chamado.key]);

  useEffect(() => {
    if (item) {
      if (!triggerRef.current) {
        triggerRef.current = document.activeElement as HTMLElement | null;
      }
      const t = setTimeout(() => closeBtnRef.current?.focus(), 20);
      return () => clearTimeout(t);
    } else if (triggerRef.current) {
      triggerRef.current.focus();
      triggerRef.current = null;
    }
  }, [item]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && item) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const {
    chamado,
    alerta,
    acionamento,
    prazoTexto,
    prazoVencido,
    acoesPermitidas,
    correlacoesPendentes,
    entregasPendentes,
  } = item;

  const outreachVisual = getOutreachVisual(acionamento.estado);
  const deliveryVisual = getDeliveryVisual(acionamento.deliveryState);
  const isQaResolved = alerta.status === 'resolvido' || acionamento.estado === 'Resolvido';

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionMode) return;
    await onPerformAction(chamado.key, {
      action: actionMode,
      nota: nota.trim() || undefined,
      protocolo: protocolo.trim() || undefined,
      evidenciaOrigem:
        evidenciaReferencia.trim() && (actionMode === 'registrar_providencia' || actionMode === 'resolver')
          ? evidenciaOrigem
          : undefined,
      evidenciaReferencia: evidenciaReferencia.trim() || undefined,
      minutosAtualizacao: minutos,
      expectedVersion: acionamento.version,
    });
    setActionMode(null);
    setNota('');
    setProtocolo('');
    setEvidenciaReferencia('');
  };

  const canRun = (a: TicketActionType) => acoesPermitidas.includes(a);

  return (
    <>
      <div
        className="fixed inset-0 z-30 bg-black/65 xl:hidden"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Ocorrência ${chamado.key}`}
        className="fixed inset-y-0 right-0 z-40 xl:static w-full sm:w-[480px] xl:w-[470px] shrink-0 bg-surface-container-low border-l border-outline-variant h-screen xl:h-auto xl:min-h-screen flex flex-col justify-between shadow-2xl xl:shadow-none"
      >
        <div className="p-4 sm:p-6 flex flex-col gap-5 overflow-y-auto flex-1">
          {/* Header */}
          <div className="flex items-start justify-between gap-3 pb-4 border-b border-outline-variant">
            <div className="flex flex-col gap-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-mono-md text-primary tabular-nums">
                  {chamado.key}
                </span>
                <StatusBadge nivel={chamado.prioridade} label={chamado.prioridade} />
                {isQaResolved && <StatusBadge nivel="normal" label="Desvio QA resolvido" />}
              </div>
              <h2 className="font-headline text-headline-md text-on-surface">
                {chamado.titulo}
              </h2>
              <p className="font-body text-body-sm text-on-surface-variant">
                {chamado.cliente} · Circuito {chamado.circuito} · {chamado.operadora}
              </p>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body-sm font-mono tabular-nums pt-1">
                <span className={prazoVencido ? 'text-critical' : 'text-warning'}>
                  Prazo QA: {prazoTexto}
                </span>
                <span className="text-on-surface-variant">
                  SLA: {chamado.slaConsumidoPercent}%
                </span>
                <span className="text-on-surface-variant">
                  Jira: {chamado.incidenteJiraEncerrado ? 'Encerrado' : 'Em aberto'}
                </span>
              </div>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              aria-label="Fechar painel de detalhes"
              onClick={onClose}
              className="inline-flex items-center justify-center w-11 h-11 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest shrink-0"
            >
              <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
                close
              </span>
            </button>
          </div>

          {/* Protocolo Relatado vs Evidência Verificada */}
          <section className="bg-surface-container rounded p-4 flex flex-col gap-2.5 border border-outline-variant">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-label text-label-md text-on-surface">
                Comprovação e Evidência
              </span>
              <StatusBadge
                nivel={chamado.evidenciaVerificada ? 'normal' : 'warning'}
                label={chamado.evidenciaVerificada ? 'Evidência verificada' : 'Sem comprovação'}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-body-sm">
              <div className="bg-surface-container-low rounded p-2.5">
                <span className="text-on-surface-variant block">Protocolo relatado (chat):</span>
                <span className="font-mono text-mono-sm text-on-surface">
                  {chamado.protocoloRelatado || 'Nenhum relatado'}
                </span>
              </div>
              <div className="bg-surface-container-low rounded p-2.5">
                <span className="text-on-surface-variant block">Protocolo verificado:</span>
                <span className="font-mono text-mono-sm text-normal">
                  {chamado.protocoloVerificado || 'Pendente de validação'}
                </span>
              </div>
            </div>

            {chamado.evidenciaVerificada && (
              <p className="font-body text-body-sm text-normal">
                Origem: <strong>{chamado.evidenciaOrigem}</strong> · Ref:{' '}
                <code className="font-mono">{chamado.evidenciaReferencia}</code> · Validada por{' '}
                {chamado.evidenciaValidadaPor}
              </p>
            )}
          </section>

          {/* Pending Chatwoot Correlations (Ambiguity Resolution) */}
          {correlacoesPendentes.length > 0 && (
            <section className="bg-warning-container/30 border border-warning rounded p-4 flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[20px] text-warning" aria-hidden="true">
                  link_off
                </span>
                <h3 className="font-title text-title-md text-on-surface">
                  Vínculo Chatwoot ambíguo ({correlacoesPendentes.length})
                </h3>
              </div>
              {correlacoesPendentes.map((corr) => {
                const chosenKey = corrTargetMap[corr.id] || corr.candidatos[0] || chamado.key;
                return (
                  <div
                    key={corr.id}
                    className="bg-surface-container-low rounded p-3 flex flex-col gap-2 text-body-sm"
                  >
                    <p className="font-mono text-mono-sm text-primary">
                      Conversa {corr.chatwootConversationId} · Msg #{corr.chatwootMessageId} ({corr.metodoAssociacao})
                    </p>
                    <p className="text-on-surface">&ldquo;{corr.mensagemTextoResumo}&rdquo;</p>
                    <p className="text-on-surface-variant">{corr.evidencias.join(' ')}</p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <select
                        value={chosenKey}
                        onChange={(e) =>
                          setCorrTargetMap((prev) => ({ ...prev, [corr.id]: e.target.value }))
                        }
                        aria-label="Selecionar chamado para vínculo"
                        className="min-h-[36px] bg-surface-container text-on-surface border border-outline-variant rounded px-2 py-1 font-mono text-mono-sm"
                      >
                        {(corr.candidatos.length > 0 ? corr.candidatos : [chamado.key]).map((ck) => (
                          <option key={ck} value={ck}>
                            {ck}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onConfirmCorrelation(corr.id, chosenKey)}
                        className="min-h-[36px] px-3 py-1 rounded bg-primary text-on-primary font-label text-label-sm"
                      >
                        Confirmar vínculo
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRejectCorrelation(corr.id)}
                        className="min-h-[36px] px-3 py-1 rounded bg-surface-container-high text-on-surface border border-outline-variant font-label text-label-sm"
                      >
                        Rejeitar
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {/* Entity 3: Acionamento Teams + Delivery State */}
          <section className="bg-surface-container rounded p-4 flex flex-col gap-3 border border-outline-variant">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="flex items-center gap-2 font-label text-label-lg text-on-surface">
                <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
                  forum
                </span>
                <span>Acionamento no Teams</span>
              </span>
              <StatusBadge nivel={outreachVisual.badgeNivel} label={acionamento.estado} />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-container-low rounded p-2.5">
              <span className="font-label text-label-sm text-on-surface-variant">
                Confirmação externa:
              </span>
              <StatusBadge nivel={deliveryVisual.nivel} label={deliveryVisual.label} />
            </div>

            {entregasPendentes.length > 0 && (
              <div className="bg-surface-container-low rounded p-2.5 text-body-sm flex flex-col gap-1">
                <span className="font-label text-label-sm text-warning">
                  Outbox ({entregasPendentes.length} pendente(s)/falha(s)):
                </span>
                {entregasPendentes.map((ob) => (
                  <p key={ob.id} className="font-mono text-mono-sm text-on-surface-variant">
                    {ob.destino.toUpperCase()} · {ob.operacao} · {ob.estado} ({ob.tentativas}/{ob.maxTentativas})
                    {ob.erro ? ` — ${ob.erro}` : ''}
                  </p>
                ))}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 text-body-sm">
              <div className="bg-surface-container-low rounded p-2.5">
                <span className="text-on-surface-variant block">Destinatário</span>
                <span className="font-label text-label-md text-on-surface">
                  {acionamento.analistaDestinatario}
                </span>
              </div>
              <div className="bg-surface-container-low rounded p-2.5">
                <span className="text-on-surface-variant block">Escalonamento / Tentativas</span>
                <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                  Nível {acionamento.nivelEscalonamento} · {acionamento.tentativasCobranca} cobrança(s)
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-2 font-body text-body-md">
              <div className="bg-surface-container-low rounded p-3 flex flex-col gap-1">
                <span className="font-label text-label-sm text-on-surface-variant">
                  Última cobrança ({acionamento.teamsMessageId || 'sem ID externo'})
                </span>
                <p className="text-on-surface text-body-sm">{acionamento.ultimaCobrancaTexto}</p>
              </div>
              <div className="bg-surface-container-low rounded p-3 flex flex-col gap-1">
                <span className="font-label text-label-sm text-on-surface-variant">
                  Última resposta registrada
                </span>
                <p className="text-on-surface text-body-sm">
                  {acionamento.ultimaRespostaTexto ||
                    'Nenhuma resposta recebida no Teams até o momento.'}
                </p>
              </div>
              {acionamento.providenciaRelatada && (
                <div className="bg-surface-container-low rounded p-3 flex flex-col gap-1">
                  <span className="font-label text-label-sm text-on-surface-variant">
                    Providência relatada
                  </span>
                  <p className="text-on-surface text-body-sm">{acionamento.providenciaRelatada}</p>
                </div>
              )}
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="font-label text-label-md text-on-surface-variant">
                  Próximo acompanhamento:
                </span>
                <span className="font-mono text-mono-md text-primary tabular-nums">
                  {acionamento.proximaAtualizacaoLabel}
                </span>
              </div>
            </div>
          </section>

          {/* Entity 2: Alerta de Desvio & Origem */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-label text-label-md text-on-surface-variant">
                Desvio detectado ({alerta.regraId} · {alerta.regraVersao})
              </span>
              <span className="font-mono text-mono-sm text-on-surface-variant">
                {alerta.tipoDesvio}
              </span>
            </div>
            <p className="font-body text-body-md text-on-surface">{alerta.descricaoCompleta}</p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => onOpenOriginPreview('Jira', item)}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-md whitespace-nowrap"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  open_in_new
                </span>
                <span>Inspecionar Jira ({chamado.key})</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenOriginPreview('Chatwoot', item)}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-md whitespace-nowrap"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  chat
                </span>
                <span>Chatwoot ({chamado.chatwootConversationId || '—'})</span>
              </button>
            </div>
          </section>

          {/* Fatos e Inferência */}
          <section className="bg-surface-container rounded p-4 flex flex-col gap-2.5 border border-outline-variant">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-label text-label-lg text-primary">
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  psychology
                </span>
                <span>Fatos e inferência</span>
              </span>
              <span className="font-mono text-mono-sm text-on-surface-variant">
                Regra {alerta.regraId} ({alerta.regraVersao})
              </span>
            </div>
            <div className="flex flex-col gap-2 font-body text-body-sm text-on-surface-variant">
              <div>
                <strong className="text-on-surface">Fatos registrados:</strong>{' '}
                {alerta.fatosRegistrados.join(' ')}
              </div>
              <div>
                <strong className="text-secondary">Inferência:</strong> {alerta.inferenciaLlm}
              </div>
              <div>
                <strong className="text-critical">Informação ausente:</strong>{' '}
                {alerta.informacaoAusente}
              </div>
            </div>
          </section>

          {/* Linha do tempo */}
          <section className="flex flex-col gap-3">
            <h3 className="font-title text-title-md text-on-surface">Linha do tempo</h3>
            <div className="flex flex-col gap-3 border-l border-outline-variant pl-4 ml-1.5">
              {acionamento.eventos.map((ev) => (
                <div key={ev.id} className="flex flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-mono-sm text-primary tabular-nums">
                      {ev.horaLabel}
                    </span>
                    <span className="font-label text-label-sm text-on-surface">{ev.origem}</span>
                    <span className="font-body text-body-sm text-on-surface-variant">
                      · {ev.autor}
                    </span>
                  </div>
                  <p className="font-body text-body-sm text-on-surface-variant">{ev.texto}</p>
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* Drawer Operational Actions */}
        <div className="p-4 border-t border-outline-variant bg-surface-container flex flex-col gap-2.5">
          {actionMode ? (
            <form onSubmit={handleSubmitForm} className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="font-label text-label-md text-on-surface">
                  {actionMode === 'registrar_providencia' && 'Registrar providência / protocolo'}
                  {actionMode === 'informar_atualizacao' && 'Informar próxima atualização'}
                  {actionMode === 'adiar' && 'Adiar acompanhamento com justificativa'}
                  {actionMode === 'escalar' && 'Escalar ocorrência ao Coordenador'}
                  {actionMode === 'resolver' && 'Resolver desvio QA com evidência'}
                </span>
                <button
                  type="button"
                  onClick={() => setActionMode(null)}
                  className="font-label text-label-sm text-on-surface-variant hover:text-on-surface"
                >
                  Cancelar
                </button>
              </div>

              {(actionMode === 'registrar_providencia' || actionMode === 'resolver') && (
                <>
                  <input
                    type="text"
                    value={protocolo}
                    onChange={(e) => setProtocolo(e.target.value)}
                    placeholder="Protocolo (ex: #VIV-441982)"
                    className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      value={evidenciaOrigem}
                      onChange={(e) => setEvidenciaOrigem(e.target.value as EvidenceOrigin)}
                      aria-label="Origem da evidência"
                      className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-1.5 font-body text-body-sm"
                    >
                      <option value="jira">Origem: Jira</option>
                      <option value="chatwoot">Origem: Chatwoot</option>
                      <option value="validacao_humana">Origem: Validação humana</option>
                    </select>
                    <input
                      type="text"
                      value={evidenciaReferencia}
                      onChange={(e) => setEvidenciaReferencia(e.target.value)}
                      required={actionMode === 'resolver' && !chamado.evidenciaVerificada}
                      placeholder="Ref. verificável (ex: comment-991)"
                      className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-mono text-mono-sm"
                    />
                  </div>
                </>
              )}

              {(actionMode === 'informar_atualizacao' || actionMode === 'adiar') && (
                <div className="flex items-center gap-2">
                  <label
                    htmlFor="action-minutes"
                    className="font-label text-label-sm text-on-surface-variant shrink-0"
                  >
                    Prazo (min):
                  </label>
                  <select
                    id="action-minutes"
                    value={minutos}
                    onChange={(e) => setMinutos(Number(e.target.value))}
                    className="min-h-[40px] flex-1 bg-surface-container-low text-on-surface border border-outline-variant rounded px-2.5 py-1.5 font-body text-body-sm"
                  >
                    <option value={15}>15 minutos</option>
                    <option value={30}>30 minutos</option>
                    <option value={45}>45 minutos</option>
                    <option value={60}>60 minutos</option>
                    {userRole === 'coordenador' && (
                      <option value={90}>90 minutos (Coordenador)</option>
                    )}
                  </select>
                </div>
              )}

              <input
                type="text"
                value={nota}
                onChange={(e) => setNota(e.target.value)}
                placeholder={
                  actionMode === 'adiar'
                    ? 'Justificativa obrigatória...'
                    : actionMode === 'resolver'
                      ? 'Resumo da comprovação verificada...'
                      : 'Descreva a ação ou observação...'
                }
                autoFocus
                className="min-h-[40px] bg-surface-container-low text-on-surface border border-outline-variant rounded px-3 py-2 font-body text-body-sm"
              />

              <button
                type="submit"
                disabled={busy}
                className="min-h-[42px] px-4 py-2 rounded bg-primary text-on-primary font-label text-label-md hover:bg-on-primary-container transition-colors"
              >
                Confirmar ação
              </button>
            </form>
          ) : isQaResolved ? (
            <div className="flex flex-col gap-1 text-body-sm text-normal py-1">
              <span className="flex items-center gap-1.5 font-label text-label-md">
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  verified
                </span>
                Desvio QA resolvido e auditado
              </span>
              <span className="text-on-surface-variant">
                Incidente Jira permanece {chamado.incidenteJiraEncerrado ? 'encerrado' : 'sob acompanhamento próprio'}.
              </span>
            </div>
          ) : acoesPermitidas.length === 0 ? (
            <div className="rounded bg-surface-container-low border border-outline-variant p-3 text-body-sm text-on-surface-variant">
              Ações bloqueadas: chamado atribuído a{' '}
              <strong className="text-on-surface">{chamado.analistaResponsavel}</strong> (somente o
              responsável, destinatário ou Coordenador pode atuar).
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="font-label text-label-sm text-on-surface-variant">
                  Ações operacionais (validação no backend)
                </span>
                <span className="font-mono text-mono-sm text-primary">
                  v{acionamento.version} · {userRole === 'coordenador' ? 'Coordenador' : 'Analista'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={busy || !canRun('assumir')}
                  onClick={() =>
                    onPerformAction(chamado.key, {
                      action: 'assumir',
                      expectedVersion: acionamento.version,
                    })
                  }
                  className="min-h-[42px] px-3 py-2 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md whitespace-nowrap transition-colors disabled:opacity-45"
                >
                  Assumir
                </button>
                <button
                  type="button"
                  disabled={busy || !canRun('reconhecer')}
                  onClick={() =>
                    onPerformAction(chamado.key, {
                      action: 'reconhecer',
                      expectedVersion: acionamento.version,
                    })
                  }
                  className="min-h-[42px] px-3 py-2 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-md whitespace-nowrap disabled:opacity-45"
                >
                  Reconhecer
                </button>
                <button
                  type="button"
                  disabled={busy || !canRun('registrar_providencia')}
                  onClick={() => setActionMode('registrar_providencia')}
                  className="min-h-[42px] px-3 py-2 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-sm whitespace-nowrap disabled:opacity-45"
                >
                  Registrar providência
                </button>
                <button
                  type="button"
                  disabled={busy || !canRun('informar_atualizacao')}
                  onClick={() => setActionMode('informar_atualizacao')}
                  className="min-h-[42px] px-3 py-2 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-sm whitespace-nowrap disabled:opacity-45"
                >
                  Informar atualização
                </button>
                <button
                  type="button"
                  disabled={busy || !canRun('adiar')}
                  onClick={() => setActionMode('adiar')}
                  className="min-h-[42px] px-3 py-2 rounded bg-surface-container-high text-on-surface hover:bg-surface-container-highest font-label text-label-sm whitespace-nowrap disabled:opacity-45"
                >
                  Adiar c/ justificativa
                </button>
                <button
                  type="button"
                  disabled={busy || !canRun('escalar')}
                  onClick={() => setActionMode('escalar')}
                  className="min-h-[42px] px-3 py-2 rounded bg-critical-container text-on-critical-container hover:opacity-90 font-label text-label-sm whitespace-nowrap disabled:opacity-45"
                >
                  Escalar (Nível 2)
                </button>
              </div>
              <button
                type="button"
                disabled={busy || !canRun('resolver')}
                onClick={() => setActionMode('resolver')}
                className="w-full min-h-[42px] px-3 py-2 rounded bg-normal-container text-on-normal-container hover:opacity-90 font-label text-label-md whitespace-nowrap disabled:opacity-45"
              >
                Resolver desvio QA c/ evidência
              </button>
            </>
          )}
        </div>
      </aside>
    </>
  );
};
