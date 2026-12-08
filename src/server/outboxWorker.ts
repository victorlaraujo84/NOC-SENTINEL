import type { OutboxActionItem } from '../shared/contracts.ts';
import { addMinutesUtc, formatSaoPauloTime } from '../shared/time.ts';
import {
  type ExternalDispatchResult,
  JiraAdapter,
  TeamsAdapter,
} from './adapters/providers.ts';
import type { NocRuntimeConfig } from './config.ts';
import type { NocRepository } from './repository.ts';

const BACKOFF_MINUTES = [1, 2, 5, 15, 30];

export class OutboxWorker {
  private readonly repo: NocRepository;
  private readonly teams: TeamsAdapter;
  private readonly jira: JiraAdapter;
  private processing = false;

  constructor(repo: NocRepository, cfg: NocRuntimeConfig) {
    this.repo = repo;
    this.teams = new TeamsAdapter(cfg);
    this.jira = new JiraAdapter(cfg);
  }

  async processPendingBatch(nowIso: string): Promise<{
    processed: number;
    confirmed: number;
    failed: number;
    unknown: number;
  }> {
    if (this.processing) {
      return { processed: 0, confirmed: 0, failed: 0, unknown: 0 };
    }
    this.processing = true;
    let processed = 0;
    let confirmed = 0;
    let failed = 0;
    let unknown = 0;

    try {
      const pending = await this.repo.listPendingOutbox(nowIso);
      for (const item of pending) {
        processed += 1;
        await this.repo.updateOutboxResult(item.id, {
          estado: 'em_processamento',
          tentativas: item.tentativas,
          proximaTentativaIso: item.proximaTentativaIso,
          erro: item.erro,
          externalId: item.externalId,
        });

        const dispatch = await this.dispatchItem(item);
        const nextAttempts = item.tentativas + 1;

        if (dispatch.deliveryState === 'confirmada_externamente') {
          confirmed += 1;
          await this.repo.updateOutboxResult(item.id, {
            estado: 'confirmada_externamente',
            tentativas: nextAttempts,
            proximaTentativaIso: nowIso,
            erro: null,
            externalId: dispatch.externalId,
          });
          await this.syncAcionamentoDelivery(item, 'confirmada_externamente', dispatch.externalId, nowIso);
        } else if (dispatch.deliveryState === 'resultado_desconhecido') {
          // NEVER blindly resend after timeout/unknown outcome!
          unknown += 1;
          await this.repo.updateOutboxResult(item.id, {
            estado: 'resultado_desconhecido',
            tentativas: nextAttempts,
            proximaTentativaIso: nowIso,
            erro: dispatch.error,
            externalId: null,
          });
          await this.syncAcionamentoDelivery(item, 'resultado_desconhecido', null, nowIso);
        } else {
          // Retryable failure with progressive backoff until maxTentativas
          const exhausted = nextAttempts >= item.maxTentativas;
          const nextState = exhausted ? 'falha' : 'solicitada';
          if (exhausted) failed += 1;
          const backoffMin = BACKOFF_MINUTES[Math.min(nextAttempts - 1, BACKOFF_MINUTES.length - 1)];
          await this.repo.updateOutboxResult(item.id, {
            estado: nextState,
            tentativas: nextAttempts,
            proximaTentativaIso: addMinutesUtc(nowIso, backoffMin),
            erro: dispatch.error,
            externalId: null,
          });
          await this.syncAcionamentoDelivery(item, nextState, null, nowIso);
        }
      }
      return { processed, confirmed, failed, unknown };
    } finally {
      this.processing = false;
    }
  }

  private async dispatchItem(item: OutboxActionItem): Promise<ExternalDispatchResult> {
    if (item.destino === 'teams') {
      return this.teams.sendChannelMessage({
        conversationId: String(item.payload.conversationId || ''),
        text: String(item.payload.text || ''),
        replyToId: item.payload.replyToId ? String(item.payload.replyToId) : null,
        serviceUrl: item.payload.serviceUrl ? String(item.payload.serviceUrl) : null,
      });
    }

    if (item.destino === 'jira') {
      return this.jira.addComment(item.chamadoKey, String(item.payload.comment || ''));
    }

    return {
      deliveryState: 'falha',
      externalId: null,
      error: `Destino externo "${item.destino}" ainda não implementado para escrita.`,
    };
  }

  private async syncAcionamentoDelivery(
    item: OutboxActionItem,
    deliveryState: OutboxActionItem['estado'],
    externalId: string | null,
    nowIso: string,
  ): Promise<void> {
    if (!item.acionamentoId) return;
    await this.repo.updateEntitiesTransaction((draft) => {
      const ac = draft.acionamentos.find((a) => a.id === item.acionamentoId);
      if (!ac) return;
      ac.deliveryState = deliveryState;
      if (externalId) ac.teamsMessageId = externalId;
      ac.eventos.push({
        id: `ev-outbox-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        horaIso: nowIso,
        horaLabel: formatSaoPauloTime(nowIso),
        origem: `Entrega ${item.destino.toUpperCase()}`,
        autor: 'Outbox Worker',
        texto:
          deliveryState === 'confirmada_externamente'
            ? `Entrega confirmada externamente (ID: ${externalId || 'ok'}).`
            : deliveryState === 'resultado_desconhecido'
              ? 'Timeout externo: resultado desconhecido (reenvio automático bloqueado para evitar duplicidade).'
              : `Status de entrega: ${deliveryState}.`,
        tipo: 'system',
        deliveryState,
        externalId,
      });
    });
  }
}
