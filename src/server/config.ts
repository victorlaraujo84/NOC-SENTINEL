import type { AppMode } from '../shared/contracts.ts';

export interface NocRuntimeConfig {
  mode: AppMode;
  port: number;
  databaseUrl: string | null;
  ollamaBaseUrl: string;
  ollamaModel: string;
  ollamaThink: boolean;
  llmContextTokens: number;
  llmMaxOutputTokens: number;
  llmTimeoutMs: number;
  llmQueueMaxPending: number;
  inboxLeaseSeconds: number;
  jiraBaseUrl: string | null;
  jiraEmail: string | null;
  jiraApiToken: string | null;
  chatwootBaseUrl: string | null;
  chatwootAccountId: string | null;
  chatwootApiToken: string | null;
  teamsAppId: string | null;
  teamsAppPassword: string | null;
  teamsTenantId: string | null;
  teamsChannelId: string | null;
  teamsBotServiceUrl: string;
  teamsWebhookSecret: string | null;
  n8nWebhookSecret: string | null;
}

function cleanEnv(name: string): string | null {
  const val = process.env[name]?.trim();
  return val ? val : null;
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = Number.parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

export function getRuntimeConfig(): NocRuntimeConfig {
  return {
    mode: 'real',
    port: intEnv('PORT', 3000, 1, 65535),
    databaseUrl: cleanEnv('DATABASE_URL'),
    ollamaBaseUrl: cleanEnv('OLLAMA_BASE_URL') || 'http://ollama:11434',
    ollamaModel: cleanEnv('OLLAMA_MODEL') || 'qwen3:1.7b',
    ollamaThink: (cleanEnv('OLLAMA_THINK') || 'false').toLowerCase() === 'true',
    llmContextTokens: intEnv('LLM_CONTEXT_TOKENS', 2048, 512, 8192),
    llmMaxOutputTokens: intEnv('LLM_MAX_TOKENS', 256, 64, 1024),
    llmTimeoutMs: intEnv('LLM_TIMEOUT_MS', 15000, 3000, 120000),
    llmQueueMaxPending: intEnv('LLM_QUEUE_MAX_PENDING', 50, 5, 500),
    inboxLeaseSeconds: intEnv('INBOX_LEASE_SECONDS', 60, 15, 600),
    jiraBaseUrl: cleanEnv('JIRA_BASE_URL'),
    jiraEmail: cleanEnv('JIRA_API_EMAIL'),
    jiraApiToken: cleanEnv('JIRA_API_TOKEN'),
    chatwootBaseUrl: cleanEnv('CHATWOOT_BASE_URL'),
    chatwootAccountId: cleanEnv('CHATWOOT_ACCOUNT_ID'),
    chatwootApiToken: cleanEnv('CHATWOOT_API_TOKEN'),
    teamsAppId: cleanEnv('TEAMS_APP_ID'),
    teamsAppPassword: cleanEnv('TEAMS_APP_PASSWORD'),
    teamsTenantId: cleanEnv('TEAMS_TENANT_ID'),
    teamsChannelId: cleanEnv('TEAMS_CHANNEL_ID'),
    teamsBotServiceUrl:
      cleanEnv('TEAMS_BOT_SERVICE_URL') || 'https://smba.trafficmanager.net/amer',
    teamsWebhookSecret: cleanEnv('TEAMS_WEBHOOK_SECRET'),
    n8nWebhookSecret: cleanEnv('N8N_WEBHOOK_SECRET'),
  };
}

export function validateDatabaseUrlFormat(url: string | null): { valid: boolean; reason?: string } {
  if (!url) {
    return { valid: false, reason: 'DATABASE_URL não configurada.' };
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return { valid: false, reason: 'DATABASE_URL deve usar protocolo postgres:// ou postgresql://.' };
    }
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') {
      return { valid: false, reason: 'DATABASE_URL incompleta (host ou nome do banco ausente).' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'DATABASE_URL em formato inválido.' };
  }
}
