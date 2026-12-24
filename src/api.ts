import { ApiError, AuthError, ConnectionError, CliError } from './errors.js';
import type {
  AcpCommandInfo,
  AuthStatus,
  ChatMessage,
  Conversation,
  ConversationContextUsage,
  ConversationDetail,
  HealthResponse,
  ModelsResponse,
  PermissionPolicy,
  ThinkingLevel,
  UserModelOption,
  UserPublic,
} from './types.js';
import { VERSION } from './version.js';

export interface EnsembleApiOptions {
  serverUrl: string;
  cookieHeader?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
}

export interface RawResponse<T> {
  data: T;
  headers: Headers;
  status: number;
}

interface RequestOptions {
  /** Use a login/register-specific 401 message instead of "run ensemble login". */
  authContext?: 'session' | 'credentials';
  timeoutMs?: number;
}

export interface CreateConversationInput {
  title?: string;
  modelEntryId?: string;
  permissionPolicy?: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  projectId?: string | null;
  mcpServerIds?: string[] | null;
  reuseEmpty?: boolean;
}

export interface ConversationPatch {
  title?: string;
  modelEntryId?: string;
  permissionPolicy?: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  pinned?: boolean;
  projectId?: string | null;
  mcpServerIds?: string[] | null;
}

function defaultTimeout(): number {
  const raw = Number(process.env.ENSEMBLE_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 1000) return Math.min(raw, 10 * 60_000);
  return 30_000;
}

function describeFetchFailure(err: unknown, serverUrl: string): ConnectionError {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return new ConnectionError(
        `Request to ${serverUrl} timed out. Check the server URL/network and try again.`
      );
    }
    const cause = (err as { cause?: unknown }).cause;
    const detail =
      cause instanceof Error
        ? (cause as NodeJS.ErrnoException).code ?? cause.message
        : err.message || 'network error';
    return new ConnectionError(
      `Could not reach Ensemble server at ${serverUrl} (${detail}). Is it running? Check --server or ENSEMBLE_SERVER.`
    );
  }
  return new ConnectionError(`Could not reach Ensemble server at ${serverUrl}.`);
}

export class EnsembleApi {
  readonly serverUrl: string;
  private cookieHeader: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(options: EnsembleApiOptions) {
    this.serverUrl = options.serverUrl.replace(/\/+$/, '');
    this.cookieHeader = options.cookieHeader?.trim() || null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? defaultTimeout();
    this.userAgent = options.userAgent ?? `ensemble-cli/${VERSION}`;
  }

  getCookieHeader(): string | null {
    return this.cookieHeader;
  }

  setCookieHeader(cookie: string | null): void {
    this.cookieHeader = cookie?.trim() || null;
  }

  buildUrl(path: string): string {
    const normalized = path.startsWith('/') ? path : `/${path}`;
    return `${this.serverUrl}${normalized}`;
  }

  async requestRaw<T>(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {}
  ): Promise<RawResponse<T>> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
    if (this.cookieHeader) headers.Cookie = this.cookieHeader;
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.buildUrl(path), {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      throw describeFetchFailure(err, this.serverUrl);
    }

    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let parsed: unknown = undefined;
    if (text.trim()) {
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('json') || /^[\[{]/.test(text.trim())) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
      }
    }

    if (!response.ok) {
      const errBody =
        parsed && typeof parsed === 'object'
          ? (parsed as { error?: unknown; message?: unknown })
          : null;
      const message =
        typeof errBody?.error === 'string' && errBody.error.trim()
          ? errBody.error.trim()
          : typeof errBody?.message === 'string' && errBody.message.trim()
            ? errBody.message.trim()
            : text.trim() || `HTTP ${response.status} ${response.statusText}`;
      if (response.status === 401) {
        if (options.authContext === 'credentials') {
          throw new AuthError(message);
        }
        throw new AuthError(
          `${message}. Run "ensemble login" to sign in to ${this.serverUrl}.`
        );
      }
      throw new ApiError(message, response.status);
    }

    if (parsed === undefined && text.trim()) {
      // Non-JSON success response (e.g. a proxy HTML page); this usually means the server URL is wrong.
      throw new CliError(
        `Unexpected non-JSON response from ${this.buildUrl(path)} (HTTP ${response.status}). Is ${this.serverUrl} an Ensemble server?`
      );
    }
    return {
      data: (parsed ?? {}) as T,
      headers: response.headers,
      status: response.status,
    };
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions
  ): Promise<T> {
    const { data } = await this.requestRaw<T>(method, path, body, options);
    return data;
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/api/health');
  }

  authStatus(): Promise<AuthStatus> {
    return this.request<AuthStatus>('GET', '/api/auth/status');
  }

  async login(identifier: string, password: string): Promise<{ user: UserPublic }> {
    return this.request<{ user: UserPublic }>(
      'POST',
      '/api/auth/login',
      { identifier, password },
      { authContext: 'credentials' }
    );
  }

  async register(input: {
    username: string;
    email: string;
    password: string;
  }): Promise<{ user: UserPublic }> {
    return this.request<{ user: UserPublic }>(
      'POST',
      '/api/auth/register',
      input,
      { authContext: 'credentials' }
    );
  }

  logout(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('POST', '/api/auth/logout');
  }

  models(includeHidden = false): Promise<ModelsResponse> {
    const query = includeHidden ? '?includeHidden=1' : '';
    return this.request<ModelsResponse>('GET', `/api/models${query}`);
  }

  async modelCommands(modelId: string): Promise<AcpCommandInfo[]> {
    const data = await this.request<{ commands: AcpCommandInfo[] }>(
      'GET',
      `/api/models/${encodeURIComponent(modelId)}/commands`
    );
    return data.commands ?? [];
  }

  async conversations(): Promise<Conversation[]> {
    const data = await this.request<{ conversations: Conversation[] }>('GET', '/api/conversations');
    return data.conversations ?? [];
  }

  async createConversation(input: CreateConversationInput): Promise<Conversation> {
    const data = await this.request<{ conversation: Conversation; reused?: boolean }>(
      'POST',
      '/api/conversations',
      input
    );
    return data.conversation;
  }

  conversation(id: string): Promise<ConversationDetail> {
    return this.request<ConversationDetail>(
      'GET',
      `/api/conversations/${encodeURIComponent(id)}`
    );
  }

  async patchConversation(id: string, patch: ConversationPatch): Promise<Conversation> {
    const data = await this.request<{ conversation: Conversation }>(
      'PATCH',
      `/api/conversations/${encodeURIComponent(id)}`,
      patch
    );
    return data.conversation;
  }

  async endConversation(id: string): Promise<Conversation> {
    const data = await this.request<{ conversation: Conversation }>(
      'POST',
      `/api/conversations/${encodeURIComponent(id)}/end`
    );
    return data.conversation;
  }

  deleteConversation(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      'DELETE',
      `/api/conversations/${encodeURIComponent(id)}`
    );
  }

  async conversationContext(id: string): Promise<ConversationContextUsage> {
    const data = await this.request<{ usage: ConversationContextUsage }>(
      'GET',
      `/api/conversations/${encodeURIComponent(id)}/context`
    );
    return data.usage;
  }

  async compactConversation(id: string): Promise<{
    conversation: Conversation;
    usage: ConversationContextUsage;
  }> {
    return this.request(
      'POST',
      `/api/conversations/${encodeURIComponent(id)}/compact`
    );
  }

  async truncateConversation(id: string, createdAt: number): Promise<ChatMessage[]> {
    const data = await this.request<{ messages: ChatMessage[] }>(
      'POST',
      `/api/conversations/${encodeURIComponent(id)}/truncate`,
      { createdAt }
    );
    return data.messages;
  }
}

export function resolveModelOptionName(
  models: UserModelOption[],
  modelEntryId: string
): string | null {
  const found = models.find((m) => m.id === modelEntryId || m.agentId === modelEntryId);
  return found?.displayName ?? null;
}

