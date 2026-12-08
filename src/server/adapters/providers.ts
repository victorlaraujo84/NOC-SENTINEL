import type {
  ExternalDeliveryState,
  ServiceReadinessState,
} from '../../shared/contracts.ts';
import type { NocRuntimeConfig } from '../config.ts';

export interface ExternalDispatchResult {
  deliveryState: ExternalDeliveryState;
  externalId: string | null;
  error: string | null;
}

export interface JiraIssueSnapshot {
  key: string;
  titulo: string;
  prioridade: 'Crítico' | 'Atenção' | 'Normal';
  analistaResponsavel: string | null;
  cliente: string;
  circuito: string;
  operadora: string;
  protocoloJira: string | null;
  aberturaEmIso: string;
  ultimaAtualizacaoIso: string;
  incidenteEncerrado: boolean;
  jiraUrl: string;
}

export interface JiraSyncResult {
  ok: boolean;
  state: ServiceReadinessState;
  issues: JiraIssueSnapshot[];
  error: string | null;
}

// === JIRA ADAPTER ===
export class JiraAdapter {
  private readonly cfg: NocRuntimeConfig;

  constructor(cfg: NocRuntimeConfig) {
    this.cfg = cfg;
  }

  isConfigured(): boolean {
    return Boolean(this.cfg.jiraBaseUrl && this.cfg.jiraEmail && this.cfg.jiraApiToken);
  }

  async checkHealth(): Promise<{ state: ServiceReadinessState; error: string | null }> {
    if (!this.isConfigured()) {
      return {
        state: 'nao_configurado',
        error: 'Credenciais JIRA_BASE_URL / JIRA_API_EMAIL / JIRA_API_TOKEN ausentes.',
      };
    }
    try {
      const auth = Buffer.from(`${this.cfg.jiraEmail}:${this.cfg.jiraApiToken}`).toString('base64');
      const res = await fetch(`${this.cfg.jiraBaseUrl!.replace(/\/$/, '')}/rest/api/3/myself`, {
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        return { state: 'indisponivel', error: `Jira HTTP ${res.status}` };
      }
      return { state: 'ativo', error: null };
    } catch (err) {
      return {
        state: 'indisponivel',
        error: err instanceof Error ? err.message : 'Falha de rede ao consultar Jira',
      };
    }
  }

  async fetchIssuesPaginated(maxPages = 3): Promise<JiraSyncResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        state: 'nao_configurado',
        issues: [],
        error: 'Jira não configurado no ambiente.',
      };
    }

    const baseUrl = this.cfg.jiraBaseUrl!.replace(/\/$/, '');
    const auth = Buffer.from(`${this.cfg.jiraEmail}:${this.cfg.jiraApiToken}`).toString('base64');
    const collected: JiraIssueSnapshot[] = [];
    let nextPageToken: string | undefined;

    try {
      for (let page = 0; page < maxPages; page++) {
        const res = await fetch(`${baseUrl}/rest/api/3/search/jql`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            jql: 'statusCategory != Done ORDER BY updated DESC',
            maxResults: 50,
            fields: ['summary', 'priority', 'assignee', 'status', 'created', 'updated', 'labels'],
            ...(nextPageToken ? { nextPageToken } : {}),
          }),
        });

        if (!res.ok) {
          return {
            ok: false,
            state: 'degradado',
            issues: collected,
            error: `Jira search retornou HTTP ${res.status}`,
          };
        }

        const data = (await res.json()) as {
          issues?: Array<{
            key: string;
            fields?: {
              summary?: string;
              priority?: { name?: string };
              assignee?: { displayName?: string } | null;
              status?: { statusCategory?: { key?: string } };
              created?: string;
              updated?: string;
              labels?: string[];
            };
          }>;
          nextPageToken?: string;
        };

        for (const raw of data.issues || []) {
          const prioName = raw.fields?.priority?.name?.toLowerCase() || '';
          const prioridade: 'Crítico' | 'Atenção' | 'Normal' =
            prioName.includes('highest') || prioName.includes('critical') || prioName.includes('crít')
              ? 'Crítico'
              : prioName.includes('high') || prioName.includes('alt')
                ? 'Atenção'
                : 'Normal';

          collected.push({
            key: raw.key,
            titulo: raw.fields?.summary || raw.key,
            prioridade,
            analistaResponsavel: raw.fields?.assignee?.displayName || null,
            cliente: raw.fields?.labels?.[0] || 'Cliente NOC',
            circuito: raw.fields?.labels?.[1] || '',
            operadora: raw.fields?.labels?.[2] || '',
            protocoloJira: null,
            aberturaEmIso: raw.fields?.created || new Date().toISOString(),
            ultimaAtualizacaoIso: raw.fields?.updated || new Date().toISOString(),
            incidenteEncerrado: raw.fields?.status?.statusCategory?.key === 'done',
            jiraUrl: `${baseUrl}/browse/${raw.key}`,
          });
        }

        if (!data.nextPageToken) break;
        nextPageToken = data.nextPageToken;
      }

      return { ok: true, state: 'ativo', issues: collected, error: null };
    } catch (err) {
      return {
        ok: false,
        state: 'indisponivel',
        issues: collected,
        error: err instanceof Error ? err.message : 'Timeout ao consultar Jira',
      };
    }
  }

  async addComment(jiraKey: string, commentText: string): Promise<ExternalDispatchResult> {
    if (!this.isConfigured()) {
      return {
        deliveryState: 'falha',
        externalId: null,
        error: 'Adaptador Jira não configurado (JIRA_BASE_URL/JIRA_API_TOKEN ausentes).',
      };
    }

    const baseUrl = this.cfg.jiraBaseUrl!.replace(/\/$/, '');
    const auth = Buffer.from(`${this.cfg.jiraEmail}:${this.cfg.jiraApiToken}`).toString('base64');

    try {
      const res = await fetch(`${baseUrl}/rest/api/3/issue/${encodeURIComponent(jiraKey)}/comment`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          body: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: commentText }] }],
          },
        }),
      });

      if (!res.ok) {
        return {
          deliveryState: 'falha',
          externalId: null,
          error: `Jira comment HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as { id?: string };
      return {
        deliveryState: 'confirmada_externamente',
        externalId: data.id || null,
        error: null,
      };
    } catch (err) {
      // Timeout after request dispatch leaves outcome unknown — avoid blind duplicate resend
      const isTimeout =
        err instanceof Error &&
        (err.name === 'TimeoutError' ||
          err.name === 'AbortError' ||
          /timeout|aborted/i.test(err.message));
      return {
        deliveryState: isTimeout ? 'resultado_desconhecido' : 'falha',
        externalId: null,
        error: err instanceof Error ? err.message : 'Erro ao enviar comentário ao Jira',
      };
    }
  }
}

// === CHATWOOT ADAPTER ===
export class ChatwootAdapter {
  private readonly cfg: NocRuntimeConfig;

  constructor(cfg: NocRuntimeConfig) {
    this.cfg = cfg;
  }

  isConfigured(): boolean {
    return Boolean(this.cfg.chatwootBaseUrl && this.cfg.chatwootAccountId && this.cfg.chatwootApiToken);
  }

  async checkHealth(): Promise<{ state: ServiceReadinessState; error: string | null }> {
    if (!this.isConfigured()) {
      return {
        state: 'nao_configurado',
        error: 'CHATWOOT_BASE_URL / CHATWOOT_ACCOUNT_ID / CHATWOOT_API_TOKEN ausentes.',
      };
    }
    try {
      const base = this.cfg.chatwootBaseUrl!.replace(/\/$/, '');
      const res = await fetch(
        `${base}/api/v1/accounts/${encodeURIComponent(this.cfg.chatwootAccountId!)}/conversations?page=1`,
        {
          headers: { api_access_token: this.cfg.chatwootApiToken! },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) {
        return { state: 'indisponivel', error: `Chatwoot HTTP ${res.status}` };
      }
      return { state: 'ativo', error: null };
    } catch (err) {
      return {
        state: 'indisponivel',
        error: err instanceof Error ? err.message : 'Falha de rede no Chatwoot',
      };
    }
  }

  async fetchConversationMessages(conversationId: string): Promise<{
    ok: boolean;
    messages: Array<{ id: string; content: string; senderName: string; createdAtUtc: string }>;
    error: string | null;
  }> {
    if (!this.isConfigured()) {
      return { ok: false, messages: [], error: 'Chatwoot não configurado.' };
    }
    try {
      const base = this.cfg.chatwootBaseUrl!.replace(/\/$/, '');
      const res = await fetch(
        `${base}/api/v1/accounts/${encodeURIComponent(this.cfg.chatwootAccountId!)}/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          headers: { api_access_token: this.cfg.chatwootApiToken! },
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!res.ok) {
        return { ok: false, messages: [], error: `Chatwoot HTTP ${res.status}` };
      }
      const data = (await res.json()) as {
        payload?: Array<{
          id: number;
          content?: string;
          sender?: { name?: string };
          created_at?: number;
        }>;
      };
      return {
        ok: true,
        messages: (data.payload || []).map((m) => ({
          id: String(m.id),
          content: m.content || '',
          senderName: m.sender?.name || 'Operadora',
          createdAtUtc: m.created_at
            ? new Date(m.created_at * 1000).toISOString()
            : new Date().toISOString(),
        })),
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        messages: [],
        error: err instanceof Error ? err.message : 'Erro ao consultar mensagens no Chatwoot',
      };
    }
  }
}

// === MICROSOFT TEAMS BIDIRECTIONAL ADAPTER ===
const ALLOWED_TEAMS_HOSTS = ['.botframework.com', '.trafficmanager.net'];

export function validateTeamsServiceUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    const allowed = ALLOWED_TEAMS_HOSTS.some((suffix) => host.endsWith(suffix));
    if (!allowed) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export class TeamsAdapter {
  private readonly cfg: NocRuntimeConfig;

  constructor(cfg: NocRuntimeConfig) {
    this.cfg = cfg;
  }

  isConfigured(): boolean {
    return Boolean(
      this.cfg.teamsAppId &&
        this.cfg.teamsAppPassword &&
        this.cfg.teamsTenantId &&
        this.cfg.teamsChannelId,
    );
  }

  getReadinessState(): { state: ServiceReadinessState; error: string | null } {
    if (!this.isConfigured()) {
      return {
        state: 'nao_configurado',
        error: 'Credenciais Bot Framework do Microsoft Teams não configuradas.',
      };
    }
    if (!validateTeamsServiceUrl(this.cfg.teamsBotServiceUrl)) {
      return {
        state: 'degradado',
        error: 'TEAMS_BOT_SERVICE_URL inválida (exige HTTPS em *.botframework.com ou *.trafficmanager.net).',
      };
    }
    return { state: 'pronto_para_operar', error: null };
  }

  async sendChannelMessage(params: {
    conversationId: string;
    text: string;
    replyToId?: string | null;
    serviceUrl?: string | null;
  }): Promise<ExternalDispatchResult> {
    if (!this.isConfigured()) {
      return {
        deliveryState: 'falha',
        externalId: null,
        error: 'Teams Bot Framework não configurado (TEAMS_APP_ID / TEAMS_APP_PASSWORD ausentes).',
      };
    }

    const validatedServiceUrl = validateTeamsServiceUrl(
      params.serviceUrl || this.cfg.teamsBotServiceUrl,
    );
    if (!validatedServiceUrl) {
      return {
        deliveryState: 'falha',
        externalId: null,
        error: 'TEAMS_BOT_SERVICE_URL rejeitada na validação HTTPS de segurança.',
      };
    }

    try {
      // 1. Obtain OAuth2 token from Microsoft Entra ID (Bot Framework)
      const tokenRes = await fetch(
        `https://login.microsoftonline.com/${encodeURIComponent(this.cfg.teamsTenantId!)}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: AbortSignal.timeout(6000),
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: this.cfg.teamsAppId!,
            client_secret: this.cfg.teamsAppPassword!,
            scope: 'https://api.botframework.com/.default',
          }),
        },
      );
      if (!tokenRes.ok) {
        return {
          deliveryState: 'falha',
          externalId: null,
          error: `Falha OAuth Entra ID (HTTP ${tokenRes.status})`,
        };
      }
      const tokenData = (await tokenRes.json()) as { access_token?: string };
      if (!tokenData.access_token) {
        return {
          deliveryState: 'falha',
          externalId: null,
          error: 'Token Bot Framework ausente na resposta OAuth.',
        };
      }

      // 2. Post activity to configured Teams Bot Connector serviceUrl
      const convId = params.conversationId || this.cfg.teamsChannelId!;
      const sendRes = await fetch(
        `${validatedServiceUrl}/v3/conversations/${encodeURIComponent(convId)}/activities`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            type: 'message',
            text: params.text,
            ...(params.replyToId ? { replyToId: params.replyToId } : {}),
          }),
        },
      );

      if (!sendRes.ok) {
        return {
          deliveryState: 'falha',
          externalId: null,
          error: `Teams Bot Connector HTTP ${sendRes.status}`,
        };
      }

      const sendData = (await sendRes.json()) as { id?: string };
      return {
        deliveryState: 'confirmada_externamente',
        externalId: sendData.id || null,
        error: null,
      };
    } catch (err) {
      const isTimeout =
        err instanceof Error &&
        (err.name === 'TimeoutError' ||
          err.name === 'AbortError' ||
          /timeout|aborted/i.test(err.message));
      return {
        deliveryState: isTimeout ? 'resultado_desconhecido' : 'falha',
        externalId: null,
        error: err instanceof Error ? err.message : 'Erro ao enviar atividade ao Teams',
      };
    }
  }
}
