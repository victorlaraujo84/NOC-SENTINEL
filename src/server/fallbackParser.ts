import type { LlmInterpretation } from '../shared/contracts.ts';

const PROTOCOL_STOPWORDS = new Set([
  'ainda',
  'agora',
  'depois',
  'aqui',
  'hoje',
  'amanha',
  'amanhã',
  'ontem',
  'pendente',
  'nenhum',
  'nenhuma',
  'nada',
  'operadora',
  'chamado',
  'cliente',
  'protocolo',
  'retorno',
  'atualizo',
  'informo',
  'aguardando',
  'minuto',
  'minutos',
  'hora',
  'horas',
  'aberto',
  'aberta',
  'gerado',
  'gerada',
  'enviado',
  'enviada',
  'confirmado',
  'confirmada',
  'sem',
  'nao',
  'não',
  'para',
  'com',
  'sobre',
  'apenas',
  'ja',
  'já',
]);

function splitPortugueseClauses(text: string): string[] {
  return text
    .split(/(?:[,;.!?]+|\b(?:mas|por[eé]m|contudo|entretanto|todavia|e\s+(?=n[aã]o|sem|j[aá]|vou|irei|retorno|atualizo))\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

function isClauseNegated(clauseLower: string): boolean {
  return (
    /^\s*(?:n[aã]o|nao|ainda\s+n[aã]o|ainda\s+nao|sem|nem|nunca|jamais)\b/i.test(clauseLower) ||
    /\b(?:n[aã]o|nao|ainda\s+n[aã]o|sem)\s+(?:confirmei|confirmado|assumi|reconheci|acionei|acionarei|vou|irei|retorno|retornarei|atualizo|atualizarei|cobrei|liguei|abri|consegui|tenho|possuo|consigo|estou|recebi|responde|há|ha|tem|existe)\b/i.test(
      clauseLower,
    ) ||
    /\bsem\s+(?:protocolo|previs[aã]o|retorno|contato|resposta|novidades?|posic[aã]o)\b/i.test(
      clauseLower,
    )
  );
}

function extractProtocolFromClause(clause: string): string | null {
  const lower = clause.toLowerCase();
  if (/\b(?:sem|nao|n[aã]o)\s+(?:protocolo|chamado|os)\b/i.test(lower)) {
    return null;
  }

  const candidates: string[] = [];
  const labeledRe =
    /(?:protocolo|chamado\s+operadora|chamado|os)\s*(?:n[º°]?|:|#)?\s*([A-Z0-9][A-Z0-9._-]{2,23})/gi;
  for (const m of clause.matchAll(labeledRe)) {
    if (m[1]) candidates.push(m[1]);
  }
  const hashRe = /#([A-Z0-9][A-Z0-9._-]{2,23})/gi;
  for (const m of clause.matchAll(hashRe)) {
    if (m[1]) candidates.push(m[1]);
  }

  for (const raw of candidates) {
    const cleaned = raw.replace(/^#/, '').trim();
    const low = cleaned.toLowerCase();
    if (PROTOCOL_STOPWORDS.has(low)) continue;
    // Require at least one digit so ordinary Portuguese words never become protocol IDs
    if (!/\d/.test(cleaned)) continue;
    // Reject Jira ticket references like NOC-4821 if cited as ticket context instead of carrier protocol
    if (/^NOC-\d+$/i.test(cleaned)) continue;
    return `#${cleaned}`;
  }
  return null;
}

function extractRelativeMinutesFromClause(clauseLower: string): number | null {
  if (isClauseNegated(clauseLower)) return null;
  const relMinMatch = clauseLower.match(
    /(?:em|daqui\s+a?|dentro\s+de|em\s+at[eé]|por\s+volta\s+de)\s+(\d{1,3})\s*(?:min|minutos?|m\b)/,
  );
  if (!relMinMatch) return null;
  const mins = Number.parseInt(relMinMatch[1], 10);
  if (Number.isFinite(mins) && mins >= 1 && mins <= 480) {
    return mins;
  }
  return null;
}

function extractAbsoluteTimeFromClause(clauseLower: string): string | null {
  if (isClauseNegated(clauseLower)) return null;
  const absMatch = clauseLower.match(/(?:[àa]s\s+)?([01]?\d|2[0-3])\s*[h:]\s*([0-5]\d)\b/);
  if (!absMatch) return null;
  const hh = absMatch[1].padStart(2, '0');
  const mm = absMatch[2].padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface FallbackDebugDetails {
  interpretation: LlmInterpretation;
  hadAnyAffirmativeClause: boolean;
  hadNegatedProtocol: boolean;
  hadNegatedSchedule: boolean;
  hadNegatedAction: boolean;
}

export function analyzePortugueseReplyDeterministically(text: string): FallbackDebugDetails {
  const normalized = text.trim();
  const clauses = splitPortugueseClauses(normalized);

  let protocolo: string | null = null;
  let proximaAtualizacaoMin: number | null = null;
  let horarioAbsoluto: string | null = null;
  let blockerText: string | null = null;
  let pastActionText: string | null = null;
  let plannedActionText: string | null = null;
  let positiveAck = false;
  let hadNegatedProtocol = false;
  let hadNegatedSchedule = false;
  let hadNegatedAction = false;
  let isBareAckOnly = false;

  if (clauses.length === 1) {
    const low = clauses[0].toLowerCase();
    isBareAckOnly =
      /^(ok|okay|ciente|recebido|beleza|blz|certo|entendido|assumido|estou\s+vendo|vendo\s+aqui)[.!\s]*$/i.test(
        low,
      );
  }

  for (const clause of clauses) {
    const lower = clause.toLowerCase();
    const negated = isClauseNegated(lower);

    if (/\bsem\s+protocolo|\bn[aã]o\s+(?:tenho|possuo)\s+protocolo/i.test(lower)) {
      hadNegatedProtocol = true;
    }

    if (negated) {
      if (/\d{1,3}\s*(?:min|minutos?|m\b)|([01]?\d|2[0-3])\s*[h:]\s*([0-5]\d)\b/.test(lower)) {
        hadNegatedSchedule = true;
      }
      if (
        /\b(confirmei|confirmado|assumi|reconheci|acionei|vou|irei|retorno|atualizo|cobrei|liguei|abri)\b/i.test(
          lower,
        )
      ) {
        hadNegatedAction = true;
      }
      continue;
    }

    const p = extractProtocolFromClause(clause);
    if (p && !protocolo) protocolo = p;

    const mins = extractRelativeMinutesFromClause(lower);
    if (mins !== null && proximaAtualizacaoMin === null) proximaAtualizacaoMin = mins;

    const abs = extractAbsoluteTimeFromClause(lower);
    if (abs !== null && horarioAbsoluto === null) horarioAbsoluto = abs;

    const blockerMatch = lower.match(
      /\b(sem\s+acesso|fora\s+do\s+ar|n[aã]o\s+atende|cliente\s+n[aã]o\s+responde|bloqueado|aguardando\s+libera[cç][aã]o|sem\s+retorno\s+do\s+cliente|impedimento)\b/i,
    );
    if (blockerMatch && !blockerText) {
      blockerText = clause.slice(0, 140);
    }

    const pastMatch =
      /\b(j[aá]\s+(?:cobrei|acionei|liguei|abri|enviei|solicitei|verifiquei)|cobrei\s+a\s+operadora|acionei\s+a\s+operadora|liguei\s+(?:na|para)|estou\s+aguardando\s+t[eé]cnico|em\s+atendimento)\b/i.test(
        lower,
      );
    if (pastMatch && !pastActionText) {
      pastActionText = /cobr/i.test(lower)
        ? 'Cobrança à operadora relatada pelo analista'
        : /lig/i.test(lower)
          ? 'Contato telefônico com operadora relatado'
          : clause.slice(0, 120);
    }

    const plannedMatch =
      /\b(vou\s+(?:cobrar|acionar|ligar|abrir|verificar|atualizar)|irei|atualizo|retornarei|retorno)\b/i.test(
        lower,
      );
    if (plannedMatch && !plannedActionText) {
      plannedActionText = clause.slice(0, 120);
    }

    const ackKeyword =
      /\b(ok|okay|ciente|recebido|entendido|assumo|assumido|confirmado|confirmo)\b/i.test(lower);

    if (
      ackKeyword ||
      blockerMatch ||
      pastMatch ||
      plannedMatch ||
      Boolean(p) ||
      mins !== null ||
      abs !== null
    ) {
      positiveAck = true;
    }
  }

  let acaoTipo: LlmInterpretation['acao_tipo'] = 'nenhuma';
  let providenciaRelatada: string | null = null;
  let impedimento: string | null = null;
  const hasSchedule = Boolean(proximaAtualizacaoMin || horarioAbsoluto);

  if (blockerText) {
    acaoTipo = 'impedimento';
    impedimento = blockerText;
  } else if (pastActionText) {
    acaoTipo = 'passada';
    providenciaRelatada = pastActionText;
  } else if (plannedActionText || hasSchedule) {
    acaoTipo = 'planejada';
    providenciaRelatada = plannedActionText || normalized.slice(0, 120);
  }

  const precisaEsclarecimento =
    !positiveAck ||
    hadNegatedAction && !pastActionText && !plannedActionText && !hasSchedule && !protocolo ||
    isBareAckOnly ||
    (!protocolo && !hasSchedule && acaoTipo !== 'impedimento');

  return {
    interpretation: {
      reconheceu: positiveAck,
      acao_tipo: acaoTipo,
      providencia_relatada: providenciaRelatada,
      protocolo,
      proxima_atualizacao_em_minutos: proximaAtualizacaoMin,
      horario_absoluto_combinado: horarioAbsoluto,
      impedimento,
      precisa_esclarecimento: precisaEsclarecimento,
    },
    hadAnyAffirmativeClause: positiveAck,
    hadNegatedProtocol,
    hadNegatedSchedule,
    hadNegatedAction,
  };
}

/**
 * Deterministic Portuguese parser used as fallback when the local Ollama LLM
 * is unavailable or produces invalid/incomplete output.
 */
export function parsePortugueseReplyDeterministically(text: string): LlmInterpretation {
  return analyzePortugueseReplyDeterministically(text).interpretation;
}

/**
 * Semantic post-validation executed AFTER structural JSON Schema validation of LLM output.
 * Prevents hallucinated protocols, negated commitments treated as promises, or false confidence.
 */
export function reconcileLlmWithSourceText(
  llm: LlmInterpretation,
  sourceText: string,
): { reconciled: LlmInterpretation; adjustments: string[] } {
  const det = analyzePortugueseReplyDeterministically(sourceText);
  const adjusted: LlmInterpretation = { ...llm };
  const adjustments: string[] = [];
  const normalizedSource = sourceText.trim();
  const sourceLower = normalizedSource.toLowerCase();

  // 1. Validate protocol actually exists in source text, is not a stopword, and has digit(s)
  if (adjusted.protocolo) {
    const core = adjusted.protocolo.replace(/^#/, '').trim();
    const coreLower = core.toLowerCase();
    if (
      PROTOCOL_STOPWORDS.has(coreLower) ||
      !/\d/.test(core) ||
      !sourceLower.includes(coreLower) ||
      (det.hadNegatedProtocol && !det.interpretation.protocolo)
    ) {
      adjustments.push(
        `Protocolo "${adjusted.protocolo}" descartado na consistência pós-LLM (ausente/palavra comum/negado).`,
      );
      adjusted.protocolo = null;
      adjusted.precisa_esclarecimento = true;
    }
  }

  // 2. Validate relative minutes against negated schedules / hallucinated numbers
  if (adjusted.proxima_atualizacao_em_minutos !== null) {
    const hasNumberInText = /\d/.test(normalizedSource) || /\b(?:meia\s+hora|uma\s+hora)\b/i.test(sourceLower);
    if (!hasNumberInText || (det.hadNegatedSchedule && det.interpretation.proxima_atualizacao_em_minutos === null)) {
      adjustments.push(
        `Prazo relativo (${adjusted.proxima_atualizacao_em_minutos}m) descartado por ausência ou negação explícita no texto.`,
      );
      adjusted.proxima_atualizacao_em_minutos = null;
      adjusted.precisa_esclarecimento = true;
    }
  }

  // 3. Validate absolute clock time against source text & negations
  if (adjusted.horario_absoluto_combinado !== null) {
    const hasClockToken = /([01]?\d|2[0-3])\s*[h:]\s*([0-5]\d)\b/.test(sourceLower);
    if (!hasClockToken || (det.hadNegatedSchedule && det.interpretation.horario_absoluto_combinado === null)) {
      adjustments.push(
        `Horário absoluto (${adjusted.horario_absoluto_combinado}) descartado por ausência ou negação no texto.`,
      );
      adjusted.horario_absoluto_combinado = null;
      adjusted.precisa_esclarecimento = true;
    }
  }

  // 4. Reject false acknowledgement or planned action when text has pure negation
  if (!det.hadAnyAffirmativeClause && (adjusted.reconheceu || adjusted.acao_tipo !== 'nenhuma')) {
    adjustments.push(
      'Reconhecimento/ação da LLM revertido porque o texto original contém apenas negação ou ausência de evidência.',
    );
    adjusted.reconheceu = false;
    adjusted.acao_tipo = 'nenhuma';
    adjusted.providencia_relatada = null;
    adjusted.precisa_esclarecimento = true;
  }

  // 5. Enforce clarification whenever evidence or commitment is incomplete
  const hasSchedule = Boolean(
    adjusted.proxima_atualizacao_em_minutos !== null || adjusted.horario_absoluto_combinado,
  );
  if (
    !adjusted.reconheceu ||
    adjusted.acao_tipo === 'nenhuma' ||
    (!adjusted.protocolo && !hasSchedule && adjusted.acao_tipo !== 'impedimento')
  ) {
    adjusted.precisa_esclarecimento = true;
  }

  return { reconciled: adjusted, adjustments };
}
