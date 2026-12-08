import type { Chamado, MessageCorrelation } from '../shared/contracts.ts';

export interface IncomingChatwootMessage {
  accountId: string;
  conversationId: string;
  messageId: string;
  parentMessageId?: string | null;
  author: string;
  text: string;
  createdAtUtc: string;
  structuredJiraKey?: string | null;
}

export interface CorrelationEvaluation {
  correlation: MessageCorrelation;
  ambiguous: boolean;
}

/**
 * Evaluates Chatwoot message -> Jira ticket correlation in strict evidence priority:
 * 1. Structured conversation/ticket link
 * 2. Explicit Jira key in text
 * 3. Single valid protocol or circuit match
 * 4. Reference to previously correlated message
 * 5. Recent context hypothesis (always requires human confirmation)
 */
export function evaluateMessageCorrelation(params: {
  msg: IncomingChatwootMessage;
  chamados: Chamado[];
  existingCorrelations: MessageCorrelation[];
}): CorrelationEvaluation {
  const { msg, chamados, existingCorrelations } = params;
  const text = msg.text.trim();
  const baseNowMs = new Date(msg.createdAtUtc).getTime();

  // 1. Structured link
  if (msg.structuredJiraKey) {
    const match = chamados.find((c) => c.key === msg.structuredJiraKey);
    if (match) {
      return {
        ambiguous: false,
        correlation: {
          id: `corr-${msg.conversationId}-${msg.messageId}`,
          chatwootAccountId: msg.accountId,
          chatwootConversationId: msg.conversationId,
          chatwootMessageId: msg.messageId,
          mensagemTextoResumo: text.slice(0, 180),
          chamadoId: match.id,
          chamadoKey: match.key,
          metodoAssociacao: 'vinculo_estruturado',
          evidencias: [`Vínculo estruturado da conversa com ${match.key}`],
          estadoConfirmacao: 'confirmada',
          candidatos: [match.key],
          criadoEmIso: msg.createdAtUtc,
          confirmadoPor: 'Sistema (vínculo estruturado)',
          confirmadoEmIso: msg.createdAtUtc,
        },
      };
    }
  }

  // 2. Explicit Jira key in message text
  const keyMatches = Array.from(new Set(text.match(/\b[A-Z]{2,10}-\d{2,6}\b/g) || []));
  const matchedByKey = chamados.filter((c) => keyMatches.includes(c.key));
  if (matchedByKey.length === 1) {
    const match = matchedByKey[0];
    return {
      ambiguous: false,
      correlation: {
        id: `corr-${msg.conversationId}-${msg.messageId}`,
        chatwootAccountId: msg.accountId,
        chatwootConversationId: msg.conversationId,
        chatwootMessageId: msg.messageId,
        mensagemTextoResumo: text.slice(0, 180),
        chamadoId: match.id,
        chamadoKey: match.key,
        metodoAssociacao: 'chave_jira_explicita',
        evidencias: [`Chave explícita "${match.key}" encontrada na mensagem #${msg.messageId}`],
        estadoConfirmacao: 'confirmada',
        candidatos: [match.key],
        criadoEmIso: msg.createdAtUtc,
        confirmadoPor: 'Sistema (chave explícita)',
        confirmadoEmIso: msg.createdAtUtc,
      },
    };
  }
  if (matchedByKey.length > 1) {
    return {
      ambiguous: true,
      correlation: {
        id: `corr-${msg.conversationId}-${msg.messageId}`,
        chatwootAccountId: msg.accountId,
        chatwootConversationId: msg.conversationId,
        chatwootMessageId: msg.messageId,
        mensagemTextoResumo: text.slice(0, 180),
        chamadoId: null,
        chamadoKey: null,
        metodoAssociacao: 'chave_jira_explicita',
        evidencias: [
          `Múltiplas chaves Jira citadas na mesma mensagem: ${matchedByKey.map((m) => m.key).join(', ')}`,
        ],
        estadoConfirmacao: 'pendente_confirmacao',
        candidatos: matchedByKey.map((m) => m.key),
        criadoEmIso: msg.createdAtUtc,
        confirmadoPor: null,
        confirmadoEmIso: null,
      },
    };
  }

  // 3. Protocol or circuit match
  const upperText = text.toUpperCase();
  const matchedByCircuitOrProto = chamados.filter((c) => {
    const circuitHit = c.circuito && upperText.includes(c.circuito.toUpperCase());
    const protoRelHit =
      c.protocoloRelatado &&
      upperText.includes(c.protocoloRelatado.replace(/^#/, '').toUpperCase());
    const protoVerHit =
      c.protocoloVerificado &&
      upperText.includes(c.protocoloVerificado.replace(/^#/, '').toUpperCase());
    return Boolean(circuitHit || protoRelHit || protoVerHit);
  });

  if (matchedByCircuitOrProto.length === 1) {
    const match = matchedByCircuitOrProto[0];
    return {
      ambiguous: false,
      correlation: {
        id: `corr-${msg.conversationId}-${msg.messageId}`,
        chatwootAccountId: msg.accountId,
        chatwootConversationId: msg.conversationId,
        chatwootMessageId: msg.messageId,
        mensagemTextoResumo: text.slice(0, 180),
        chamadoId: match.id,
        chamadoKey: match.key,
        metodoAssociacao: 'protocolo_ou_circuito',
        evidencias: [
          `Correspondência única por circuito/protocolo (${match.circuito}) para ${match.key}`,
        ],
        estadoConfirmacao: 'confirmada',
        candidatos: [match.key],
        criadoEmIso: msg.createdAtUtc,
        confirmadoPor: 'Sistema (protocolo/circuito)',
        confirmadoEmIso: msg.createdAtUtc,
      },
    };
  }

  if (matchedByCircuitOrProto.length > 1) {
    return {
      ambiguous: true,
      correlation: {
        id: `corr-${msg.conversationId}-${msg.messageId}`,
        chatwootAccountId: msg.accountId,
        chatwootConversationId: msg.conversationId,
        chatwootMessageId: msg.messageId,
        mensagemTextoResumo: text.slice(0, 180),
        chamadoId: null,
        chamadoKey: null,
        metodoAssociacao: 'protocolo_ou_circuito',
        evidencias: [
          `Circuito/protocolo citado corresponde a múltiplos chamados: ${matchedByCircuitOrProto
            .map((m) => m.key)
            .join(', ')}`,
        ],
        estadoConfirmacao: 'pendente_confirmacao',
        candidatos: matchedByCircuitOrProto.map((m) => m.key),
        criadoEmIso: msg.createdAtUtc,
        confirmadoPor: null,
        confirmadoEmIso: null,
      },
    };
  }

  // 4. Reference to previously identified message in the same conversation
  if (msg.parentMessageId) {
    const prev = existingCorrelations.find(
      (c) =>
        c.chatwootConversationId === msg.conversationId &&
        c.chatwootMessageId === msg.parentMessageId &&
        c.estadoConfirmacao === 'confirmada' &&
        c.chamadoId,
    );
    if (prev && prev.chamadoKey) {
      return {
        ambiguous: false,
        correlation: {
          id: `corr-${msg.conversationId}-${msg.messageId}`,
          chatwootAccountId: msg.accountId,
          chatwootConversationId: msg.conversationId,
          chatwootMessageId: msg.messageId,
          mensagemTextoResumo: text.slice(0, 180),
          chamadoId: prev.chamadoId,
          chamadoKey: prev.chamadoKey,
          metodoAssociacao: 'referencia_mensagem_anterior',
          evidencias: [
            `Resposta encadeada à mensagem #${msg.parentMessageId} já vinculada a ${prev.chamadoKey}`,
          ],
          estadoConfirmacao: 'confirmada',
          candidatos: [prev.chamadoKey],
          criadoEmIso: msg.createdAtUtc,
          confirmadoPor: 'Sistema (encadeamento)',
          confirmadoEmIso: msg.createdAtUtc,
        },
      };
    }
  }

  // 5. Recent context hypothesis (ALWAYS pending human confirmation, NEVER alters ticket)
  const recentCandidates = chamados.filter((c) => {
    if (c.chatwootConversationId === msg.conversationId) return true;
    const ageMs = baseNowMs - new Date(c.aberturaEmIso).getTime();
    return !c.incidenteJiraEncerrado && ageMs >= 0 && ageMs <= 4 * 60 * 60_000;
  });

  return {
    ambiguous: true,
    correlation: {
      id: `corr-${msg.conversationId}-${msg.messageId}`,
      chatwootAccountId: msg.accountId,
      chatwootConversationId: msg.conversationId,
      chatwootMessageId: msg.messageId,
      mensagemTextoResumo: text.slice(0, 180),
      chamadoId: null,
      chamadoKey: null,
      metodoAssociacao: 'hipotese_contexto_recente',
      evidencias: [
        'Nenhuma chave Jira, circuito ou mensagem pai identificada; requer confirmação humana.',
      ],
      estadoConfirmacao: 'pendente_confirmacao',
      candidatos: recentCandidates.slice(0, 5).map((c) => c.key),
      criadoEmIso: msg.createdAtUtc,
      confirmadoPor: null,
      confirmadoEmIso: null,
    },
  };
}
