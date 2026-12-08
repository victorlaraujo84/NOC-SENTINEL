import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createNocApp } from '../src/server/app.ts';
import { validateTeamsServiceUrl } from '../src/server/adapters/providers.ts';
import type { NocRuntimeConfig } from '../src/server/config.ts';
import { evaluateMessageCorrelation } from '../src/server/correlator.ts';
import {
  parsePortugueseReplyDeterministically,
  reconcileLlmWithSourceText,
} from '../src/server/fallbackParser.ts';
import { validateLlmInterpretationStrict } from '../src/server/llmQueue.ts';
import { UnconfiguredDbRepository } from '../src/server/repository.ts';
import { ControllableClock, resolveAbsoluteSaoPauloTimeToUtc } from '../src/shared/time.ts';
import { seedTestTicket, TestMemoryNocRepository } from './testRepo.ts';

function makeConfig(overrides: Partial<NocRuntimeConfig> = {}): NocRuntimeConfig {
  return {
    mode: 'real',
    port: 0,
    databaseUrl: null,
    ollamaBaseUrl: 'http://127.0.0.1:19999', // unreachable unless mocked
    ollamaModel: 'qwen3:1.7b',
    ollamaThink: false,
    llmContextTokens: 2048,
    llmMaxOutputTokens: 256,
    llmTimeoutMs: 500,
    llmQueueMaxPending: 20,
    inboxLeaseSeconds: 60,
    jiraBaseUrl: null,
    jiraEmail: null,
    jiraApiToken: null,
    chatwootBaseUrl: null,
    chatwootAccountId: null,
    chatwootApiToken: null,
    teamsAppId: null,
    teamsAppPassword: null,
    teamsTenantId: null,
    teamsChannelId: null,
    teamsBotServiceUrl: 'https://smba.trafficmanager.net/amer',
    teamsWebhookSecret: 'test-teams-secret',
    n8nWebhookSecret: 'test-n8n-secret',
    ...overrides,
  };
}

async function startTestServer(ctx: Awaited<ReturnType<typeof createNocApp>>) {
  const server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function makeTempPath(name: string): string {
  return path.join(os.tmpdir(), `noc-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
}

test('1. Clock & midnight rollover in America/Sao_Paulo', () => {
  const refUtc = new Date('2026-12-09T02:30:00.000Z');
  const nextMidnightTarget = resolveAbsoluteSaoPauloTimeToUtc(refUtc, 0, 15);
  assert.equal(nextMidnightTarget.toISOString(), '2026-12-09T03:15:00.000Z');

  const sameNightTarget = resolveAbsoluteSaoPauloTimeToUtc(refUtc, 23, 45);
  assert.equal(sameNightTarget.toISOString(), '2026-12-09T02:45:00.000Z');
});

test('2. Deterministic Portuguese fallback parser & post-LLM reconciliation handle negations, stopwords, and hallucinated protocols', () => {
  const noProto = parsePortugueseReplyDeterministically('Sem protocolo ainda');
  assert.equal(noProto.protocolo, null);
  assert.equal(noProto.precisa_esclarecimento, true);

  const negMin = parsePortugueseReplyDeterministically('Não retorno em 20 minutos');
  assert.equal(negMin.proxima_atualizacao_em_minutos, null);
  assert.equal(negMin.acao_tipo, 'nenhuma');

  const negAct = parsePortugueseReplyDeterministically('Não vou acionar agora');
  assert.equal(negAct.reconheceu, false);
  assert.equal(negAct.acao_tipo, 'nenhuma');

  const neg = parsePortugueseReplyDeterministically('Não confirmei o acionamento ainda');
  assert.equal(neg.reconheceu, false);
  assert.equal(neg.precisa_esclarecimento, true);

  const abs = parsePortugueseReplyDeterministically('Atualizo às 23h45 após retorno');
  assert.equal(abs.horario_absoluto_combinado, '23:45');
  assert.equal(abs.proxima_atualizacao_em_minutos, null);
  assert.equal(abs.acao_tipo, 'planejada');

  const past = parsePortugueseReplyDeterministically('Já cobrei a operadora');
  assert.equal(past.reconheceu, true);
  assert.equal(past.acao_tipo, 'passada');
  assert.equal(past.protocolo, null);
  assert.equal(past.precisa_esclarecimento, true);

  const okOnly = parsePortugueseReplyDeterministically('Ok');
  assert.equal(okOnly.reconheceu, true);
  assert.equal(okOnly.acao_tipo, 'nenhuma');
  assert.equal(okOnly.precisa_esclarecimento, true);

  const hallucinated = reconcileLlmWithSourceText(
    {
      reconheceu: true,
      acao_tipo: 'planejada',
      providencia_relatada: 'Retorna em 20 minutos',
      protocolo: 'NOC-4821',
      proxima_atualizacao_em_minutos: 20,
      horario_absoluto_combinado: null,
      impedimento: null,
      precisa_esclarecimento: false,
    },
    'Sem protocolo ainda, não retorno em 20 minutos',
  );
  assert.equal(hallucinated.reconciled.protocolo, null);
  assert.equal(hallucinated.reconciled.proxima_atualizacao_em_minutos, null);
  assert.equal(hallucinated.reconciled.precisa_esclarecimento, true);
  assert.ok(hallucinated.adjustments.length >= 2);
});

test('3. Strict LLM schema validation rejects partial JSON', () => {
  const partial = validateLlmInterpretationStrict({
    reconheceu: true,
    precisa_esclarecimento: true,
  });
  assert.equal(partial.valid, false);

  const full = validateLlmInterpretationStrict({
    reconheceu: true,
    acao_tipo: 'planejada',
    providencia_relatada: 'Contato realizado com operadora',
    protocolo: '#OP-9912',
    proxima_atualizacao_em_minutos: 20,
    horario_absoluto_combinado: null,
    impedimento: null,
    precisa_esclarecimento: false,
  });
  assert.equal(full.valid, true);
  assert.equal(full.value?.protocolo, '#OP-9912');
});

test('4. Chatwoot 5-level correlation isolates ambiguous matches for human validation', async () => {
  const tmp = makeTempPath('corr');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();
  await seedTestTicket(repo, {
    key: 'INC-1001',
    analistaResponsavel: 'Analista Um',
    operadora: 'Operadora Alpha',
    circuito: 'CIR-ALPHA-01',
  });
  const snap = await repo.getSnapshot();

  // Level 2: Explicit Jira key -> confirmed
  const explicit = evaluateMessageCorrelation({
    msg: {
      accountId: '1',
      conversationId: 'CW-99999',
      messageId: 'm-1',
      author: 'Operadora Alpha',
      text: 'Atualização referente ao INC-1001: técnico em deslocamento.',
      createdAtUtc: '2026-12-09T08:00:00.000Z',
    },
    chamados: snap.chamados,
    existingCorrelations: snap.correlacoes,
  });
  assert.equal(explicit.ambiguous, false);
  assert.equal(explicit.correlation.chamadoKey, 'INC-1001');
  assert.equal(explicit.correlation.metodoAssociacao, 'chave_jira_explicita');

  // Level 5: Unlinked generic message -> pending human confirmation, no ticket linked
  const ambiguous = evaluateMessageCorrelation({
    msg: {
      accountId: '1',
      conversationId: 'CW-99999',
      messageId: 'm-2',
      author: 'Operadora',
      text: 'Equipe ainda em análise no backbone.',
      createdAtUtc: '2026-12-09T08:02:00.000Z',
    },
    chamados: snap.chamados,
    existingCorrelations: snap.correlacoes,
  });
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.correlation.estadoConfirmacao, 'pendente_confirmacao');
  assert.equal(ambiguous.correlation.chamadoKey, null);

  fs.rmSync(tmp, { force: true });
});

test('5. Deduplication lifecycle blocks active/completed duplicates and retries failed events', async () => {
  const tmp = makeTempPath('dedup');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();

  const key = 'teams:msg-dedup-1';
  const b1 = await repo.beginDedupEvent(key, 'teams');
  assert.equal(b1.allowed, true);

  const b2 = await repo.beginDedupEvent(key, 'teams');
  assert.equal(b2.allowed, false);
  assert.equal(b2.existingStatus, 'processing');

  await repo.failDedupEvent(key, 'Erro transitório');
  const b3 = await repo.beginDedupEvent(key, 'teams');
  assert.equal(b3.allowed, true);

  await repo.completeDedupEvent(key);
  const b4 = await repo.beginDedupEvent(key, 'teams');
  assert.equal(b4.allowed, false);
  assert.equal(b4.existingStatus, 'completed');

  fs.rmSync(tmp, { force: true });
});

test('6. Empty baseline without demo data: rejects missing DATABASE_URL, removes simulation endpoints, enforces RBAC & webhook auth', async () => {
  await assert.rejects(
    () =>
      createNocApp({
        cfg: makeConfig({ databaseUrl: null }),
      }),
    /DATABASE_URL/,
  );

  // UnconfiguredDbRepository starts completely empty with zero simulated tickets
  const unconfigured = new UnconfiguredDbRepository('Sem Postgres');
  assert.equal(await unconfigured.ping(), false);
  const emptySnap = await unconfigured.getSnapshot();
  assert.equal(emptySnap.chamados.length, 0);
  assert.equal(emptySnap.alertas.length, 0);
  assert.equal(emptySnap.escala.length, 0);

  const tmp = makeTempPath('real-guard');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();

  const anaPassword = 'AnalystPassword123!';
  await repo.createUser({
    nome: 'Coordenador Teste',
    email: 'coord@noc.local',
    password: 'SuperSecurePassword123!',
    role: 'coordenador',
    canalTeams: 'Canal #coord',
    teamsUserId: 'aad-coord-test',
  });
  await repo.createUser({
    nome: 'Analista B',
    email: 'analista.b@noc.local',
    password: anaPassword,
    role: 'analista',
    canalTeams: 'Canal #turno',
    teamsUserId: 'aad-ana-b',
  });
  await seedTestTicket(repo, {
    key: 'INC-2002',
    analistaResponsavel: 'Analista A',
  });

  const ctx = await createNocApp({
    cfg: makeConfig(),
    repo,
    clock: new ControllableClock('2026-12-09T08:04:00.000Z'),
  });
  const srv = await startTestServer(ctx);

  try {
    // Removed demo/simulation routes must return 404
    const switchRes = await fetch(`${srv.baseUrl}/api/session/switch-role`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'coordenador' }),
    });
    assert.equal(switchRes.status, 404);

    // Real login succeeds for Analista B
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'analista.b@noc.local', password: anaPassword }),
    });
    assert.equal(loginRes.status, 200);
    const sessionB = (await loginRes.json()) as { token: string; role: string };
    assert.equal(sessionB.role, 'analista');

    const scenRes = await fetch(`${srv.baseUrl}/api/scenarios/any`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionB.token}` },
    });
    assert.equal(scenRes.status, 404);

    const dupSimRes = await fetch(`${srv.baseUrl}/api/simulations/duplicate-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionB.token}` },
    });
    assert.equal(dupSimRes.status, 404);

    // Analista B cannot edit rules (Coordenador only -> 403)
    const ruleRes = await fetch(`${srv.baseUrl}/api/rules`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionB.token}`,
      },
      body: JSON.stringify({ nome: 'Teste', condicaoDeteccao: 'Teste' }),
    });
    assert.equal(ruleRes.status, 403);

    // Resource-level authorization: Analista B cannot act on INC-2002 assigned to Analista A
    const actRes = await fetch(`${srv.baseUrl}/api/tickets/INC-2002/actions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionB.token}`,
      },
      body: JSON.stringify({ action: 'reconhecer' }),
    });
    assert.equal(actRes.status, 403);

    // Teams webhook rejects missing secret -> 401
    const whUnauth = await fetch(`${srv.baseUrl}/api/webhooks/teams-reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'tw-1', text: 'Ok', from: { aadObjectId: 'aad-ana-b' } }),
    });
    assert.equal(whUnauth.status, 401);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { force: true });
  }
});

test('7. End-to-end operational flow: "Ok" ack, reported vs verified protocol, separate Jira closure, version conflict, delayed reply & persistence recovery', async () => {
  const tmp = makeTempPath('e2e');
  const clock = new ControllableClock('2026-12-09T08:04:00.000Z');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();

  const anaPassword = 'AnalystPassword123!';
  await repo.createUser({
    nome: 'Analista Um',
    email: 'ana1@noc.local',
    password: anaPassword,
    role: 'analista',
    canalTeams: 'Canal #turno',
    teamsUserId: 'aad-ana-1',
  });
  await seedTestTicket(repo, {
    key: 'INC-3001',
    analistaResponsavel: 'Analista Um',
  });

  const ctx = await createNocApp({
    cfg: makeConfig(),
    repo,
    clock,
  });
  const srv = await startTestServer(ctx);

  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ana1@noc.local', password: anaPassword }),
    });
    assert.equal(loginRes.status, 200);
    const session = (await loginRes.json()) as { token: string };

    // A. "Ok" reply on INC-3001 (via LLM fallback since Ollama URL is unreachable)
    const replyOk = await fetch(`${srv.baseUrl}/api/webhooks/teams-reply?wait=true`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-teams-webhook-secret': 'test-teams-secret',
      },
      body: JSON.stringify({
        chamadoKey: 'INC-3001',
        messageId: 'teams-msg-ok-1',
        from: { aadObjectId: 'aad-ana-1' },
        text: 'Ok',
      }),
    });
    assert.equal(replyOk.status, 200);
    const okData = (await replyOk.json()) as {
      llmOutcome: { resultadoLlm: unknown; resultadoFallback: { reconheceu: boolean }; erroInterpretacao: string };
      item: {
        acionamento: { estado: string; version: number };
        chamado: { evidenciaVerificada: boolean };
      };
    };
    assert.equal(okData.item.acionamento.estado, 'Reconhecido');
    assert.equal(okData.item.chamado.evidenciaVerificada, false);
    assert.equal(okData.llmOutcome.resultadoLlm, null);
    assert.equal(okData.llmOutcome.resultadoFallback.reconheceu, true);
    assert.ok(okData.llmOutcome.erroInterpretacao.length > 0);

    // B. Advance clock 30 min -> monitor engine detects overdue Reconhecido treatment deadline!
    clock.advanceMinutes(30);
    const monRes = await ctx.engine.runMonitorCycle('test-worker');
    assert.equal(monRes.acquired, true);
    assert.ok(monRes.overdueKeys.includes('INC-3001'));

    // C. Attempt to resolve INC-3001 WITHOUT verified evidence -> rejected 400!
    const resolveNoEv = await fetch(`${srv.baseUrl}/api/tickets/INC-3001/actions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        action: 'resolver',
        nota: 'Já acionei a operadora',
      }),
    });
    assert.equal(resolveNoEv.status, 400);

    // D. Version conflict check (stale expectedVersion: 1) -> 409 Conflict!
    const conflictRes = await fetch(`${srv.baseUrl}/api/tickets/INC-3001/actions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        action: 'escalar',
        expectedVersion: 1,
      }),
    });
    assert.equal(conflictRes.status, 409);

    // E. Resolve with explicit origin + reference -> resolves QA alert & Teams outreach ONLY (Jira incident stays open)
    const resolveOk = await fetch(`${srv.baseUrl}/api/tickets/INC-3001/actions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        action: 'resolver',
        protocolo: '#OP-778899',
        evidenciaOrigem: 'chatwoot',
        evidenciaReferencia: 'CW-10482/msg-912',
        nota: 'Protocolo confirmado no Chatwoot com SLA em curso.',
      }),
    });
    assert.equal(resolveOk.status, 200);
    const resolvedJson = (await resolveOk.json()) as {
      item: {
        chamado: {
          evidenciaVerificada: boolean;
          protocoloVerificado: string;
          incidenteJiraEncerrado: boolean;
        };
        alerta: { status: string };
        acionamento: { estado: string };
      };
    };
    assert.equal(resolvedJson.item.chamado.evidenciaVerificada, true);
    assert.equal(resolvedJson.item.chamado.protocoloVerificado, '#OP-778899');
    assert.equal(resolvedJson.item.chamado.incidenteJiraEncerrado, false);
    assert.equal(resolvedJson.item.alerta.status, 'resolvido');
    assert.equal(resolvedJson.item.acionamento.estado, 'Resolvido');

    // F. Delayed Teams message arrives after resolution -> rejected 409!
    const delayedRes = await fetch(`${srv.baseUrl}/api/webhooks/teams-reply?wait=true`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-teams-webhook-secret': 'test-teams-secret',
      },
      body: JSON.stringify({
        chamadoKey: 'INC-3001',
        messageId: 'teams-msg-late-9',
        from: { aadObjectId: 'aad-ana-1' },
        text: 'Vou atualizar em 15 min',
      }),
    });
    assert.equal(delayedRes.status, 409);

    // G. Persistence recovery check across repository restart
    const repoReloaded = new TestMemoryNocRepository(tmp);
    await repoReloaded.initialize();
    const reloadedSnap = await repoReloaded.getSnapshot();
    const chReloaded = reloadedSnap.chamados.find((c) => c.key === 'INC-3001');
    assert.equal(chReloaded?.protocoloVerificado, '#OP-778899');
    assert.equal(chReloaded?.evidenciaVerificada, true);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { force: true });
  }
});

test('8. Outbox marks timeout as resultado_desconhecido and prevents blind duplicate resend', async () => {
  const tmp = makeTempPath('outbox-timeout');
  const clock = new ControllableClock('2026-12-09T08:04:00.000Z');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();
  await seedTestTicket(repo, {
    key: 'INC-4001',
    analistaResponsavel: 'Analista Um',
  });

  const ctx = await createNocApp({
    cfg: makeConfig({
      teamsAppId: 'app-id',
      teamsAppPassword: 'app-password',
      teamsTenantId: 'tenant-id',
      teamsChannelId: 'channel-id',
    }),
    repo,
    clock,
  });

  const originalFetch = globalThis.fetch;
  let botSendCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('login.microsoftonline.com')) {
      return new Response(JSON.stringify({ access_token: 'mock-token' }), { status: 200 });
    }
    if (url.includes('/conversations/')) {
      botSendCalls += 1;
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'AbortError';
      throw err;
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;

  try {
    const res = await ctx.engine.executeTicketAction({
      key: 'INC-4001',
      action: 'escalar',
      actor: 'Coord Teste',
      role: 'coordenador',
      nota: 'Timeout test',
    });
    assert.equal(res.ok, true);
    assert.equal(botSendCalls, 1);

    const snap = await repo.getSnapshot();
    const escOutbox = snap.outbox.find((o) => o.operacao === 'escalonamento_nivel_2');
    assert.equal(escOutbox?.estado, 'resultado_desconhecido');

    const secondBatch = await ctx.outboxWorker.processPendingBatch(clock.now().toISOString());
    assert.equal(secondBatch.processed, 0);
    assert.equal(botSendCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmp, { force: true });
  }
});

test('9. Durable inbox startup recovery, crash before commit idempotency, and queue overflow promotion', async () => {
  const tmp = makeTempPath('durable-recovery');
  const clock = new ControllableClock('2026-12-09T08:04:00.000Z');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();

  const { acionamento: ac1 } = await seedTestTicket(repo, { key: 'INC-5001', analistaResponsavel: 'Analista 1' });
  const { acionamento: ac2 } = await seedTestTicket(repo, { key: 'INC-5002', analistaResponsavel: 'Analista 2' });
  const { acionamento: ac3 } = await seedTestTicket(repo, { key: 'INC-5003', analistaResponsavel: 'Analista 1' });

  // Part A: Seed an unstarted pending job
  const createdA = await repo.createInboxAndLlmJob({
    dedupKey: 'teams:recover-pending-1',
    origem: 'teams',
    inbox: {
      id: 'inbox-recover-1',
      dedupKey: 'teams:recover-pending-1',
      origem: 'teams',
      chamadoId: ac1.chamadoId,
      chamadoKey: 'INC-5001',
      acionamentoId: ac1.id,
      teamsConversationId: ac1.teamsConversationId,
      teamsReplyToId: ac1.teamsMessageId,
      externalMessageId: 'recover-pending-1',
      senderName: 'Analista 1',
      senderExternalId: 'teams-aad-1',
      rawPayload: {
        messageId: 'recover-pending-1',
        text: 'Protocolo #OP-88101 aberto, retorno em 30 min',
      },
      contextSnapshot: {
        promptText: 'Chamado INC-5001',
        promptVersao: 'teams-extract-v2',
        schemaVersao: '1.1.0',
      },
      estado: 'aguardando_inferencia',
      llmJobId: 'job-recover-1',
      recebidoEmIso: clock.now().toISOString(),
    },
    llmJob: {
      id: 'job-recover-1',
      inboxEventId: 'inbox-recover-1',
      taskType: 'teams_reply',
      chamadoKey: 'INC-5001',
      acionamentoId: ac1.id,
      autor: 'Analista 1',
      mensagem: 'Protocolo #OP-88101 aberto, retorno em 30 min',
      contextoPrompt: 'Chamado INC-5001',
      promptVersao: 'teams-extract-v2',
      schemaVersao: '1.1.0',
      modeloConfig: { model: 'qwen3:1.7b' },
      criadoEmIso: clock.now().toISOString(),
    },
  });
  assert.ok(createdA.llmJob);

  // Part B: Seed an inbox event whose LLM inference already finished before a simulated crash prior to ticket commit
  const createdB = await repo.createInboxAndLlmJob({
    dedupKey: 'teams:crash-before-commit-2',
    origem: 'teams',
    inbox: {
      id: 'inbox-crash-2',
      dedupKey: 'teams:crash-before-commit-2',
      origem: 'teams',
      chamadoId: ac2.chamadoId,
      chamadoKey: 'INC-5002',
      acionamentoId: ac2.id,
      teamsConversationId: ac2.teamsConversationId,
      teamsReplyToId: ac2.teamsMessageId,
      externalMessageId: 'crash-before-commit-2',
      senderName: 'Analista 2',
      senderExternalId: 'teams-aad-2',
      rawPayload: {
        messageId: 'crash-before-commit-2',
        text: 'Protocolo #OP-223344 confirmado, retorno em 45 min',
      },
      contextSnapshot: {
        promptText: 'Chamado INC-5002',
        promptVersao: 'teams-extract-v2',
        schemaVersao: '1.1.0',
      },
      estado: 'aguardando_inferencia',
      llmJobId: 'job-crash-2',
      recebidoEmIso: clock.now().toISOString(),
    },
    llmJob: {
      id: 'job-crash-2',
      inboxEventId: 'inbox-crash-2',
      taskType: 'teams_reply',
      chamadoKey: 'INC-5002',
      acionamentoId: ac2.id,
      autor: 'Analista 2',
      mensagem: 'Protocolo #OP-223344 confirmado, retorno em 45 min',
      contextoPrompt: 'Chamado INC-5002',
      promptVersao: 'teams-extract-v2',
      schemaVersao: '1.1.0',
      modeloConfig: { model: 'qwen3:1.7b' },
      criadoEmIso: clock.now().toISOString(),
    },
  });
  assert.ok(createdB.llmJob);
  await repo.finishLlmJob('job-crash-2', {
    status: 'completed',
    resultadoLlm: {
      reconheceu: true,
      acao_tipo: 'planejada',
      providencia_relatada: 'Acionamento confirmado com operadora',
      protocolo: '#OP-223344',
      proxima_atualizacao_em_minutos: 45,
      horario_absoluto_combinado: null,
      impedimento: null,
      precisa_esclarecimento: false,
    },
    resultadoFallback: null,
    erro: null,
    doneReason: 'stop',
    evalCount: 42,
    promptEvalCount: 110,
    filaEsperaMs: 12,
    inferenciaMs: 140,
    latenciaMs: 152,
  });
  await repo.markInboxInferenceCompleted('inbox-crash-2', 'job-crash-2');

  const originalFetch = globalThis.fetch;
  let chatCalls = 0;
  let sawSchemaFormat = false;
  let sawThinkFalse = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('http://ollama.mock.local:11434')) {
      return originalFetch(input, init);
    }
    if (url.endsWith('/api/tags')) {
      return new Response(
        JSON.stringify({ models: [{ name: 'qwen3:1.7b' }] }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/chat')) {
      chatCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as {
        think?: boolean;
        format?: { type?: string };
      };
      if (body.think === false) sawThinkFalse = true;
      if (body.format?.type === 'object') sawSchemaFormat = true;
      return new Response(
        JSON.stringify({
          done_reason: 'stop',
          eval_count: 55,
          prompt_eval_count: 140,
          message: {
            content: JSON.stringify({
              reconheceu: true,
              acao_tipo: 'planejada',
              providencia_relatada: 'Protocolo registrado com operadora',
              protocolo: '#OP-88101',
              proxima_atualizacao_em_minutos: 30,
              horario_absoluto_combinado: null,
              impedimento: null,
              precisa_esclarecimento: false,
            }),
          },
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected Ollama fetch in recovery test: ${url}`);
  }) as typeof fetch;

  try {
    const ctx = await createNocApp({
      cfg: makeConfig({
        ollamaBaseUrl: 'http://ollama.mock.local:11434',
        llmQueueMaxPending: 2,
      }),
      repo,
      clock,
    });

    for (let i = 0; i < 40; i += 1) {
      const evA = await repo.getInboxEventById('inbox-recover-1');
      const evB = await repo.getInboxEventById('inbox-crash-2');
      if (evA?.estado === 'aplicado' && evB?.estado === 'aplicado') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const evA = await repo.getInboxEventById('inbox-recover-1');
    const evB = await repo.getInboxEventById('inbox-crash-2');
    assert.equal(evA?.estado, 'aplicado');
    assert.equal(evB?.estado, 'aplicado');
    assert.equal(chatCalls, 1);
    assert.equal(sawSchemaFormat, true);
    assert.equal(sawThinkFalse, true);

    const snap = await repo.getSnapshot();
    assert.equal(snap.chamados.find((c) => c.key === 'INC-5001')?.protocoloRelatado, '#OP-88101');
    assert.equal(snap.chamados.find((c) => c.key === 'INC-5002')?.protocoloRelatado, '#OP-223344');

    // Part C: Full-queue persistence -> create 2 pending jobs to saturate maxPending=2, then submit a 3rd async webhook
    for (let i = 1; i <= 2; i += 1) {
      await repo.createInboxAndLlmJob({
        dedupKey: `teams:fill-${i}`,
        origem: 'teams',
        inbox: {
          id: `inbox-fill-${i}`,
          dedupKey: `teams:fill-${i}`,
          origem: 'teams',
          chamadoId: ac3.chamadoId,
          chamadoKey: 'INC-5003',
          acionamentoId: ac3.id,
          teamsConversationId: ac3.teamsConversationId,
          teamsReplyToId: ac3.teamsMessageId,
          externalMessageId: `fill-${i}`,
          senderName: 'Analista 1',
          senderExternalId: 'teams-aad-1',
          rawPayload: { messageId: `fill-${i}`, text: 'Ok' },
          contextSnapshot: {
            promptText: 'Chamado INC-5003',
            promptVersao: 'teams-extract-v2',
            schemaVersao: '1.1.0',
          },
          estado: 'aguardando_inferencia',
          llmJobId: `job-fill-${i}`,
          recebidoEmIso: clock.now().toISOString(),
        },
        llmJob: {
          id: `job-fill-${i}`,
          inboxEventId: `inbox-fill-${i}`,
          taskType: 'teams_reply',
          chamadoKey: 'INC-5003',
          acionamentoId: ac3.id,
          autor: 'Analista 1',
          mensagem: 'Ok',
          contextoPrompt: 'Chamado INC-5003',
          promptVersao: 'teams-extract-v2',
          schemaVersao: '1.1.0',
          modeloConfig: { model: 'qwen3:1.7b' },
          criadoEmIso: clock.now().toISOString(),
        },
      });
    }

    const overflowRes = await ctx.engine.processTeamsReply({
      chamadoKeyHint: 'INC-5003',
      messageId: 'overflow-msg-99',
      verifiedSenderName: 'Analista 1',
      senderExternalId: 'teams-aad-1',
      text: 'Atualizo em 20 minutos após retorno',
      waitForResult: false,
    });
    assert.equal(overflowRes.status, 202);
    assert.equal(overflowRes.deferred, true);
    assert.ok(overflowRes.inboxEventId);

    const deferredInbox = await repo.getInboxEventById(overflowRes.inboxEventId!);
    assert.equal(deferredInbox?.estado, 'recebido');

    ctx.llmQueue.nudge();
    for (let i = 0; i < 60; i += 1) {
      const st = await repo.getInboxEventById(overflowRes.inboxEventId!);
      if (st?.estado === 'aplicado') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const finalOverflow = await repo.getInboxEventById(overflowRes.inboxEventId!);
    assert.equal(finalOverflow?.estado, 'aplicado');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmp, { force: true });
  }
});

test('10. Empty-DB n8n ingest creates alert/outbox, real Teams auth enforces teams_user_id & 202 async, Ollama 400 think fallback + probe, Chatwoot QA, and Teams URL allowlist', async () => {
  assert.equal(validateTeamsServiceUrl('https://smba.trafficmanager.net/amer/'), 'https://smba.trafficmanager.net/amer');
  assert.equal(validateTeamsServiceUrl('http://smba.trafficmanager.net/amer'), null);
  assert.equal(validateTeamsServiceUrl('https://evil.example.com/v3'), null);

  const tmp = makeTempPath('p1-e2e');
  const clock = new ControllableClock('2026-12-09T08:04:00.000Z');
  const repo = new TestMemoryNocRepository(tmp);
  await repo.initialize();

  const coordPassword = 'SuperSecurePassword123!';
  await repo.createUser({
    nome: 'Coordenador Local',
    email: 'coord@noc.local',
    password: coordPassword,
    role: 'coordenador',
    canalTeams: 'Canal #coord',
    teamsUserId: 'aad-coord-1',
  });
  await repo.createUser({
    nome: 'Analista Plantao',
    email: 'ana@noc.local',
    password: coordPassword,
    role: 'analista',
    canalTeams: 'Canal #turno',
    teamsUserId: 'aad-ana-1',
  });

  const originalFetch = globalThis.fetch;
  let chatAttempt = 0;
  let sawRetryWithoutThink = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('http://ollama.mock.local:11434')) {
      return originalFetch(input, init);
    }
    if (url.endsWith('/api/tags')) {
      return new Response(
        JSON.stringify({ models: [{ name: 'qwen3:1.7b' }] }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/chat')) {
      chatAttempt += 1;
      const body = JSON.parse(String(init?.body || '{}')) as {
        think?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      if (chatAttempt === 1 && body.think === false) {
        return new Response(JSON.stringify({ error: 'unknown parameter think' }), { status: 400 });
      }
      if (body.think === undefined) {
        sawRetryWithoutThink = true;
      }
      const sys = body.messages?.[0]?.content || '';
      if (sys.includes('operadoras de telecom no Chatwoot')) {
        return new Response(
          JSON.stringify({
            done_reason: 'stop',
            eval_count: 35,
            message: {
              content: JSON.stringify({
                protocolo: '#OP-770011',
                previsao_retorno_min: 30,
                horario_absoluto: null,
                impedimento: null,
                ultima_acao_operadora: 'Técnico em campo',
              }),
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          done_reason: 'stop',
          eval_count: 40,
          prompt_eval_count: 100,
          message: {
            content: JSON.stringify({
              reconheceu: true,
              acao_tipo: 'passada',
              providencia_relatada: 'Cobrei operadora e abri chamado',
              protocolo: null,
              proxima_atualizacao_em_minutos: null,
              horario_absoluto_combinado: null,
              impedimento: null,
              precisa_esclarecimento: false,
            }),
          },
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected Ollama fetch in test 10: ${url}`);
  }) as typeof fetch;

  const ctx = await createNocApp({
    cfg: makeConfig({
      ollamaBaseUrl: 'http://ollama.mock.local:11434',
      ollamaThink: false,
    }),
    repo,
    clock,
  });

  const srv = await startTestServer(ctx);
  try {
    // Confirm DB starts completely empty of tickets
    const initialSnap = await repo.getSnapshot();
    assert.equal(initialSnap.chamados.length, 0);

    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'coord@noc.local', password: coordPassword }),
    });
    const session = (await loginRes.json()) as { token: string };

    // A. n8n ingest on empty DB inserts ticket AND creates active alert + Teams outbox immediately
    const ingestRes = await fetch(`${srv.baseUrl}/api/integrations/n8n/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-n8n-webhook-secret': 'test-n8n-secret',
      },
      body: JSON.stringify({
        eventId: 'evt-jira-9100-1',
        source: 'jira',
        chamado: {
          key: 'INC-9100',
          titulo: 'Queda link dedicado',
          cliente: 'Cliente Norte',
          circuito: 'CIR-900',
          operadora: 'Operadora X',
          prioridade: 'Crítico',
          analistaResponsavel: null,
          chatwootConversationId: 'CW-9100',
        },
      }),
    });
    assert.equal(ingestRes.status, 201);
    const ingestJson = (await ingestRes.json()) as {
      createdTicket: boolean;
      createdAlert: boolean;
    };
    assert.equal(ingestJson.createdTicket, true);
    assert.equal(ingestJson.createdAlert, true);
    const afterIngestSnap = await repo.getSnapshot();
    assert.ok(afterIngestSnap.outbox.some((o) => o.chamadoKey === 'INC-9100'));

    // B. Teams webhook rejects missing or unknown teams_user_id with 403
    const missingTeamsId = await fetch(`${srv.baseUrl}/api/webhooks/teams-reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-teams-webhook-secret': 'test-teams-secret',
      },
      body: JSON.stringify({
        chamadoKey: 'INC-9100',
        messageId: 'tw-no-id',
        author: 'Analista Plantao',
        text: 'Ok',
      }),
    });
    assert.equal(missingTeamsId.status, 403);

    const unknownTeamsId = await fetch(`${srv.baseUrl}/api/webhooks/teams-reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-teams-webhook-secret': 'test-teams-secret',
      },
      body: JSON.stringify({
        chamadoKey: 'INC-9100',
        messageId: 'tw-bad-id',
        from: { aadObjectId: 'unknown-user-xyz' },
        text: 'Ok',
      }),
    });
    assert.equal(unknownTeamsId.status, 403);

    // C. Teams webhook with mapped teams_user_id returns HTTP 202 Accepted asynchronously
    const validAsync = await fetch(`${srv.baseUrl}/api/webhooks/teams-reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-teams-webhook-secret': 'test-teams-secret',
      },
      body: JSON.stringify({
        chamadoKey: 'INC-9100',
        messageId: 'tw-async-ok-1',
        from: { aadObjectId: 'aad-ana-1' },
        text: 'Já cobrei a operadora, em análise',
      }),
    });
    assert.equal(validAsync.status, 202);
    const asyncData = (await validAsync.json()) as {
      accepted: boolean;
      inboxEventId: string;
      statusUrl: string;
    };
    assert.equal(asyncData.accepted, true);
    assert.ok(asyncData.statusUrl.startsWith('/api/inbox/'));

    let inboxStatus = '';
    for (let i = 0; i < 40; i += 1) {
      const poll = await fetch(`${srv.baseUrl}${asyncData.statusUrl}`, {
        headers: { Authorization: `Bearer ${session.token}` },
      });
      const pollJson = (await poll.json()) as { estado: string };
      inboxStatus = pollJson.estado;
      if (inboxStatus === 'aplicado') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(inboxStatus, 'aplicado');
    assert.equal(sawRetryWithoutThink, true);

    // D. Confirmed Chatwoot message updates protocoloRelatado via focused QA extraction while evidenciaVerificada remains false
    const cwRes = await fetch(`${srv.baseUrl}/api/webhooks/chatwoot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-n8n-webhook-secret': 'test-n8n-secret',
      },
      body: JSON.stringify({
        accountId: '1',
        conversationId: 'CW-9100',
        messageId: 'cw-msg-qa-1',
        author: 'Operadora X',
        text: 'INC-9100: Protocolo #OP-770011 aberto, técnico a caminho.',
      }),
    });
    assert.equal(cwRes.status, 200);
    const afterCwSnap = await repo.getSnapshot();
    const ticket9100 = afterCwSnap.chamados.find((c) => c.key === 'INC-9100');
    assert.equal(ticket9100?.protocoloRelatado, '#OP-770011');
    assert.equal(ticket9100?.evidenciaVerificada, false);

    // E. Ollama diagnostic probe + global telemetry fields
    const probeRes = await fetch(`${srv.baseUrl}/api/integrations/ollama/probe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as {
      diagnostic: { reachable: boolean; modelPresent: boolean; schemaValid: boolean; doneReason: string };
      telemetry: {
        thinkDesabilitado: boolean;
        modeloPresenteNoOllama: boolean;
        p50LatenciaMs: number | null;
        p95LatenciaMs: number | null;
      };
    };
    assert.equal(probeJson.diagnostic.reachable, true);
    assert.equal(probeJson.diagnostic.modelPresent, true);
    assert.equal(probeJson.diagnostic.schemaValid, true);
    assert.equal(probeJson.diagnostic.doneReason, 'stop');
    assert.equal(probeJson.telemetry.thinkDesabilitado, true);
    assert.equal(probeJson.telemetry.modeloPresenteNoOllama, true);
    assert.ok(probeJson.telemetry.p50LatenciaMs !== null);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
    fs.rmSync(tmp, { force: true });
  }
});
