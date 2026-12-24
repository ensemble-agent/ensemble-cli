import { ApiError, AuthError, ConnectionError, CliError } from './errors.js';
import type {
  AcpCommandInfo,
  AdminRecord,
  AdminUserSummary,
  AgentConfig,
  ArtifactItem,
  AuthStatus,
  ChatAttachment,
  ChatMessage,
  Conversation,
  ConversationContextUsage,
  ConversationDetail,
  CustomPrompt,
  CustomSkill,
  DetectedContainerPort,
  HealthResponse,
  LogEntry,
  ManagedContainerInfo,
  McpMarketplaceItem,
  McpOAuthFlowState,
  ModelsResponse,
  PermissionPolicy,
  PortForward,
  Project,
  RegistryAgent,
  SiteSettings,
  ThinkingLevel,
  UserMcpServerView,
  UserModelOption,
  UserPublic,
  WorkspaceFileContent,
  WorkspaceFileEntry,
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


  async requestBinary<T>(
    method: string,
    path: string,
    body: Uint8Array | Buffer | string,
    contentType: string,
    options: RequestOptions = {}
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
      'Content-Type': contentType,
    };
    if (this.cookieHeader) headers.Cookie = this.cookieHeader;
    let response: Response;
    try {
      response = await this.fetchImpl(this.buildUrl(path), {
        method,
        headers,
        body: body as unknown as RequestInit['body'],
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      throw describeFetchFailure(err, this.serverUrl);
    }
    const text = await response.text().catch(() => '');
    let parsed: unknown = undefined;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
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
        throw new AuthError(`${message}. Run "ensemble login" to sign in to ${this.serverUrl}.`);
      }
      throw new ApiError(message, response.status);
    }
    return (parsed ?? {}) as T;
  }

  async truncateConversation(id: string, createdAt: number): Promise<ChatMessage[]> {
    const data = await this.request<{ messages: ChatMessage[] }>(
      'POST',
      `/api/conversations/${encodeURIComponent(id)}/truncate`,
      { createdAt }
    );
    return data.messages;
  }

  async editConversationMessage(
    conversationId: string,
    messageId: string,
    payload: {
      content: string;
      attachments?: ChatAttachment[];
      modelEntryId?: string;
      permissionPolicy?: PermissionPolicy;
      thinkingLevel?: ThinkingLevel | null;
    }
  ): Promise<{ ok: boolean; messages: ChatMessage[]; parentMessageId: string | null }> {
    return this.request(
      'POST',
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/edit`,
      payload
    );
  }

  async updateConversationShare(
    id: string,
    mode: 'public' | 'registered' | 'off',
    options: { expiresAt?: number | null; oneTime?: boolean } = {}
  ): Promise<Conversation> {
    const body: Record<string, unknown> = { mode };
    if (options.expiresAt !== undefined) body.expiresAt = options.expiresAt;
    if (options.oneTime !== undefined) body.oneTime = options.oneTime;
    const data = await this.request<{ conversation: Conversation }>(
      'PUT',
      `/api/conversations/${encodeURIComponent(id)}/share`,
      body
    );
    return data.conversation;
  }

  async fetchUserSharedLinks(): Promise<Conversation[]> {
    const data = await this.request<{ shares: Conversation[] }>('GET', '/api/user/shared-links');
    return data.shares ?? [];
  }

  async uploadConversationAttachment(
    conversationId: string,
    filename: string,
    mimeType: string,
    data: Uint8Array | Buffer | string
  ): Promise<ChatAttachment> {
    const qs = new URLSearchParams({ filename, mimeType: mimeType || 'application/octet-stream' });
    const res = await this.requestBinary<{ attachment: ChatAttachment }>(
      'POST',
      `/api/conversations/${encodeURIComponent(conversationId)}/attachments?${qs.toString()}`,
      data,
      mimeType || 'application/octet-stream'
    );
    return res.attachment;
  }

  async fetchWorkspaceFiles(
    conversationId: string,
    path = ''
  ): Promise<{ path: string; entries: WorkspaceFileEntry[] }> {
    return this.request(
      'GET',
      `/api/conversations/${encodeURIComponent(conversationId)}/files?path=${encodeURIComponent(path)}`
    );
  }

  async fetchWorkspaceFileContent(
    conversationId: string,
    path: string
  ): Promise<WorkspaceFileContent> {
    return this.request(
      'GET',
      `/api/conversations/${encodeURIComponent(conversationId)}/files/content?path=${encodeURIComponent(path)}`
    );
  }

  async saveWorkspaceFileContent(
    conversationId: string,
    path: string,
    content: string
  ): Promise<{ entry: WorkspaceFileEntry }> {
    return this.request(
      'PUT',
      `/api/conversations/${encodeURIComponent(conversationId)}/files/content`,
      { path, content }
    );
  }

  async createWorkspaceFolder(
    conversationId: string,
    path: string
  ): Promise<{ entry: WorkspaceFileEntry }> {
    return this.request(
      'POST',
      `/api/conversations/${encodeURIComponent(conversationId)}/files/mkdir`,
      { path }
    );
  }

  async deleteWorkspaceFile(
    conversationId: string,
    path: string
  ): Promise<{ ok: boolean; deletedPath: string }> {
    return this.request(
      'DELETE',
      `/api/conversations/${encodeURIComponent(conversationId)}/files?path=${encodeURIComponent(path)}`
    );
  }

  async uploadWorkspaceFile(
    conversationId: string,
    dir: string,
    filename: string,
    data: Uint8Array | Buffer | string
  ): Promise<{ entry: WorkspaceFileEntry }> {
    const qs = new URLSearchParams({ dir, filename });
    return this.requestBinary(
      'POST',
      `/api/conversations/${encodeURIComponent(conversationId)}/files/upload?${qs.toString()}`,
      data,
      'application/octet-stream'
    );
  }

  async fetchArtifactDetail(conversationId: string, artifactId: string): Promise<ArtifactItem> {
    const data = await this.request<{ artifact: ArtifactItem }>(
      'GET',
      `/api/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifactId)}`
    );
    return data.artifact;
  }

  async presentWorkspaceArtifact(
    conversationId: string,
    input: { path: string; title?: string; type?: string }
  ): Promise<ArtifactItem> {
    const data = await this.request<{ artifact: ArtifactItem }>(
      'POST',
      `/api/conversations/${encodeURIComponent(conversationId)}/artifacts`,
      input
    );
    return data.artifact;
  }

  deleteArtifact(conversationId: string, artifactId: string): Promise<{ ok: boolean }> {
    return this.request(
      'DELETE',
      `/api/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifactId)}`
    );
  }

  async scanConversationPorts(conversationId: string): Promise<DetectedContainerPort[]> {
    const data = await this.request<{ ports: DetectedContainerPort[] }>(
      'GET',
      `/api/conversations/${encodeURIComponent(conversationId)}/ports/scan`
    );
    return data.ports ?? [];
  }

  async fetchConversationForwards(conversationId: string): Promise<PortForward[]> {
    const data = await this.request<{ forwards: PortForward[] }>(
      'GET',
      `/api/conversations/${encodeURIComponent(conversationId)}/forwards`
    );
    return data.forwards ?? [];
  }

  async createPortForward(
    conversationId: string,
    input: { port: number; label?: string; publicAccess?: boolean }
  ): Promise<PortForward> {
    const data = await this.request<{ forward: PortForward }>(
      'POST',
      `/api/conversations/${encodeURIComponent(conversationId)}/forwards`,
      input
    );
    return data.forward;
  }

  async updatePortForward(
    id: string,
    patch: Partial<Pick<PortForward, 'publicAccess' | 'label' | 'status'>>
  ): Promise<PortForward> {
    const data = await this.request<{ forward: PortForward }>(
      'PATCH',
      `/api/forwards/${encodeURIComponent(id)}`,
      patch
    );
    return data.forward;
  }

  deletePortForward(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/forwards/${encodeURIComponent(id)}`);
  }

  async fetchProjects(): Promise<{ projects: Project[]; projectsEnabled: boolean }> {
    return this.request('GET', '/api/projects');
  }

  async saveProject(input: {
    id?: string;
    name: string;
    description?: string;
    instructions?: string;
  }): Promise<Project> {
    const data = await this.request<{ project: Project }>('POST', '/api/projects', input);
    return data.project;
  }

  deleteProject(id: string, deleteChats = false): Promise<{ ok: boolean }> {
    return this.request(
      'DELETE',
      `/api/projects/${encodeURIComponent(id)}${deleteChats ? '?deleteChats=1' : ''}`
    );
  }

  async fetchProjectFiles(
    projectId: string,
    path = ''
  ): Promise<{ path: string; entries: WorkspaceFileEntry[] }> {
    return this.request(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(path)}`
    );
  }

  async fetchProjectFileContent(projectId: string, path: string): Promise<WorkspaceFileContent> {
    return this.request(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/files/content?path=${encodeURIComponent(path)}`
    );
  }

  async saveProjectFileContent(
    projectId: string,
    path: string,
    content: string
  ): Promise<{ entry: WorkspaceFileEntry }> {
    return this.request(
      'PUT',
      `/api/projects/${encodeURIComponent(projectId)}/files/content`,
      { path, content }
    );
  }

  async createProjectFolder(projectId: string, path: string): Promise<{ entry: WorkspaceFileEntry }> {
    return this.request(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/files/mkdir`,
      { path }
    );
  }

  async deleteProjectFile(projectId: string, path: string): Promise<{ deletedPath: string }> {
    return this.request(
      'DELETE',
      `/api/projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(path)}`
    );
  }

  async uploadProjectFile(
    projectId: string,
    dir: string,
    filename: string,
    data: Uint8Array | Buffer | string
  ): Promise<{ entry: WorkspaceFileEntry }> {
    const qs = new URLSearchParams({ dir, filename });
    return this.requestBinary(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/files/upload?${qs.toString()}`,
      data,
      'application/octet-stream'
    );
  }

  async fetchUserPrompts(): Promise<{ prompts: CustomPrompt[]; customPromptsEnabled: boolean }> {
    return this.request('GET', '/api/prompts');
  }

  async saveUserPrompt(input: {
    id?: string;
    name: string;
    slug?: string;
    description?: string;
    content: string;
    enabled?: boolean;
  }): Promise<CustomPrompt> {
    const data = await this.request<{ prompt: CustomPrompt }>('POST', '/api/prompts', input);
    return data.prompt;
  }

  deleteUserPrompt(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/prompts/${encodeURIComponent(id)}`);
  }

  async fetchUserSkills(): Promise<{ skills: CustomSkill[]; customSkillsEnabled: boolean }> {
    return this.request('GET', '/api/skills');
  }

  async saveUserSkill(input: {
    id?: string;
    name: string;
    slug?: string;
    description?: string;
    instructions: string;
    enabled?: boolean;
  }): Promise<CustomSkill> {
    const data = await this.request<{ skill: CustomSkill }>('POST', '/api/skills', input);
    return data.skill;
  }

  async toggleUserSkill(id: string, enabled: boolean): Promise<CustomSkill[]> {
    const data = await this.request<{ skills: CustomSkill[] }>(
      'PUT',
      `/api/skills/${encodeURIComponent(id)}/toggle`,
      { enabled }
    );
    return data.skills ?? [];
  }

  deleteUserSkill(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/skills/${encodeURIComponent(id)}`);
  }

  async fetchUserAgents(): Promise<{ agents: AgentConfig[]; customAgentsEnabled: boolean }> {
    return this.request('GET', '/api/agents');
  }

  async saveUserAgent(input: Record<string, unknown>): Promise<AgentConfig> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ agent: AgentConfig }>(
      id ? 'PUT' : 'POST',
      id ? `/api/agents/${encodeURIComponent(id)}` : '/api/agents',
      input
    );
    return data.agent;
  }

  deleteUserAgent(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/agents/${encodeURIComponent(id)}`);
  }

  async fetchMcpServers(): Promise<{
    servers: UserMcpServerView[];
    marketplace: McpMarketplaceItem[];
    customMcpEnabled: boolean;
    mcpMarketplaceEnabled: boolean;
    userCustomMcpEnabled: boolean;
    allowUserInternalMcpUrls?: boolean;
  }> {
    return this.request('GET', '/api/mcp/servers');
  }

  async installMarketplaceMcp(serverId: string): Promise<{ servers: UserMcpServerView[] }> {
    return this.request(
      'POST',
      `/api/mcp/marketplace/${encodeURIComponent(serverId)}/install`
    );
  }

  async uninstallMarketplaceMcp(serverId: string): Promise<{ servers: UserMcpServerView[] }> {
    return this.request(
      'DELETE',
      `/api/mcp/marketplace/${encodeURIComponent(serverId)}/install`
    );
  }

  async toggleUserMcp(serverId: string, enabled: boolean): Promise<UserMcpServerView[]> {
    const data = await this.request<{ servers: UserMcpServerView[] }>(
      'PUT',
      `/api/mcp/servers/${encodeURIComponent(serverId)}/toggle`,
      { enabled }
    );
    return data.servers ?? [];
  }

  async savePersonalMcp(input: Record<string, unknown>): Promise<{ servers: UserMcpServerView[] }> {
    return this.request('POST', '/api/mcp/personal', input);
  }

  async testPersonalMcp(serverId: string): Promise<{
    ok: boolean;
    tools: Array<{ name: string; description?: string }>;
    error?: string;
    servers: UserMcpServerView[];
  }> {
    return this.request('POST', `/api/mcp/personal/${encodeURIComponent(serverId)}/test`);
  }

  async deletePersonalMcp(serverId: string): Promise<{ servers: UserMcpServerView[] }> {
    return this.request('DELETE', `/api/mcp/personal/${encodeURIComponent(serverId)}`);
  }

  async saveMcpCredentials(
    serverId: string,
    values: Record<string, string>,
    accountLabel?: string
  ): Promise<UserMcpServerView[]> {
    const data = await this.request<{ servers: UserMcpServerView[] }>(
      'POST',
      `/api/mcp/servers/${encodeURIComponent(serverId)}/credentials`,
      { values, accountLabel }
    );
    return data.servers ?? [];
  }

  async disconnectMcpCredentials(serverId: string): Promise<UserMcpServerView[]> {
    const data = await this.request<{ servers: UserMcpServerView[] }>(
      'DELETE',
      `/api/mcp/servers/${encodeURIComponent(serverId)}/credentials`
    );
    return data.servers ?? [];
  }

  async startMcpOAuth(serverId: string): Promise<McpOAuthFlowState> {
    const data = await this.request<{ flow: McpOAuthFlowState }>(
      'POST',
      `/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`
    );
    return data.flow;
  }

  async pollMcpOAuth(flowId: string): Promise<McpOAuthFlowState> {
    const data = await this.request<{ flow: McpOAuthFlowState }>(
      'GET',
      `/api/mcp/oauth/flows/${encodeURIComponent(flowId)}`
    );
    return data.flow;
  }

  async completeMcpOAuth(
    flowId: string,
    payload: { code?: string; callbackUrl?: string }
  ): Promise<{ flow: McpOAuthFlowState; servers: UserMcpServerView[] }> {
    return this.request('POST', `/api/mcp/oauth/flows/${encodeURIComponent(flowId)}/complete`, payload);
  }

  async setUserHiddenModels(hiddenIds: string[]): Promise<string[]> {
    const data = await this.request<{ hiddenIds: string[] }>(
      'PUT',
      '/api/user/hidden-models',
      { hiddenIds }
    );
    return data.hiddenIds ?? [];
  }

  // ---- Admin ----
  async adminFetchSettings(): Promise<SiteSettings> {
    const data = await this.request<{ settings: SiteSettings }>('GET', '/api/admin/settings');
    return data.settings ?? {};
  }

  async adminUpdateSettings(patch: Record<string, unknown>): Promise<{
    settings: SiteSettings;
    enforcement?: unknown;
  }> {
    return this.request('PATCH', '/api/admin/settings', patch);
  }

  async adminFetchDevices(): Promise<{
    settings: Record<string, unknown>;
    userDevices: Array<{
      userId: string;
      username: string;
      email: string;
      devices: Array<{
        deviceId: string;
        name: string;
        platform: string;
        online: boolean;
        attachedConversationIds: string[];
      }>;
    }>;
  }> {
    return this.request('GET', '/api/admin/devices');
  }

  async adminUpdateDeviceSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request('PUT', '/api/admin/devices/settings', patch);
  }

  async adminFetchProviders(): Promise<AdminRecord[]> {
    const data = await this.request<{ providers: AdminRecord[] }>('GET', '/api/admin/providers');
    return data.providers ?? [];
  }

  async adminSaveProvider(input: Record<string, unknown>): Promise<AdminRecord> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ provider: AdminRecord }>(
      id ? 'PUT' : 'POST',
      id ? `/api/admin/providers/${encodeURIComponent(id)}` : '/api/admin/providers',
      input
    );
    return data.provider;
  }

  adminDeleteProvider(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/providers/${encodeURIComponent(id)}`);
  }

  adminScanProvider(id: string, overwriteEdited = false): Promise<{ added?: unknown[]; error?: string }> {
    return this.request('POST', `/api/admin/providers/${encodeURIComponent(id)}/scan`, {
      overwriteEdited,
    });
  }

  async adminFetchAccounts(): Promise<AdminRecord[]> {
    const data = await this.request<{ accounts: AdminRecord[] }>('GET', '/api/admin/accounts');
    return data.accounts ?? [];
  }

  async adminSaveAccount(input: Record<string, unknown>): Promise<AdminRecord> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ account: AdminRecord }>(
      id ? 'PUT' : 'POST',
      id ? `/api/admin/accounts/${encodeURIComponent(id)}` : '/api/admin/accounts',
      input
    );
    return data.account;
  }

  async adminResetAccount(id: string): Promise<AdminRecord> {
    const data = await this.request<{ account: AdminRecord }>(
      'POST',
      `/api/admin/accounts/${encodeURIComponent(id)}/reset`
    );
    return data.account;
  }

  adminDeleteAccount(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/accounts/${encodeURIComponent(id)}`);
  }

  adminScanAccount(id: string): Promise<{ added?: unknown[]; error?: string }> {
    return this.request('POST', `/api/admin/accounts/${encodeURIComponent(id)}/scan`);
  }

  async adminFetchModels(): Promise<AdminRecord[]> {
    const data = await this.request<{ models: AdminRecord[] }>('GET', '/api/admin/models');
    return data.models ?? [];
  }

  async adminSaveModel(input: Record<string, unknown>): Promise<AdminRecord> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ model: AdminRecord }>(
      id ? 'PUT' : 'POST',
      id ? `/api/admin/models/${encodeURIComponent(id)}` : '/api/admin/models',
      input
    );
    return data.model;
  }

  adminDeleteModel(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/models/${encodeURIComponent(id)}`);
  }

  async adminResetModel(id: string): Promise<AdminRecord> {
    const data = await this.request<{ model: AdminRecord }>(
      'POST',
      `/api/admin/models/${encodeURIComponent(id)}/reset`
    );
    return data.model;
  }

  async adminFetchContainers(): Promise<ManagedContainerInfo[]> {
    const data = await this.request<{ containers: ManagedContainerInfo[] }>(
      'GET',
      '/api/admin/containers'
    );
    return data.containers ?? [];
  }

  adminStopContainer(name: string): Promise<{ ok: boolean }> {
    return this.request('POST', `/api/admin/containers/${encodeURIComponent(name)}/stop`);
  }

  adminRemoveContainer(name: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/containers/${encodeURIComponent(name)}`);
  }

  adminReapContainers(): Promise<{ ok: boolean; affected: number }> {
    return this.request('POST', '/api/admin/containers/reap');
  }

  async adminFetchForwards(): Promise<PortForward[]> {
    const data = await this.request<{ forwards: PortForward[] }>('GET', '/api/admin/forwards');
    return data.forwards ?? [];
  }

  adminDeleteForward(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/forwards/${encodeURIComponent(id)}`);
  }

  async adminFetchUsers(): Promise<AdminUserSummary[]> {
    const data = await this.request<{ users: AdminUserSummary[] }>('GET', '/api/admin/users');
    return data.users ?? [];
  }

  async adminUpdateUser(
    id: string,
    payload: { role?: 'admin' | 'user'; email?: string; newPassword?: string }
  ): Promise<{ user: AdminUserSummary; passwordReset: boolean }> {
    return this.request('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, payload);
  }

  async adminFetchLogs(level = 'debug', query = '', limit = 300): Promise<{ entries: LogEntry[]; directory?: string }> {
    const qs = new URLSearchParams({ level, q: query, limit: String(limit) });
    return this.request('GET', `/api/admin/logs?${qs.toString()}`);
  }

  async adminFetchRegistry(query = ''): Promise<RegistryAgent[]> {
    const data = await this.request<{ agents: RegistryAgent[] }>(
      'GET',
      `/api/admin/registry${query ? `?q=${encodeURIComponent(query)}` : ''}`
    );
    return data.agents ?? [];
  }

  adminInstallRegistryAgent(agentId: string): Promise<Record<string, unknown>> {
    return this.request('POST', `/api/admin/registry/${encodeURIComponent(agentId)}/install`);
  }

  adminUninstallRegistryAgent(providerId: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/registry/${encodeURIComponent(providerId)}`);
  }

  async adminFetchMcpServers(): Promise<AdminRecord[]> {
    const data = await this.request<{ servers: AdminRecord[] }>('GET', '/api/admin/mcp/servers');
    return data.servers ?? [];
  }

  async adminSaveMcpServer(input: Record<string, unknown>): Promise<AdminRecord> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ server: AdminRecord }>(
      id ? 'PUT' : 'POST',
      id ? `/api/admin/mcp/servers/${encodeURIComponent(id)}` : '/api/admin/mcp/servers',
      input
    );
    return data.server;
  }

  adminDeleteMcpServer(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/mcp/servers/${encodeURIComponent(id)}`);
  }

  async adminFetchAgents(): Promise<AdminRecord[]> {
    const data = await this.request<{ agents: AdminRecord[] }>('GET', '/api/admin/agents');
    return data.agents ?? [];
  }

  async adminSaveAgent(input: Record<string, unknown>): Promise<AdminRecord> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ agent: AdminRecord }>(
      id ? 'PUT' : 'POST',
      id ? `/api/admin/agents/${encodeURIComponent(id)}` : '/api/admin/agents',
      input
    );
    return data.agent;
  }

  adminDeleteAgent(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/agents/${encodeURIComponent(id)}`);
  }

  async adminFetchPrompts(): Promise<AdminRecord[]> {
    const data = await this.request<{ prompts: AdminRecord[] }>('GET', '/api/admin/prompts');
    return data.prompts ?? [];
  }

  async adminSavePrompt(input: Record<string, unknown>): Promise<AdminRecord> {
    const id = typeof input.id === 'string' ? input.id : undefined;
    const data = await this.request<{ prompt: AdminRecord }>(
      id ? 'PUT' : 'POST',
      `/api/admin/prompts${id ? '' : ''}`,
      input
    );
    return data.prompt;
  }

  adminDeletePrompt(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/prompts/${encodeURIComponent(id)}`);
  }

  async adminFetchSkills(): Promise<AdminRecord[]> {
    const data = await this.request<{ skills: AdminRecord[] }>('GET', '/api/admin/skills');
    return data.skills ?? [];
  }

  async adminSaveSkill(input: Record<string, unknown>): Promise<AdminRecord> {
    const data = await this.request<{ skill: AdminRecord }>('POST', '/api/admin/skills', input);
    return data.skill;
  }

  adminDeleteSkill(id: string): Promise<{ ok: boolean }> {
    return this.request('DELETE', `/api/admin/skills/${encodeURIComponent(id)}`);
  }
}

export function resolveModelOptionName(
  models: UserModelOption[],
  modelEntryId: string
): string | null {
  const found = models.find((m) => m.id === modelEntryId || m.agentId === modelEntryId);
  return found?.displayName ?? null;
}

