import {
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { CliContext } from '../context.js';
import type { ParsedFlags } from '../args.js';
import {
  extractSessionCookie,
  getSetCookieHeaders,
  getConfigDir,
  getConfigPath,
  getCredentialsPath,
  loadConfig,
  normalizeServerUrl,
  removeSession,
  resolveCookieHeader,
  saveConfig,
  storeSession,
  updateStoredUser,
  type CliConfig,
  type ColorMode,
} from '../config.js';
import { EnsembleApi } from '../api.js';
import { EnsembleWs } from '../ws.js';
import { ChatSession, type PermissionDecision } from '../chat.js';
import { StreamRenderer } from '../renderer.js';
import {
  createTheme,
  formatDateTime,
  formatRelativeTime,
  modelKindLabel,
  modelProviderLabel,
  policyDescription,
  renderWordmark,
  shouldUseColor,
  truncateText,
  type Theme,
} from '../format.js';
import { renderMarkLines } from '../brand.js';
import type {
  ArtifactItem,
  AuthStatus,
  ChatAttachment,
  ChatMessage,
  ContainerProgress,
  Conversation,
  ConversationContextUsage,
  CustomPrompt,
  CustomSkill,
  PermissionPolicy,
  PermissionRequestItem,
  ToolCallItem,
  PortForward,
  Project,
  QueuedPromptItem,
  SessionRuntimeState,
  ThinkingLevel,
  UserMcpServerView,
  UserModelOption,
  UserPublic,
  WorkspaceFileEntry,
} from '../types.js';
import { isPermissionPolicy, isThinkingLevel, PERMISSION_POLICIES, THINKING_LEVELS } from '../types.js';
import type {
  DeviceClientMessage,
  DeviceServerMessage,
  DeviceSummary,
} from '../device/protocol.js';
import { isDeviceServerMessage } from '../device/protocol.js';
import { LocalDeviceAgent, type DeviceApprovalChoice, type DeviceApprovalRequest } from '../device/agent.js';
import {
  loadDeviceActivity,
  type DeviceActivityEntry,
  type DeviceSettings,
} from '../device/settings.js';
import { getSupportedTools, platformFromNode } from '../device/tools.js';
import { TerminalScreen, composeOverlay, drawBox, type KeyInfo, type MouseEvent } from './screen.js';
import { clipAnsi, displayWidth, padAnsi, wrapStyledLines } from './ansi.js';
import { UsageError } from '../errors.js';
import type {
  ConfirmOverlay,
  DeviceApprovalOverlay,
  DevicesOverlay,
  FilesOverlay,
  FormFieldSpec,
  FormFieldState,
  FormOverlay,
  FormValues,
  Overlay,
  PermissionOverlay,
  PickerItem,
  PickerOverlay,
  TextOverlay,
} from './types.js';

type Focus = 'composer' | 'sidebar' | 'chat';

interface ToastState {
  text: string;
  kind: 'info' | 'success' | 'error' | 'warning';
  expiresAt: number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function mimeFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.ts') || lower.endsWith('.js') || lower.endsWith('.py')) {
    return 'text/plain';
  }
  return 'application/octet-stream';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function jsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseJsonField(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('Invalid JSON.');
  }
}

function makeFormFields(specs: FormFieldSpec[]): FormFieldState[] {
  return specs.map((spec) => ({
    ...spec,
    value: spec.type === 'boolean' ? Boolean(spec.value) : String(spec.value ?? ''),
    cursor: spec.type === 'boolean' ? 0 : String(spec.value ?? '').length,
  }));
}

interface HitRegion {
  modal?: boolean;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  action: () => void;
}

interface ModalHit {
  line: number;
  lineEnd?: number;
  x0?: number;
  x1?: number;
  action: () => void;
}

interface LayoutState {
  cols: number;
  rows: number;
  headerHeight: number;
  footerHeight: number;
  sidebarWidth: number;
  sidebarTop: number;
  mainTop: number;
  mainHeight: number;
  chatX: number;
  chatWidth: number;
  composerTop: number;
  composerHeight: number;
  footerTop: number;
}

export class TuiApp {
  private readonly ctx: CliContext;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stdin: NodeJS.ReadStream;
  private readonly screen: TerminalScreen;
  private config: CliConfig;
  private theme: Theme;
  private colorMode: ColorMode;
  private serverUrl: string;
  private api: EnsembleApi;
  private ws: EnsembleWs | null = null;
  private chat: ChatSession | null = null;
  private deviceAgent: LocalDeviceAgent | null = null;

  private user: UserPublic | null = null;
  private authStatus: AuthStatus | null = null;
  private models: UserModelOption[] = [];
  private conversations: Conversation[] = [];
  private projects: Project[] = [];
  private prompts: CustomPrompt[] = [];
  private skills: CustomSkill[] = [];
  private mcpServers: UserMcpServerView[] = [];
  private hiddenIds: string[] = [];
  private devices: DeviceSummary[] = [];
  private deviceActivity: DeviceActivityEntry[] = [];
  private deviceRegistered = false;
  private deviceRejectReason: string | null = null;

  private activeConversationId: string | null = null;
  private conversation: Conversation | null = null;
  private messages: ChatMessage[] = [];
  private runtimeState: SessionRuntimeState | null = null;
  private contextUsage: ConversationContextUsage | null = null;
  private artifacts: ArtifactItem[] = [];
  private forwards: PortForward[] = [];
  private queue: QueuedPromptItem[] = [];
  private progress: ContainerProgress | null = null;

  private selectedModel: UserModelOption | null = null;
  private selectedModelId = '';
  private selectedModelName = '';
  private selectedPolicy: PermissionPolicy = 'ask';
  private selectedThinking: ThinkingLevel | null = null;
  private selectedMcpServerIds: string[] | null = null;
  private selectedProjectId: string | null = null;
  private pendingAttachments: ChatAttachment[] = [];

  private composerValue = '';
  private composerCursor = 0;
  private composerHistory: string[] = [];
  private composerHistoryIndex = 0;

  private focus: Focus = 'composer';
  private sidebarIndex = 0;
  private sidebarScroll = 0;
  private sidebarFilter = '';
  private projectFilterId: string | null = null;
  private sidebarHidden = false;
  private pendingG = false;
  private hits: HitRegion[] = [];
  private pendingModalHits: ModalHit[] = [];
  private layout: LayoutState = {
    cols: 120,
    rows: 36,
    headerHeight: 1,
    footerHeight: 1,
    sidebarWidth: 0,
    sidebarTop: 1,
    mainTop: 1,
    mainHeight: 20,
    chatX: 0,
    chatWidth: 120,
    composerTop: 30,
    composerHeight: 5,
    footerTop: 35,
  };
  private pendingAutoAttachId: string | null = null;

  private chatScroll = 0;
  private chatAutoScroll = true;
  private overlays: Overlay[] = [];
  private toast: ToastState | null = null;
  private toastTimer: NodeJS.Timeout | null = null;

  private connection: 'connecting' | 'connected' | 'reconnecting' | 'offline' = 'connecting';
  private activeTurn = false;
  private activeTurnStartedAt = 0;
  private closed = false;
  private renderTimer: NodeJS.Timeout | null = null;
  private readonly exitPromise: Promise<number>;
  private resolveExit!: (code: number) => void;

  constructor(ctx: CliContext, flags?: ParsedFlags) {
    this.ctx = ctx;
    void flags;
    this.stdout = ctx.stdout;
    this.stdin = ctx.stdin;
    this.config = loadConfig();
    this.theme = ctx.theme;
    this.colorMode = ctx.colorMode;
    this.serverUrl = ctx.serverUrl;
    const cookie = resolveCookieHeader(this.serverUrl);
    this.api = new EnsembleApi({ serverUrl: this.serverUrl, cookieHeader: cookie });
    this.exitPromise = new Promise((resolvePromise) => {
      this.resolveExit = resolvePromise;
    });
    this.deviceActivity = loadDeviceActivity();
    this.screen = new TerminalScreen(this.stdout, this.stdin, (str, key) => {
      this.handleKey(str, key);
    });
  }

  async run(): Promise<number> {
    this.screen.enter();
    try {
      await this.initSession();
      this.requestRender();
      return await this.exitPromise;
    } finally {
      this.screen.leave();
      await this.cleanupSession();
    }
  }

  private async cleanupSession(): Promise<void> {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    for (const overlay of this.overlays.splice(0)) {
      if (overlay.kind === 'confirm') overlay.resolve(false);
      else if (overlay.kind === 'permission') overlay.resolve({ cancelled: true });
      else if (overlay.kind === 'deviceApproval') overlay.resolve('deny');
    }
    this.deviceAgent?.shutdown();
    this.deviceAgent = null;
    this.chat?.dispose();
    this.chat = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      await ws.close().catch(() => {});
    }
  }

  private shutdown(code = 0): void {
    if (this.closed) return;
    this.closed = true;
    this.resolveExit(code);
  }

  forceStop(code = 0): void {
    this.shutdown(code);
  }

  private async initSession(): Promise<void> {
    if (this.chat) {
      this.chat.dispose();
      this.chat = null;
    }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      await ws.close().catch(() => {});
    }
    this.deviceAgent?.shutdown();
    this.deviceAgent = null;
    this.connection = 'connecting';
    this.user = null;
    this.authStatus = null;
    this.models = [];
    this.conversations = [];
    this.projects = [];
    this.prompts = [];
    this.skills = [];
    this.mcpServers = [];
    this.devices = [];
    this.overlays = [];
    this.toast = null;
    this.activeConversationId = null;
    this.conversation = null;
    this.messages = [];
    this.runtimeState = null;
    this.contextUsage = null;
    this.artifacts = [];
    this.forwards = [];
    this.queue = [];
    this.progress = null;
    this.activeTurn = false;

    const cookie = resolveCookieHeader(this.serverUrl);
    this.api = new EnsembleApi({ serverUrl: this.serverUrl, cookieHeader: cookie });
    this.initDeviceAgent();

    if (!cookie) {
      this.openWelcomeOverlay();
      return;
    }
    try {
      const status = await this.api.authStatus();
      this.authStatus = status;
      if (!status.user) {
        this.openWelcomeOverlay();
        return;
      }
      this.user = status.user;
      updateStoredUser(this.serverUrl, status.user);
    } catch (err) {
      this.setToast(`Could not reach ${this.serverUrl}: ${errorText(err)}`, 'error', 6000);
      this.openWelcomeOverlay();
      return;
    }
    await this.loadAllData();
    await this.startRealtime();
    const visible = this.visibleModels();
    const initialModel =
      visible.find((m) => m.id === this.config.defaultModelId) ?? visible[0] ?? null;
    if (initialModel) {
      this.selectedModel = initialModel;
      this.selectedModelId = initialModel.id;
      this.selectedModelName = initialModel.displayName;
    }
    this.selectedPolicy = this.config.defaultPermissionPolicy ?? 'ask';
    this.selectedThinking =
      this.config.defaultThinkingLevel ?? initialModel?.defaultThinkingLevel ?? null;
    if (this.conversations.length > 0) {
      const recent = [...this.conversations].sort(
        (a, b) => Number(b.pinned ?? 0) - Number(a.pinned ?? 0) || b.updatedAt - a.updatedAt
      )[0];
      await this.openConversation(recent.id, false);
    } else {
      this.newConversationDraft(false);
    }
  }

  private initDeviceAgent(): void {
    if (!this.deviceAgent) {
      this.deviceAgent = new LocalDeviceAgent({
        serverUrl: this.serverUrl,
        getCookieHeader: () => this.api.getCookieHeader(),
        send: (message: DeviceClientMessage) => this.ws?.send(message as never) ?? false,
        requestApproval: (request) => this.openDeviceApprovalOverlay(request),
        onSettingsChanged: () => {
          this.requestRender();
        },
        onActivityChanged: (entries) => {
          this.deviceActivity = entries;
          this.requestRender();
        },
        onRegistrationChanged: (registered, reason) => {
          this.deviceRegistered = registered;
          this.deviceRejectReason = reason ? String(reason) : null;
          if (reason && reason !== 'socket_closed') {
            this.setToast(`Remote device registration failed: ${String(reason)}`, 'error', 5000);
          }
          if (registered && this.pendingAutoAttachId) {
            const target = this.pendingAutoAttachId;
            this.pendingAutoAttachId = null;
            if (this.deviceAgent?.attach(target)) {
              this.setToast(`Remote control enabled and shared with this chat.`, 'success', 3000);
            }
          }
          this.requestRender();
        },
        onAttachmentsChanged: () => {
          this.requestRender();
        },
      });
    }
  }

  private async loadAllData(): Promise<void> {
    const results = await Promise.allSettled([
      this.api.models(true),
      this.api.conversations(),
      this.api.fetchProjects(),
      this.api.fetchUserPrompts(),
      this.api.fetchUserSkills(),
      this.api.fetchMcpServers(),
    ]);
    const [modelsRes, convRes, projRes, promptRes, skillRes, mcpRes] = results;
    if (modelsRes.status === 'fulfilled') {
      this.models = modelsRes.value.models ?? [];
      this.hiddenIds = modelsRes.value.hiddenIds ?? [];
      for (const model of this.models) {
        if (model.isHidden === undefined) model.isHidden = this.hiddenIds.includes(model.id);
      }
    }
    if (convRes.status === 'fulfilled') {
      this.conversations = convRes.value;
    }
    if (projRes.status === 'fulfilled') {
      this.projects = projRes.value.projects ?? [];
    }
    if (promptRes.status === 'fulfilled') {
      this.prompts = promptRes.value.prompts ?? [];
    }
    if (skillRes.status === 'fulfilled') {
      this.skills = skillRes.value.skills ?? [];
    }
    if (mcpRes.status === 'fulfilled') {
      this.mcpServers = mcpRes.value.servers ?? [];
    }
  }

  private async startRealtime(): Promise<void> {
    const cookie = this.api.getCookieHeader();
    if (!cookie) return;
    const ws = new EnsembleWs({
      serverUrl: this.serverUrl,
      cookieHeader: cookie,
      reconnect: true,
    });
    this.ws = ws;
    const dummy = { write: () => true };
    const renderer = new StreamRenderer({
      bodyStream: dummy,
      metaStream: dummy,
      theme: this.theme,
      silent: true,
    });
    const chat = new ChatSession({
      api: this.api,
      ws,
      renderer,
      permissionHandler: (permission) => this.openPermissionOverlay(permission),
      conversationId: this.activeConversationId,
      modelEntryId: this.selectedModelId || null,
      permissionPolicy: this.selectedPolicy,
      thinkingLevel: this.selectedThinking,
    });
    this.chat = chat;
    ws.on('open', (reconnected) => {
      this.connection = 'connected';
      this.deviceAgent?.handleSocketOpen();
      if (reconnected) this.setToast('Reconnected to Ensemble.', 'success', 2000);
      this.requestRender();
    });
    ws.on('message', (message) => {
      this.handleWsMessage(message as unknown as Record<string, unknown>);
    });
    ws.on('reconnecting', (attempt, delayMs) => {
      this.connection = 'reconnecting';
      this.setToast(`Connection lost — reconnecting (attempt ${attempt}, ${delayMs}ms)…`, 'warning', 2500);
      this.requestRender();
    });
    ws.on('close', () => {
      if (this.closed) return;
      this.connection = 'offline';
      this.deviceAgent?.handleSocketClose();
      this.requestRender();
    });
    ws.on('fatal', (err) => {
      this.connection = 'offline';
      this.deviceAgent?.handleSocketClose();
      this.setToast(`Realtime connection failed: ${errorText(err)}`, 'error', 8000);
      this.requestRender();
    });
    try {
      await ws.start();
      this.connection = 'connected';
    } catch (err) {
      this.connection = 'offline';
      this.setToast(`Could not connect realtime socket: ${errorText(err)}`, 'error', 8000);
    }
  }

  private handleWsMessage(raw: Record<string, unknown>): void {
    if (!raw || typeof raw.type !== 'string') return;
    if (isDeviceServerMessage(raw)) {
      const msg = raw as DeviceServerMessage;
      if (msg.type === 'device_state') {
        this.devices = msg.devices ?? [];
        this.deviceAgent?.syncFromDeviceState(this.devices);
      } else {
        this.deviceAgent?.handleServerMessage(msg);
      }
      this.requestRender();
      return;
    }
    const msg = raw as {
      type: string;
      conversationId?: string;
      message?: ChatMessage;
      messageId?: string;
      deltaType?: 'text' | 'thought';
      delta?: string;
      toolCall?: ToolCallItem;
      plan?: NonNullable<ChatMessage['plan']>;
      permission?: PermissionRequestItem;
      requestId?: string;
      status?: 'resolved' | 'cancelled';
      selectedOptionId?: string;
      stopReason?: string;
      error?: string;
      conversation?: Conversation;
      running?: boolean;
      queue?: QueuedPromptItem[];
      usage?: ConversationContextUsage;
      state?: SessionRuntimeState;
      progress?: ContainerProgress;
      forwards?: PortForward[];
      artifact?: ArtifactItem;
      messages?: ChatMessage[];
    };
    switch (msg.type) {
      case 'messages_replaced': {
        if (msg.conversationId !== this.activeConversationId) return;
        this.messages = msg.messages ?? [];
        this.chatScroll = 0;
        this.chatAutoScroll = true;
        this.requestRender();
        return;
      }
      case 'message_created': {
        if (!msg.message || msg.message.conversationId !== this.activeConversationId) return;
        this.upsertMessage(msg.message);
        if (msg.message.role === 'assistant' && msg.message.isStreaming) {
          this.activeTurn = true;
          if (!this.activeTurnStartedAt) this.activeTurnStartedAt = Date.now();
        }
        this.requestRender();
        return;
      }
      case 'turn_delta': {
        if (msg.conversationId !== this.activeConversationId) return;
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (!target) return;
        if (msg.deltaType === 'thought') {
          target.thought = `${target.thought ?? ''}${msg.delta ?? ''}`;
        } else {
          target.content = `${target.content ?? ''}${msg.delta ?? ''}`;
        }
        if (this.chatAutoScroll) this.chatScroll = 0;
        this.requestRender();
        return;
      }
      case 'tool_call_update': {
        if (msg.conversationId !== this.activeConversationId || !msg.toolCall) return;
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (!target) return;
        const list = target.toolCalls ? [...target.toolCalls] : [];
        const idx = list.findIndex((t) => t.toolCallId === msg.toolCall!.toolCallId);
        if (idx >= 0) list[idx] = msg.toolCall;
        else list.push(msg.toolCall);
        target.toolCalls = list;
        this.requestRender();
        return;
      }
      case 'plan_update': {
        if (msg.conversationId !== this.activeConversationId) return;
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (target && msg.plan) target.plan = msg.plan;
        this.requestRender();
        return;
      }
      case 'permission_request': {
        if (msg.conversationId !== this.activeConversationId || !msg.permission) return;
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (target) {
          target.permissions = [...(target.permissions ?? []), msg.permission];
        }
        this.requestRender();
        return;
      }
      case 'permission_resolved': {
        if (msg.conversationId !== this.activeConversationId) return;
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (target) {
          target.permissions = (target.permissions ?? []).map((p) =>
            p.requestId === msg.requestId
              ? {
                  ...p,
                  status: msg.status ?? 'resolved',
                  selectedOptionId: msg.selectedOptionId,
                }
              : p
          );
        }
        this.requestRender();
        return;
      }
      case 'turn_complete': {
        if (msg.conversationId !== this.activeConversationId) {
          this.activeTurn = false;
          return;
        }
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (target) {
          target.isStreaming = false;
          if (msg.stopReason) target.stopReason = msg.stopReason;
          if (msg.error) target.error = msg.error;
        }
        this.activeTurn = false;
            this.progress = null;
        this.activeTurnStartedAt = 0;
        void this.refreshConversations();
        this.requestRender();
        return;
      }
      case 'message_snapshot': {
        if (!msg.message || msg.message.conversationId !== this.activeConversationId) return;
        this.upsertMessage(msg.message);
        this.requestRender();
        return;
      }
      case 'conversation_updated': {
        if (!msg.conversation) return;
        this.upsertConversation(msg.conversation);
        if (msg.conversation.id === this.activeConversationId) {
          this.conversation = msg.conversation;
          this.selectedPolicy = msg.conversation.permissionPolicy ?? this.selectedPolicy;
          this.selectedThinking = msg.conversation.thinkingLevel ?? null;
          if (msg.conversation.modelEntryId && msg.conversation.modelEntryId !== this.selectedModelId) {
            const found = this.models.find((m) => m.id === msg.conversation!.modelEntryId);
            if (found) {
              this.selectedModel = found;
              this.selectedModelId = found.id;
              this.selectedModelName = found.displayName;
            } else {
              this.selectedModelId = msg.conversation.modelEntryId;
              this.selectedModelName = msg.conversation.modelEntryId;
            }
            this.syncChatSelection();
          }
        }
        this.requestRender();
        return;
      }
      case 'conversation_running': {
        const conv = this.conversations.find((c) => c.id === msg.conversationId);
        if (conv) conv.isRunning = Boolean(msg.running);
        if (msg.conversationId === this.activeConversationId && msg.running) {
          // Running state from another client; do not force activeTurn unless streaming message exists.
          if (!this.activeTurn && this.messages.some((m) => m.isStreaming)) {
            this.activeTurn = true;
          }
        }
        this.requestRender();
        return;
      }
      case 'queue_updated': {
        if (msg.conversationId !== this.activeConversationId) return;
        this.queue = msg.queue ?? [];
        this.requestRender();
        return;
      }
      case 'context_usage': {
        if (msg.conversationId !== this.activeConversationId) return;
        this.contextUsage = msg.usage ?? null;
        this.requestRender();
        return;
      }
      case 'session_state': {
        if (!msg.state || msg.state.conversationId !== this.activeConversationId) return;
        this.runtimeState = msg.state;
        if (msg.state.progress && msg.state.progress.step !== 'ready') {
          this.progress = msg.state.progress;
        }
        if (msg.state.status === 'ready' || msg.state.status === 'streaming' || msg.state.status === 'error') {
          if (this.progress?.step !== 'ready') this.progress = null;
        }
        this.requestRender();
        return;
      }
      case 'container_progress': {
        if (msg.conversationId !== this.activeConversationId || !msg.progress) return;
        this.progress = msg.progress;
        this.requestRender();
        return;
      }
      case 'forwards_updated': {
        if (msg.conversationId !== this.activeConversationId) return;
        this.forwards = msg.forwards ?? [];
        this.requestRender();
        return;
      }
      case 'artifact_updated': {
        if (msg.conversationId !== this.activeConversationId || !msg.artifact) return;
        const existing = this.artifacts.findIndex((a) => a.id === msg.artifact!.id);
        if (existing >= 0) {
          this.artifacts = this.artifacts.map((a) => (a.id === msg.artifact!.id ? msg.artifact! : a));
        } else {
          this.artifacts = [msg.artifact, ...this.artifacts];
        }
        this.requestRender();
        return;
      }
      default:
        return;
    }
  }

  private upsertMessage(message: ChatMessage): void {
    const idx = this.messages.findIndex((m) => m.id === message.id);
    if (idx >= 0) {
      const next = [...this.messages];
      next[idx] = message;
      this.messages = next;
    } else {
      this.messages = [...this.messages, message].sort((a, b) => a.createdAt - b.createdAt);
    }
    if (this.chatAutoScroll) this.chatScroll = 0;
  }

  private upsertConversation(conversation: Conversation): void {
    const idx = this.conversations.findIndex((c) => c.id === conversation.id);
    if (idx >= 0) {
      this.conversations = this.conversations.map((c) => (c.id === conversation.id ? conversation : c));
    } else {
      this.conversations = [conversation, ...this.conversations];
    }
    this.conversations.sort(
      (a, b) => Number(b.pinned ?? 0) - Number(a.pinned ?? 0) || b.updatedAt - a.updatedAt
    );
  }

  private async refreshConversations(): Promise<void> {
    try {
      const list = await this.api.conversations();
      this.conversations = list;
      const current = this.conversations.find((c) => c.id === this.activeConversationId);
      if (current) this.conversation = current;
    } catch {
      // ignore refresh failures
    }
    this.requestRender();
  }

  private visibleModels(): UserModelOption[] {
    return this.models.filter((m) => !m.isHidden);
  }

  private findModel(id: string): UserModelOption | null {
    return this.models.find((m) => m.id === id || m.agentId === id) ?? null;
  }

  private syncChatSelection(): void {
    this.chat?.setSelection({
      modelEntryId: this.selectedModelId || null,
      permissionPolicy: this.selectedPolicy,
      thinkingLevel: this.selectedThinking,
    });
  }

  private newConversationDraft(render = true): void {
    this.activeConversationId = null;
    this.conversation = null;
    this.messages = [];
    this.runtimeState = null;
    this.contextUsage = null;
    this.artifacts = [];
    this.forwards = [];
    this.queue = [];
    this.progress = null;
    this.pendingAttachments = [];
    this.activeTurn = false;
    this.activeTurnStartedAt = 0;
    this.chat?.clearConversation();
    const visible = this.visibleModels();
    const model =
      visible.find((m) => m.id === this.config.defaultModelId) ?? visible[0] ?? null;
    if (model) {
      this.selectedModel = model;
      this.selectedModelId = model.id;
      this.selectedModelName = model.displayName;
    }
    this.selectedPolicy = this.config.defaultPermissionPolicy ?? 'ask';
    this.selectedThinking =
      this.config.defaultThinkingLevel ?? model?.defaultThinkingLevel ?? null;
    this.selectedMcpServerIds = null;
    this.selectedProjectId = this.projectFilterId;
    this.syncChatSelection();
    this.focus = 'composer';
    this.sidebarIndex = 0;
    this.sidebarScroll = 0;
    if (render) this.requestRender();
  }

  private async openConversation(id: string, render = true): Promise<void> {
    try {
      const detail = await this.api.conversation(id);
      const conv = detail.conversation;
      this.activeConversationId = conv.id;
      this.conversation = conv;
      this.upsertConversation(conv);
      this.messages = detail.messages ?? [];
      this.runtimeState = detail.runtimeState ?? null;
      this.contextUsage = detail.contextUsage ?? detail.runtimeState?.contextUsage ?? null;
      this.artifacts = detail.artifacts ?? [];
      this.forwards = detail.forwards ?? [];
      this.queue = [];
      this.progress =
        detail.runtimeState?.progress && detail.runtimeState.progress.step !== 'ready'
          ? detail.runtimeState.progress
          : null;
      const found = this.findModel(conv.modelEntryId);
      if (found) {
        this.selectedModel = found;
        this.selectedModelId = found.id;
        this.selectedModelName = found.displayName;
      } else {
        this.selectedModel = {
          id: conv.modelEntryId,
          displayName: conv.modelEntryId,
          iconKey: 'ensemble',
          kind: 'model',
        };
        this.selectedModelId = conv.modelEntryId;
        this.selectedModelName = conv.modelEntryId;
      }
      this.selectedPolicy = conv.permissionPolicy ?? 'ask';
      this.selectedThinking = conv.thinkingLevel ?? null;
      this.selectedMcpServerIds = conv.mcpServerIds ?? null;
      this.selectedProjectId = conv.projectId ?? null;
      this.pendingAttachments = [];
      const streaming = this.messages.some((m) => m.role === 'assistant' && m.isStreaming);
      this.activeTurn = streaming;
      this.activeTurnStartedAt = streaming
        ? this.messages.find((m) => m.role === 'assistant' && m.isStreaming)?.createdAt ?? Date.now()
        : 0;
        this.chat?.setSelection({
        modelEntryId: this.selectedModelId,
        permissionPolicy: this.selectedPolicy,
        thinkingLevel: this.selectedThinking,
      });
      this.chat?.setConversation(conv.id, {
        modelEntryId: this.selectedModelId,
        permissionPolicy: this.selectedPolicy,
        thinkingLevel: this.selectedThinking,
      });
      this.syncChatSelection();
      const sidebarPos = this.filteredConversations().findIndex((c) => c.id === conv.id);
      if (sidebarPos >= 0) this.sidebarIndex = sidebarPos + 1;
      this.chatScroll = 0;
      this.chatAutoScroll = true;
      if (render) this.requestRender();
    } catch (err) {
      this.setToast(`Could not open conversation: ${errorText(err)}`, 'error');
    }
  }

  private setToast(
    text: string,
    kind: ToastState['kind'] = 'info',
    durationMs = 3500
  ): void {
    this.toast = { text, kind, expiresAt: Date.now() + durationMs };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      this.requestRender();
    }, durationMs);
    this.toastTimer.unref?.();
    this.requestRender();
  }

  private requestRender(): void {
    if (this.closed || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      if (!this.closed) this.render();
    }, 25);
  }

  private pushOverlay(overlay: Overlay): void {
    this.overlays.push(overlay);
    this.requestRender();
  }

  private removeOverlay(overlay: Overlay): void {
    const idx = this.overlays.indexOf(overlay);
    if (idx >= 0) this.overlays.splice(idx, 1);
    this.requestRender();
  }

  private closeTopOverlay(cancelled = true): void {
    const overlay = this.overlays[this.overlays.length - 1];
    if (!overlay) return;
    this.overlays.pop();
    if (overlay.kind === 'form' && cancelled) overlay.cancel?.();
    if (overlay.kind === 'picker' && cancelled) overlay.onCancel?.();
    if (overlay.kind === 'confirm') overlay.resolve(false);
    if (overlay.kind === 'permission') overlay.resolve({ cancelled: true });
    if (overlay.kind === 'deviceApproval') {
      overlay.cleanup?.();
      overlay.resolve('deny');
    }
    this.requestRender();
  }

  private openPermissionOverlay(permission: PermissionRequestItem): Promise<PermissionDecision> {
    return new Promise((resolvePromise) => {
      const options = permission.options ?? [];
      let selected = options.findIndex((o) => o.kind === 'reject_once');
      if (selected < 0) selected = options.findIndex((o) => o.kind === 'reject_always');
      if (selected < 0) selected = Math.max(0, options.length - 1);
      const overlay: PermissionOverlay = {
        kind: 'permission',
        permission,
        selected,
        resolve: (decision) => {
          this.removeOverlay(overlay);
          resolvePromise(decision);
        },
      };
      this.pushOverlay(overlay);
    });
  }

  private openDeviceApprovalOverlay(request: DeviceApprovalRequest): Promise<DeviceApprovalChoice> {
    return new Promise((resolvePromise) => {
      const overlay: DeviceApprovalOverlay = {
        kind: 'deviceApproval',
        request,
        selected: 2,
        resolve: (choice) => {
          overlay.cleanup?.();
          this.removeOverlay(overlay);
          resolvePromise(choice);
        },
      };
      let timer: NodeJS.Timeout | null = null;
      const onAbort = () => {
        overlay.resolve('deny');
      };
      request.signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        overlay.resolve('deny');
      }, Math.max(0, request.expiresAt - Date.now()));
      timer.unref?.();
      overlay.cleanup = () => {
        if (timer) clearTimeout(timer);
        request.signal.removeEventListener('abort', onAbort);
      };
      this.pushOverlay(overlay);
    });
  }

  private inverse(text: string): string {
    if (!this.theme.enabled) return text;
    return `\x1b[7m${text}\x1b[0m`;
  }

  private styleToast(text: string): string {
    if (!this.toast) return text;
    const color =
      this.toast.kind === 'success'
        ? this.theme.success.bind(this.theme)
        : this.toast.kind === 'error'
          ? this.theme.danger.bind(this.theme)
          : this.toast.kind === 'warning'
            ? this.theme.warning.bind(this.theme)
            : this.theme.cyan.bind(this.theme);
    return color(text);
  }

  private buildHeader(width: number): string[] {
    const title =
      this.conversation?.title || (this.activeConversationId ? 'Untitled' : 'New chat');
    const connLabel =
      this.connection === 'connected'
        ? 'connected'
        : this.connection === 'reconnecting'
          ? 'reconnecting'
          : this.connection === 'connecting'
            ? 'connecting'
            : 'offline';
    const connIcon =
      this.connection === 'connected'
        ? '●'
        : this.connection === 'offline'
          ? '○'
          : '◐';
    const connPlain = `${connIcon} ${connLabel}`;
    const connStyled =
      this.connection === 'connected'
        ? this.theme.success(connPlain)
        : this.connection === 'offline'
          ? this.theme.danger(connPlain)
          : this.theme.warning(connPlain);

    const agent = this.deviceAgent;
    const settings = agent?.getSettings();
    let deviceLabel = 'device off';
    let deviceIcon = '○';
    const deviceAction: () => void = () => this.openDevicesOverlay();
    if (settings?.enabled) {
      if (this.activeConversationId && agent?.isAttached(this.activeConversationId)) {
        deviceLabel = 'remote active';
        deviceIcon = '◉';
      } else if (this.deviceRegistered) {
        deviceLabel = 'device ready';
        deviceIcon = '●';
      } else if (this.deviceRejectReason) {
        deviceLabel = 'device denied';
        deviceIcon = '✗';
      } else {
        deviceLabel = 'device registering';
        deviceIcon = '◐';
      }
    }
    const devicePlain = `${deviceIcon} ${deviceLabel}`;
    const deviceStyled =
      deviceLabel === 'remote active'
        ? this.theme.cyan(devicePlain)
        : deviceLabel === 'device ready'
          ? this.theme.mint(devicePlain)
          : deviceLabel === 'device denied'
            ? this.theme.danger(devicePlain)
            : deviceLabel === 'device registering'
              ? this.theme.warning(devicePlain)
              : this.theme.muted(devicePlain);

    const ctxPlain = this.contextUsage
      ? `ctx ${this.contextUsage.usedPercent.toFixed(0)}%`
      : 'ctx -';
    const policyPlain = `${this.selectedPolicy} · ${this.selectedThinking ?? 'default'}`;
    const modelPlain = this.selectedModelName || 'no model';
    const allChips: Array<{
      key: string;
      plain: string;
      styled: string;
      action: () => void;
      optional?: boolean;
    }> = [
      { key: 'conn', plain: connPlain, styled: connStyled, action: () => this.openAuthMenu(), optional: true },
      { key: 'model', plain: modelPlain, styled: this.theme.slate(modelPlain), action: () => this.openModelPicker(false) },
      { key: 'policy', plain: policyPlain, styled: this.theme.muted(policyPlain), action: () => this.openChatSettings(), optional: true },
      { key: 'ctx', plain: ctxPlain, styled: this.theme.muted(ctxPlain), action: () => this.openContextOverlay(), optional: true },
      { key: 'device', plain: devicePlain, styled: deviceStyled, action: deviceAction },
      { key: 'actions', plain: '☰ Actions', styled: this.theme.cyan(this.theme.bold('☰ Actions')), action: () => this.openCommandPalette() },
    ];
    let chips = allChips;
    if (width < 76) {
      chips = allChips.filter((c) => ['model', 'actions'].includes(c.key));
    } else if (width < 104) {
      chips = allChips.filter((c) => ['conn', 'model', 'device', 'actions'].includes(c.key));
    }
    const sepPlain = ' · ';
    const rightPlainWidth =
      chips.reduce((sum, c) => sum + displayWidth(c.plain), 0) + (chips.length - 1) * sepPlain.length;
    const leftAvail = Math.max(8, width - rightPlainWidth - 2);
    const titleMax = Math.max(4, leftAvail - 12);
    const leftStyled = ` ${renderWordmark(this.theme)} ${this.theme.muted('/')} ${this.theme.bold(truncateText(title, titleMax))}`;
    const leftPadded = padAnsi(clipAnsi(leftStyled, leftAvail), leftAvail);
    const rightStyled = chips.map((c) => c.styled).join(this.theme.muted(sepPlain));
    const line = clipAnsi(`${leftPadded}  ${rightStyled}`, width);
    let cursorX = leftAvail + 2;
    for (let i = 0; i < chips.length; i += 1) {
      const chip = chips[i];
      const w = displayWidth(chip.plain);
      this.hits.push({ x0: cursorX, x1: cursorX + w - 1, y0: 0, y1: 0, action: chip.action });
      cursorX += w + sepPlain.length;
    }
    return [line];
  }

  private filteredConversations(): Conversation[] {
    const needle = this.sidebarFilter.trim().toLowerCase();
    return this.conversations
      .filter((c) => !this.projectFilterId || c.projectId === this.projectFilterId)
      .filter(
        (c) =>
          !needle ||
          c.title.toLowerCase().includes(needle) ||
          c.id.toLowerCase().includes(needle)
      )
      .sort(
        (a, b) => Number(b.pinned ?? 0) - Number(a.pinned ?? 0) || b.updatedAt - a.updatedAt
      );
  }

  private buildSidebar(width: number, height: number): string[] {
    const lines: string[] = [];
    const list = this.filteredConversations();
    const maxIndex = list.length; // 0 = New chat, 1..N = conversations
    if (this.sidebarIndex < 0) this.sidebarIndex = 0;
    if (this.sidebarIndex > maxIndex) this.sidebarIndex = maxIndex;
    const projectName = this.projectFilterId
      ? this.projects.find((p) => p.id === this.projectFilterId)?.name ?? this.projectFilterId
      : null;
    const filterText = `${this.sidebarFilter ? ` /${this.sidebarFilter}` : ''}${projectName ? ` · ${projectName}` : ''}`;
    lines.push(
      clipAnsi(
        ` ${this.theme.cyan(this.theme.bold('Chats'))} ${this.theme.muted(`(${list.length})${filterText}`)}`,
        width
      )
    );

    const newSelected = this.focus === 'sidebar' && this.sidebarIndex === 0;
    const newPlain = `${newSelected ? '▌' : ' '} + New chat`;
    const newStyled = newSelected
      ? `${this.theme.mint('▌')} ${this.theme.mint(this.theme.bold('+ New chat'))}`
      : `  ${this.theme.mint('+ New chat')}`;
    const newTail = '  n';
    lines.push(
      clipAnsi(
        `${padAnsi(newStyled, Math.max(4, width - 4))}${this.theme.muted(newTail)}`,
        width
      )
    );
    void newPlain;

    const convRows = Math.max(0, height - 2);
    if (convRows === 0) return lines;
    const convIndex = this.sidebarIndex > 0 ? this.sidebarIndex - 1 : -1;
    if (convIndex >= 0) {
      if (convIndex < this.sidebarScroll) this.sidebarScroll = convIndex;
      if (convIndex >= this.sidebarScroll + convRows) {
        this.sidebarScroll = convIndex - convRows + 1;
      }
    }
    if (this.sidebarScroll > Math.max(0, list.length - convRows)) {
      this.sidebarScroll = Math.max(0, list.length - convRows);
    }
    if (list.length === 0) {
      lines.push(clipAnsi(this.theme.muted('  No conversations yet'), width));
      return lines;
    }
    for (let row = 0; row < convRows; row += 1) {
      const idx = this.sidebarScroll + row;
      if (idx >= list.length) {
        lines.push(' '.repeat(width));
        continue;
      }
      const conv = list[idx];
      const selected = this.focus === 'sidebar' && this.sidebarIndex === idx + 1;
      const isActive = conv.id === this.activeConversationId;
      const marker = conv.isRunning
        ? this.theme.cyan('◐')
        : conv.pinned
          ? this.theme.warning('★')
          : isActive
            ? this.theme.mint('●')
            : this.theme.muted('○');
      const time = formatRelativeTime(conv.updatedAt).replace('just now', 'now');
      const timeWidth = 7;
      const titleWidth = Math.max(4, width - 7 - timeWidth);
      const title = truncateText(conv.title || '(untitled)', titleWidth);
      const titleStyled = selected
        ? this.theme.cyan(this.theme.bold(title))
        : isActive
          ? this.theme.bold(title)
          : title;
      const accent = selected ? this.theme.cyan('▌') : ' ';
      const content = padAnsi(` ${accent} ${marker} ${titleStyled}`, width - timeWidth);
      lines.push(
        clipAnsi(
          `${content}${this.theme.muted(time.padStart(timeWidth).slice(-timeWidth))}`,
          width
        )
      );
    }
    return lines;
  }

  private buildMessageLines(width: number): string[] {
    const lines: string[] = [];
    const innerWidth = Math.max(12, width - 2);
    const pushWrapped = (
      body: string[],
      text: string,
      indent: string,
      style?: (line: string) => string
    ) => {
      const wrapped = wrapStyledLines(text, Math.max(8, innerWidth - indent.length), style);
      for (const line of wrapped) body.push(`${indent}${line}`);
    };
    const pushMarkdown = (body: string[], text: string, indent: string) => {
      let inCode = false;
      const rawLines = text.replace(/\r\n/g, '\n').split('\n');
      for (const raw of rawLines) {
        if (raw.trim().startsWith('```')) {
          inCode = !inCode;
          body.push(`${indent}${this.theme.muted(raw.trim())}`);
          continue;
        }
        if (inCode) {
          const wrapped = wrapStyledLines(raw, Math.max(8, innerWidth - indent.length - 2));
          for (const w of wrapped) {
            body.push(`${indent}${this.theme.cyan('│ ')}${this.theme.slate(w)}`);
          }
          continue;
        }
        if (raw.trim() === '') {
          body.push('');
          continue;
        }
        const styled = (line: string): string => {
          let out = line;
          const heading = out.match(/^#{1,6}\s+(.*)$/);
          if (heading) out = this.theme.mint(this.theme.bold(heading[1]));
          return out.replace(/`([^`]+)`/g, (_m, code: string) => this.theme.cyan(code));
        };
        pushWrapped(body, raw, indent, styled);
      }
    };
    const addSeparator = () => {
      lines.push(`  ${this.theme.dim('─'.repeat(Math.max(4, width - 4)))}`);
      lines.push('');
    };

    if (this.messages.length === 0) {
      if (!this.activeConversationId) {
        const mark = renderMarkLines(this.theme, 7);
        const right = [
          renderWordmark(this.theme),
          this.theme.muted('Many agents. One workspace.'),
          '',
          this.theme.muted('Type a message below to begin.'),
          this.theme.muted('Space opens actions · ? for help'),
        ];
        const rows = Math.max(mark.length, right.length);
        lines.push('');
        for (let i = 0; i < rows; i += 1) {
          lines.push(`  ${padAnsi(mark[i] ?? '', 7)}  ${right[i] ?? ''}`);
        }
        lines.push('');
        lines.push(
          `  ${this.theme.muted(`Model ${this.selectedModelName || '-'} · Policy ${this.selectedPolicy} · Thinking ${this.selectedThinking ?? 'default'}`)}`
        );
        return lines;
      }
      lines.push(`  ${this.theme.muted('No messages yet. Type below to begin.')}`);
      return lines;
    }

    let firstMessage = true;
    for (const message of this.messages) {
      if (!firstMessage) addSeparator();
      firstMessage = false;
      const time = formatDateTime(message.createdAt).slice(11);
      if (message.role === 'user') {
        lines.push(
          `  ${this.theme.mint(this.theme.bold('❯ You'))} ${this.theme.muted(`· ${time}`)}`
        );
        if (message.attachments && message.attachments.length > 0) {
          lines.push(
            `  ${this.theme.muted(`Attached: ${message.attachments.map((a) => a.name).join(', ')}`)}`
          );
        }
        const body: string[] = [];
        pushMarkdown(body, message.content, '  ');
        lines.push(...body);
        continue;
      }
      const streaming = message.isStreaming
        ? ` ${this.theme.muted('·')} ${this.theme.cyan('streaming')}`
        : message.stopReason === 'cancelled'
          ? ` ${this.theme.muted('· cancelled')}`
          : '';
      lines.push(
        `  ${this.theme.cyan(this.theme.bold('● Ensemble'))}${
          message.modelDisplayName ? ` ${this.theme.muted(`· ${message.modelDisplayName}`)}` : ''
        } ${this.theme.muted(`· ${time}`)}${streaming}`
      );
      const body: string[] = [];
      if (message.thought?.trim()) {
        body.push(`  ${this.theme.muted(this.theme.enabled ? '◆ Thinking' : '[thinking]')}`);
        pushWrapped(body, message.thought.replace(/\s+$/, ''), '    ', (line) => this.theme.dim(line));
      }
      if (message.toolCalls && message.toolCalls.length > 0) {
        for (const tool of message.toolCalls) {
          const glyph =
            tool.status === 'completed'
              ? this.theme.success('✓')
              : tool.status === 'failed'
                ? this.theme.danger('✗')
                : tool.status === 'in_progress'
                  ? this.theme.cyan('◐')
                  : this.theme.muted('○');
          const title = tool.title || tool.name || tool.toolCallId;
          const name = tool.name && tool.name !== title ? ` ${this.theme.muted(`(${tool.name})`)}` : '';
          body.push(
            `  ${glyph} ${truncateText(title, Math.max(12, innerWidth - 18))}${name} ${this.theme.muted(`— ${tool.status.replace(/_/g, ' ')}`)}`
          );
        }
      }
      if (message.plan && message.plan.length > 0) {
        body.push(`  ${this.theme.indigo(this.theme.bold('Plan'))}`);
        for (const entry of message.plan) {
          const glyph =
            entry.status === 'completed'
              ? this.theme.success('✓')
              : entry.status === 'failed'
                ? this.theme.danger('✗')
                : entry.status === 'in_progress'
                  ? this.theme.cyan('◐')
                  : entry.status === 'cancelled'
                    ? this.theme.muted('⊘')
                    : this.theme.muted('○');
          const color =
            entry.status === 'completed'
              ? this.theme.success(entry.content)
              : entry.status === 'failed'
                ? this.theme.danger(entry.content)
                : entry.status === 'in_progress'
                  ? this.theme.cyan(entry.content)
                  : this.theme.muted(entry.content);
          body.push(`  ${glyph} ${truncateText(color, Math.max(10, innerWidth - 6))}`);
        }
      }
      if (message.permissions && message.permissions.length > 0) {
        for (const permission of message.permissions) {
          const title = permission.toolCall.title || permission.toolCall.name || 'Tool';
          const status =
            permission.status === 'pending'
              ? this.theme.warning('pending')
              : permission.status === 'resolved'
                ? this.theme.success(
                    `resolved${permission.selectedOptionId ? ` (${permission.selectedOptionId})` : ''}`
                  )
                : this.theme.muted('cancelled');
          body.push(
            `  ${this.theme.muted('◆')} ${truncateText(title, Math.max(10, innerWidth - 24))} ${this.theme.muted('→')} ${status}`
          );
        }
      }
      const hasContent = Boolean(message.content?.trim());
      if (hasContent) {
        if (body.length > 0) body.push('');
        pushMarkdown(body, message.content.replace(/\s+$/, ''), '  ');
      } else if (message.isStreaming) {
        if (body.length > 0) body.push('');
        body.push(`  ${this.theme.cyan('▌')}`);
      }
      if (message.error) {
        if (body.length > 0) body.push('');
        body.push(`  ${this.theme.danger('Error:')} ${message.error}`);
      }
      lines.push(...body);
    }
    if (this.activeTurn && !this.messages.some((m) => m.role === 'assistant' && m.isStreaming)) {
      if (!firstMessage) addSeparator();
      lines.push(`  ${this.theme.cyan('● Ensemble')} ${this.theme.muted('· working')}`);
      lines.push(`  ${this.theme.cyan('◐ waiting for response…')}`);
    }
    if (this.progress && this.progress.step !== 'ready') {
      lines.push(`  ${this.theme.muted(`◐ ${this.progress.label} ${this.progress.progress}%`)}`);
    }
    return lines;
  }

  private buildChat(width: number, height: number): string[] {
    const all = this.buildMessageLines(width);
    const maxScroll = Math.max(0, all.length - height);
    if (maxScroll === 0) this.chatScroll = 0;
    else this.chatScroll = Math.max(0, Math.min(maxScroll, this.chatScroll));
    if (this.chatAutoScroll) this.chatScroll = 0;
    const start = Math.max(0, all.length - height - this.chatScroll);
    const slice = all.slice(start, start + height);
    while (slice.length < height) slice.push('');
    return slice;
  }

  private composerInputLines(innerWidth: number, focused: boolean): { lines: string[]; cursorLine: number } {
    const value = this.composerValue;
    const cursor = Math.max(0, Math.min(value.length, this.composerCursor));
    const marker = '\u0000';
    const withMarker = focused
      ? `${value.slice(0, cursor)}${marker}${value.slice(cursor)}`
      : value;
    // Split logical lines first, then wrap each to innerWidth while preserving cursor marker.
    const rawLines = withMarker.split('\n');
    const lines: string[] = [];
    let cursorLine = 0;
    for (let li = 0; li < rawLines.length; li += 1) {
      let remaining = rawLines[li];
      if (remaining.length === 0) {
        if (remaining.includes(marker) || (focused && cursor === 0 && value === '')) {
          cursorLine = lines.length;
          lines.push(`${this.theme.cyan('▌')}`);
        } else {
          lines.push('');
        }
        continue;
      }
      while (remaining.length > innerWidth || remaining.includes(marker)) {
        let chunk = remaining.slice(0, innerWidth);
        if (remaining.length <= innerWidth) chunk = remaining;
        if (chunk.includes(marker)) {
          cursorLine = lines.length;
          const before = chunk.slice(0, chunk.indexOf(marker));
          const after = chunk.slice(chunk.indexOf(marker) + 1);
          lines.push(`${before}${this.theme.cyan('▌')}${after}`);
          remaining = remaining.slice(chunk.length);
          break;
        }
        // Prefer word boundary wrap when no cursor in this chunk.
        let cut = chunk.lastIndexOf(' ');
        if (cut < Math.floor(innerWidth * 0.4)) cut = innerWidth;
        const piece = remaining.slice(0, cut);
        if (piece.includes(marker)) {
          cursorLine = lines.length;
          const idx = piece.indexOf(marker);
          lines.push(`${piece.slice(0, idx)}${this.theme.cyan('▌')}${piece.slice(idx + 1)}`);
          remaining = remaining.slice(cut);
          break;
        }
        lines.push(piece);
        remaining = remaining.slice(cut).replace(/^\s+/, '');
        if (remaining.length === 0) break;
      }
      if (remaining.length > 0 && remaining.length <= innerWidth) {
        if (remaining.includes(marker)) {
          cursorLine = lines.length;
          const idx = remaining.indexOf(marker);
          lines.push(`${remaining.slice(0, idx)}${this.theme.cyan('▌')}${remaining.slice(idx + 1)}`);
        } else {
          lines.push(remaining);
        }
      }
    }
    if (lines.length === 0) {
      lines.push(focused ? this.theme.cyan('▌') : ' ');
      cursorLine = 0;
    }
    if (this.composerValue === '') {
      const placeholder = this.theme.muted('Type a message… (Enter send · Alt+Enter newline · Esc normal mode)');
      lines[0] = `${focused ? this.theme.cyan('▌') : ' '} ${placeholder}`;
      cursorLine = 0;
    }
    return { lines, cursorLine };
  }

  private buildComposer(width: number, maxInputLines: number): string[] {
    const extras: string[] = [];
    if (this.pendingAttachments.length > 0) {
      extras.push(
        `  ${this.theme.muted('Attached:')} ${this.pendingAttachments
          .map((a) => a.name)
          .join(', ')}`
      );
    }
    if (this.queue.length > 0) {
      extras.push(`  ${this.theme.warning(`Queued (${this.queue.length})`)} ${this.theme.muted('· Space → Manage queued prompts')}`);
    }
    if (this.progress && this.progress.step !== 'ready') {
      extras.push(`  ${this.theme.cyan('◐')} ${this.theme.muted(`${this.progress.label} ${this.progress.progress}%`)}`);
    }
    const trimmed = this.composerValue.trimStart();
    if (trimmed.startsWith('/') && !trimmed.includes(' ') && !trimmed.includes('\n')) {
      const prefix = trimmed.toLowerCase();
      const commandNames = new Set<string>();
      for (const cmd of this.runtimeState?.availableCommands ?? []) {
        if (`/${cmd.name}`.startsWith(prefix)) commandNames.add(`/${cmd.name}`);
      }
      for (const prompt of this.prompts) {
        if (prompt.enabled && `/${prompt.slug}`.startsWith(prefix)) commandNames.add(`/${prompt.slug}`);
      }
      if (commandNames.size > 0) {
        extras.push(`  ${this.theme.cyan('Commands:')} ${Array.from(commandNames).slice(0, 8).join('  ')}`);
      }
    }
    const innerWidth = Math.max(10, width - 4);
    const focused = this.focus === 'composer' && this.overlays.length === 0;
    const { lines: inputLines, cursorLine } = this.composerInputLines(innerWidth, focused);
    let shown = inputLines;
    if (shown.length > maxInputLines) {
      const start = Math.max(0, Math.min(cursorLine - maxInputLines + 1, shown.length - maxInputLines));
      shown = shown.slice(start, start + maxInputLines);
    }
    const borderColor = focused
      ? this.theme.cyan.bind(this.theme)
      : this.theme.muted.bind(this.theme);
    const lines: string[] = [...extras];
    lines.push(borderColor(`╭${'─'.repeat(Math.max(1, width - 2))}╮`));
    for (const line of shown) {
      lines.push(`${borderColor('│')} ${padAnsi(line, innerWidth)} ${borderColor('│')}`);
    }
    lines.push(borderColor(`╰${'─'.repeat(Math.max(1, width - 2))}╯`));
    return lines;
  }

  private buildFooter(width: number): string {
    const overlay = this.overlays.length > 0;
    const mode = overlay
      ? 'OVERLAY'
      : this.focus === 'sidebar'
        ? 'NORMAL'
        : this.focus === 'chat'
          ? 'NORMAL'
          : 'INSERT';
    const badge = overlay
      ? this.theme.cyan(this.theme.bold(` ${mode} `))
      : this.focus === 'composer'
        ? this.theme.mint(this.theme.bold(` ${mode} `))
        : this.theme.cyan(this.theme.bold(` ${mode} `));
    const context = overlay
      ? 'j/k or ↑↓ · Enter/click choose · Esc close'
      : this.focus === 'sidebar'
        ? 'j/k move · Enter open · n new chat · / filter · Space actions · ? help'
        : this.focus === 'chat'
          ? 'j/k scroll · h sidebar · i/l compose · Esc cancel · Space actions · ? help'
          : 'Enter send · Alt+Enter newline · Esc normal · Tab pane · / slash · ? help';
    const content = this.toast ? this.styleToast(this.toast.text) : this.theme.muted(context);
    return clipAnsi(` ${badge} ${content}`, width);
  }

  private padLines(lines: string[], height: number, width: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < height; i += 1) {
      out.push(padAnsi(lines[i] ?? '', width));
    }
    return out;
  }

  private render(): void {
    const cols = Math.max(40, this.screen.cols);
    const rows = Math.max(12, this.screen.rows);
    this.hits = [];
    this.pendingModalHits = [];
    const maxComposerInput = Math.max(1, Math.min(4, rows - 14));
    const composer = this.buildComposer(cols, maxComposerInput);
    const header = this.buildHeader(cols);
    const footer = [this.buildFooter(cols)];
    const sidebarWidth =
      this.sidebarHidden || cols < 78 ? 0 : Math.min(30, Math.max(22, Math.floor(cols * 0.22)));
    const chatWidth = cols - (sidebarWidth > 0 ? sidebarWidth + 1 : 0);
    const mainTop = header.length;
    const mainHeight = Math.max(1, rows - header.length - composer.length - footer.length);
    const sidebar = sidebarWidth > 0 ? this.buildSidebar(sidebarWidth, mainHeight) : [];
    const chat = this.buildChat(chatWidth, mainHeight);
    const mainLines: string[] = [];
    for (let i = 0; i < mainHeight; i += 1) {
      if (sidebarWidth > 0) {
        const left = padAnsi(sidebar[i] ?? '', sidebarWidth);
        mainLines.push(`${left}${this.theme.muted('│')}${padAnsi(chat[i] ?? '', chatWidth)}`);
      } else {
        mainLines.push(padAnsi(chat[i] ?? '', chatWidth));
      }
    }
    const composerTop = mainTop + mainHeight;
    const footerTop = composerTop + composer.length;
    const chatX = sidebarWidth > 0 ? sidebarWidth + 1 : 0;
    this.layout = {
      cols,
      rows,
      headerHeight: header.length,
      footerHeight: footer.length,
      sidebarWidth,
      sidebarTop: mainTop,
      mainTop,
      mainHeight,
      chatX,
      chatWidth,
      composerTop,
      composerHeight: composer.length,
      footerTop,
    };

    // Mouse hit regions for the main screen.
    if (sidebarWidth > 0) {
      const list = this.filteredConversations();
      this.hits.push({
        x0: 0,
        x1: sidebarWidth - 1,
        y0: mainTop + 1,
        y1: mainTop + 1,
        action: () => this.newConversationDraft(),
      });
      const convRows = Math.max(0, mainHeight - 2);
      for (let row = 0; row < convRows; row += 1) {
        const idx = this.sidebarScroll + row;
        const conv = list[idx];
        if (!conv) break;
        const y = mainTop + 2 + row;
        this.hits.push({
          x0: 0,
          x1: sidebarWidth - 1,
          y0: y,
          y1: y,
          action: () => {
            this.runAction(async () => {
              await this.openConversation(conv.id);
              this.focus = 'chat';
            });
          },
        });
      }
    }
    this.hits.push({
      x0: chatX,
      x1: cols - 1,
      y0: mainTop,
      y1: mainTop + mainHeight - 1,
      action: () => {
        this.focus = 'chat';
      },
    });
    this.hits.push({
      x0: 0,
      x1: cols - 1,
      y0: composerTop,
      y1: composerTop + composer.length - 1,
      action: () => {
        this.focus = 'composer';
      },
    });

    let lines = [...header, ...mainLines, ...composer, ...footer];
    const overlay = this.overlays[this.overlays.length - 1];
    if (overlay) {
      const modal = this.buildOverlay(overlay, cols, rows);
      lines = composeOverlay(lines, modal.lines, modal.x, modal.y, cols, rows);
    }
    lines = this.padLines(lines.slice(0, rows), rows, cols);
    this.screen.render(lines);
  }

  private buildOverlay(
    overlay: Overlay,
    cols: number,
    rows: number
  ): { lines: string[]; x: number; y: number } {
    this.pendingModalHits = [];
    const colors = {
      border: this.theme.muted.bind(this.theme),
      title: this.theme.mint.bind(this.theme),
    };
    let width = Math.min(cols - 4, 90);
    let content: string[] = [];
    let footer = '';
    let formSaveText = '';
    let formCancelText = '';
    switch (overlay.kind) {
      case 'form': {
        width = Math.min(cols - 4, 96);
        content = this.buildFormContent(overlay, width - 4);
        formSaveText = `[ ${overlay.submitLabel ?? 'Save'} ]`;
        formCancelText = '[ Cancel ]';
        footer = `${formSaveText}  ${formCancelText}  · Tab/↑↓ field · Ctrl+S save · Esc cancel`;
        break;
      }
      case 'picker': {
        width = Math.min(cols - 4, 92);
        content = this.buildPickerContent(overlay, width - 4);
        footer =
          overlay.footer ??
          (overlay.searchable
            ? 'type to search · j/k or ↑↓ · Enter/click choose · Esc close'
            : 'j/k or ↑↓ · Enter/click choose · Esc close');
        break;
      }
      case 'text': {
        width = Math.min(cols - 4, 104);
        content = this.buildTextContent(overlay, width - 4);
        footer = overlay.footer ?? 'j/k scroll · gg/G top/bottom · PgUp/PgDn · Esc close';
        break;
      }
      case 'confirm': {
        width = Math.min(cols - 4, 70);
        content = this.buildConfirmContent(overlay, width - 4);
        footer = 'y / Enter confirm · n / Esc cancel';
        break;
      }
      case 'permission': {
        width = Math.min(cols - 4, 86);
        content = this.buildPermissionContent(overlay, width - 4);
        footer = 'j/k select · Enter confirm · y allow once · a allow always · n decline · Esc cancel';
        break;
      }
      case 'deviceApproval': {
        width = Math.min(cols - 4, 86);
        content = this.buildDeviceApprovalContent(overlay, width - 4);
        footer = 'j/k select · Enter confirm · y allow once · a allow for chat · n deny · Esc deny';
        break;
      }
      case 'files': {
        width = Math.min(cols - 4, 104);
        content = this.buildFilesContent(overlay, width - 4);
        footer =
          overlay.footer ??
          'j/k select · Enter open · ⌫ parent · n file · m folder · u upload · d delete · r refresh · Esc close';
        break;
      }
      case 'devices': {
        width = Math.min(cols - 4, 96);
        content = this.buildDevicesContent(overlay, width - 4);
        footer = 'j/k or ↑↓ select · Enter/click run · Esc close';
        break;
      }
    }
    const maxBody = Math.max(3, rows - 5);
    const body = content.slice(0, maxBody);
    const boxHeight = body.length + 2;
    const box = drawBox(`${this.overlayTitle(overlay)}`, body, width, boxHeight, colors);
    const boxWithFooter = footer
      ? (() => {
          // Reserve one extra content line for the hint inside the box.
          const innerWidth = width - 4;
          const hint = clipAnsi(this.theme.muted(footer), innerWidth);
          const hintBox = drawBox(
            `${this.overlayTitle(overlay)}`,
            [...body, '', hint],
            width,
            boxHeight + 2,
            colors
          );
          return hintBox;
        })()
      : box;
    const x = Math.max(1, Math.floor((cols - width) / 2));
    const y = Math.max(1, Math.floor((rows - boxWithFooter.length) / 2));
    for (const hit of this.pendingModalHits) {
      if (hit.line < 0 || hit.line >= body.length) continue;
      const endLine = Math.min(body.length - 1, hit.lineEnd ?? hit.line);
      const x0 = Math.max(0, hit.x0 ?? 0);
      const x1 = Math.min(width - 4, hit.x1 ?? width - 4);
      this.hits.push({
        modal: true,
        x0: x + 2 + x0,
        x1: x + 2 + x1,
        y0: y + 1 + hit.line,
        y1: y + 1 + endLine,
        action: hit.action,
      });
    }
    if (overlay.kind === 'form' && footer && formSaveText) {
      const hintLine = body.length + 1; // body + blank line + hint line inside the box
      const baseX = x + 2;
      const saveWidth = displayWidth(formSaveText);
      const cancelStart = baseX + saveWidth + 2;
      const cancelWidth = displayWidth(formCancelText);
      const row = y + 1 + hintLine;
      this.hits.push({
        modal: true,
        x0: baseX,
        x1: baseX + saveWidth - 1,
        y0: row,
        y1: row,
        action: () => {
          void this.submitForm(overlay);
        },
      });
      this.hits.push({
        modal: true,
        x0: cancelStart,
        x1: cancelStart + cancelWidth - 1,
        y0: row,
        y1: row,
        action: () => this.closeTopOverlay(true),
      });
    }
    return { lines: boxWithFooter, x, y };
  }

  private overlayTitle(overlay: Overlay): string {
    switch (overlay.kind) {
      case 'form':
      case 'picker':
      case 'text':
      case 'confirm':
      case 'files':
        return overlay.title;
      case 'permission':
        return 'Permission required';
      case 'deviceApproval':
        return 'Remote device approval';
      case 'devices':
        return 'Devices & Remote Control';
    }
  }

  private buildFormContent(overlay: FormOverlay, width: number): string[] {
    const lines: string[] = [];
    if (overlay.description) {
      for (const line of wrapStyledLines(overlay.description, width, (l) => this.theme.muted(l))) {
        lines.push(line);
      }
      lines.push('');
    }
    const fieldRanges: Array<{ start: number; end: number }> = [];
    for (let i = 0; i < overlay.fields.length; i += 1) {
      const field = overlay.fields[i];
      const active = i === overlay.active;
      const start = lines.length;
      const marker = active ? this.theme.cyan('▸') : ' ';
      const required = field.required ? this.theme.danger(' *') : '';
      lines.push(`${marker} ${active ? this.theme.cyan(this.theme.bold(field.label)) : this.theme.bold(field.label)}${required}`);
      const indent = '   ';
      if (field.type === 'boolean') {
        const checked = Boolean(field.value);
        const box = checked ? this.theme.success('[x]') : this.theme.muted('[ ]');
        lines.push(`${indent}${active ? this.theme.cyan('▸ ') : '  '}${box} ${checked ? 'enabled' : 'disabled'}`);
      } else if (field.type === 'select') {
        const options = field.options ?? [];
        const current = options.find((o) => o.value === String(field.value));
        const display = current ? current.label : String(field.value);
        lines.push(`${indent}${active ? this.inverse(padAnsi(`‹ ${display} ›`, Math.max(4, width - 4))) : `‹ ${display} ›`}`);
        if (active && options.length > 0) {
          lines.push(`${indent}${this.theme.muted(`Options: ${options.map((o) => o.value).join(' | ')}`)}`);
        }
      } else if (field.type === 'textarea') {
        const value = String(field.value ?? '');
        const cursor = field.cursor ?? value.length;
        const maxLines = active ? 5 : 3;
        const rawLines = value.split('\n');
        let offset = 0;
        let rendered = 0;
        for (const raw of rawLines) {
          if (rendered >= maxLines) break;
          const hasCursor = active && cursor >= offset && cursor <= offset + raw.length;
          let line = raw;
          if (hasCursor) {
            const pos = cursor - offset;
            line = `${raw.slice(0, pos)}${this.theme.cyan('▌')}${raw.slice(pos)}`;
          }
          const wrapped = wrapStyledLines(line, Math.max(8, width - indent.length - 2));
          for (let wIdx = 0; wIdx < wrapped.length && rendered < maxLines; wIdx += 1) {
            lines.push(`${indent}${wIdx === 0 ? this.theme.muted('│') : this.theme.muted('│')} ${wrapped[wIdx]}`);
            rendered += 1;
          }
          offset += raw.length + 1;
        }
        if (!value) lines.push(`${indent}${this.theme.muted('│')} ${active ? this.theme.cyan('▌') : ''}`);
      } else {
        const raw = String(field.value ?? '');
        const cursor = active ? Math.max(0, Math.min(raw.length, field.cursor ?? raw.length)) : -1;
        let display: string;
        if (field.type === 'password') {
          const masked = '•'.repeat(raw.length);
          if (cursor >= 0) {
            display = `${masked.slice(0, cursor)}${this.theme.cyan('▌')}${masked.slice(cursor)}`;
          } else {
            display = masked;
          }
        } else if (cursor >= 0) {
          display = `${raw.slice(0, cursor)}${this.theme.cyan('▌')}${raw.slice(cursor)}`;
        } else {
          display = raw;
        }
        if (!raw && !active && field.placeholder) display = this.theme.muted(field.placeholder);
        const shown = active ? display : clipAnsi(display, Math.max(4, width - indent.length));
        const wrapped = active ? wrapStyledLines(shown, Math.max(8, width - indent.length)) : [shown];
        for (const w of wrapped.slice(0, 3)) lines.push(`${indent}${w}`);
        if (!raw && active && field.placeholder) {
          lines.push(`${indent}${this.theme.muted(field.placeholder)}`);
        }
      }
      if (active && field.description) {
        for (const d of wrapStyledLines(field.description, Math.max(8, width - 4), (l) => this.theme.muted(l))) {
          lines.push(`${indent}${d}`);
        }
      }
      lines.push('');
      fieldRanges.push({ start, end: lines.length - 1 });
    }
    if (overlay.error) {
      for (const errLine of wrapStyledLines(overlay.error, width, (l) => this.theme.danger(l))) {
        lines.push(errLine);
      }
      lines.push('');
    }
    const range = fieldRanges[overlay.active];
    const bodyHeight = Math.max(3, Math.min(this.rowsForOverlay(), 28) - 4);
    if (range) {
      if (range.start < overlay.scroll) overlay.scroll = Math.max(0, range.start - 1);
      if (range.end >= overlay.scroll + bodyHeight - 3) {
        overlay.scroll = Math.max(0, range.end - bodyHeight + 4);
      }
    }
    const visibleStart = overlay.scroll;
    const visibleEnd = overlay.scroll + bodyHeight - 1;
    for (let i = 0; i < fieldRanges.length; i += 1) {
      const r = fieldRanges[i];
      const vs = Math.max(r.start, visibleStart);
      const ve = Math.min(r.end, visibleEnd);
      if (vs > ve) continue;
      this.pendingModalHits.push({
        line: vs - visibleStart,
        lineEnd: ve - visibleStart,
        action: () => {
          overlay.active = i;
          const field = overlay.fields[i];
          if (field?.type === 'boolean') field.value = !Boolean(field.value);
          else if (field?.type === 'select') this.cycleSelect(field, 1);
          else if (field) field.cursor = String(field.value ?? '').length;
          overlay.error = undefined;
          this.requestRender();
        },
      });
    }
    return lines.slice(visibleStart, visibleStart + bodyHeight);
  }

  private buildPickerContent(overlay: PickerOverlay, width: number): string[] {
    const prelude: string[] = [];
    if (overlay.description) {
      for (const line of wrapStyledLines(overlay.description, width, (l) => this.theme.muted(l))) {
        prelude.push(line);
      }
      prelude.push('');
    }
    if (overlay.searchable) {
      prelude.push(`${this.theme.cyan('Search:')} ${overlay.query}${this.theme.cyan('▌')}`);
      prelude.push('');
    }
    const needle = overlay.query.trim().toLowerCase();
    const filtered = overlay.query
      ? overlay.items.filter(
          (item) =>
            item.label.toLowerCase().includes(needle) ||
            item.id.toLowerCase().includes(needle) ||
            (item.detail ?? '').toLowerCase().includes(needle) ||
            (item.group ?? '').toLowerCase().includes(needle)
        )
      : overlay.items;
    if (filtered.length === 0) {
      return [...prelude, this.theme.muted('  No matching items.')];
    }
    if (overlay.index >= filtered.length) overlay.index = filtered.length - 1;
    if (overlay.index < 0) overlay.index = 0;
    const bodyHeight = Math.max(2, Math.min(this.rowsForOverlay(), 30) - 4 - prelude.length);
    if (overlay.index < overlay.scroll) overlay.scroll = overlay.index;
    if (overlay.index >= overlay.scroll + bodyHeight) {
      overlay.scroll = overlay.index - bodyHeight + 1;
    }
    let lastGroup = '';
    const rendered: Array<{ line: string; group?: string; itemIndex?: number }> = [];
    for (let i = 0; i < filtered.length; i += 1) {
      const item = filtered[i];
      if (item.group && item.group !== lastGroup) {
        lastGroup = item.group;
        rendered.push({ line: this.theme.cyan(this.theme.bold(`  ${item.group}`)), group: item.group });
      }
      const selected = i === overlay.index;
      const mark = item.selected ? this.theme.mint('✓') : ' ';
      const arrow = selected ? this.theme.cyan('›') : ' ';
      const accent = item.accent
        ? item.accent === 'mint'
          ? (text: string) => this.theme.mint(text)
          : item.accent === 'cyan'
            ? (text: string) => this.theme.cyan(text)
            : item.accent === 'amber'
              ? (text: string) => this.theme.warning(text)
              : item.accent === 'red'
                ? (text: string) => this.theme.danger(text)
                : (text: string) => this.theme.muted(text)
        : (text: string) => text;
      const badge = item.badge ? ` ${this.theme.muted(`[${item.badge}]`)}` : '';
      const label = item.disabled
        ? this.theme.muted(item.label)
        : selected
          ? this.theme.cyan(this.theme.bold(item.label))
          : accent(item.label);
      const detail = item.detail
        ? ` ${this.theme.muted(`— ${truncateText(item.detail, Math.max(16, width - item.label.length - 10))}`)}`
        : '';
      let row = `${arrow} ${mark} ${label}${badge}${detail}`;
      if (selected) row = this.inverse(padAnsi(row, width));
      rendered.push({ line: row, itemIndex: i });
    }
    const start = Math.max(0, overlay.scroll);
    const slice = rendered.slice(start, start + bodyHeight);
    for (let j = 0; j < slice.length; j += 1) {
      const rowInfo = slice[j];
      if (rowInfo.itemIndex === undefined) continue;
      const item = filtered[rowInfo.itemIndex];
      this.pendingModalHits.push({
        line: prelude.length + j,
        action: () => {
          if (!item || item.disabled) return;
          overlay.index = rowInfo.itemIndex!;
          this.removeOverlay(overlay);
          this.runAction(async () => {
            await overlay.onSelect(item);
          });
        },
      });
    }
    return [...prelude, ...slice.map((entry) => entry.line)];
  }

  private buildTextContent(overlay: TextOverlay, width: number): string[] {
    const lines = overlay.rawLines ?? wrapStyledLines(overlay.content, width);
    const bodyHeight = Math.max(3, Math.min(this.rowsForOverlay(), 34) - 4);
    const maxScroll = Math.max(0, lines.length - bodyHeight);
    overlay.scroll = Math.max(0, Math.min(maxScroll, overlay.scroll));
    return lines.slice(overlay.scroll, overlay.scroll + bodyHeight);
  }

  private buildConfirmContent(overlay: ConfirmOverlay, width: number): string[] {
    const lines = wrapStyledLines(overlay.message, width);
    lines.push('');
    const confirmLabel = overlay.confirmLabel ?? 'Confirm';
    lines.push(
      `${this.theme.danger(`[ ${confirmLabel} ]`)}  ${this.theme.muted('[ Cancel ]')}`
    );
    const line = lines.length - 1;
    const confirmWidth = displayWidth(`[ ${confirmLabel} ]`);
    this.pendingModalHits.push({
      line,
      x0: 0,
      x1: confirmWidth,
      action: () => {
        this.removeOverlay(overlay);
        overlay.resolve(true);
      },
    });
    this.pendingModalHits.push({
      line,
      x0: confirmWidth + 2,
      x1: Math.min(width, confirmWidth + 2 + displayWidth('[ Cancel ]')),
      action: () => this.closeTopOverlay(true),
    });
    return lines;
  }

  private buildPermissionContent(overlay: PermissionOverlay, width: number): string[] {
    const p = overlay.permission;
    const lines: string[] = [];
    lines.push(this.theme.bold(p.toolCall.title || p.toolCall.name || 'Tool call'));
    const meta = [p.toolCall.name, p.toolCall.kind, p.toolCall.toolCallId].filter(Boolean).join(' · ');
    if (meta) lines.push(this.theme.muted(meta));
    if (p.toolCall.rawInput !== undefined) {
      const raw = jsonStringify(p.toolCall.rawInput).replace(/\n/g, ' ');
      lines.push(`${this.theme.muted('Input:')} ${this.theme.code(truncateText(raw, Math.max(20, width - 12)))}`);
    }
    lines.push('');
    const options = p.options ?? [];
    if (options.length === 0) {
      lines.push(this.theme.warning('No options provided; pressing Enter will cancel.'));
      const line = lines.length - 1;
      this.pendingModalHits.push({
        line,
        action: () => overlay.resolve({ cancelled: true }),
      });
    }
    for (let i = 0; i < options.length; i += 1) {
      const opt = options[i];
      const selected = i === overlay.selected;
      const allow = opt.kind.startsWith('allow');
      const label = allow ? this.theme.success(opt.name) : this.theme.warning(opt.name);
      const row = `${selected ? this.theme.cyan('›') : ' '} ${i + 1}) ${label} ${this.theme.muted(`(${opt.kind})`)}`;
      lines.push(selected ? this.inverse(padAnsi(row, width)) : row);
      const line = lines.length - 1;
      this.pendingModalHits.push({
        line,
        action: () => {
          overlay.selected = i;
          overlay.resolve({ optionId: opt.optionId });
        },
      });
    }
    return lines;
  }

  private buildDeviceApprovalContent(overlay: DeviceApprovalOverlay, width: number): string[] {
    const req = overlay.request;
    const lines: string[] = [];
    const remaining = Math.max(0, Math.ceil((req.expiresAt - Date.now()) / 1000));
    lines.push(`${this.theme.bold(req.summary)}`);
    lines.push(
      this.theme.muted(
        `tool ${req.tool} · risk ${req.risk} · conversation ${req.conversationId} · ${remaining}s remaining`
      )
    );
    if (req.reason) lines.push(`${this.theme.muted('Reason:')} ${req.reason}`);
    if (req.details) {
      for (const line of wrapStyledLines(req.details, width, (l) => this.theme.code(l)).slice(0, 4)) {
        lines.push(line);
      }
    }
    lines.push('');
    const choices: Array<{ id: DeviceApprovalChoice; label: string; hint: string }> = [
      { id: 'allow_once', label: 'Allow once', hint: 'y' },
      { id: 'allow_chat', label: 'Allow for this chat', hint: 'a' },
      { id: 'deny', label: 'Deny', hint: 'n' },
    ];
    for (let i = 0; i < choices.length; i += 1) {
      const selected = i === overlay.selected;
      const choice = choices[i];
      const label = choice.id === 'deny' ? this.theme.warning(choice.label) : this.theme.success(choice.label);
      const row = `${selected ? this.theme.cyan('›') : ' '} ${i + 1}) ${label} ${this.theme.muted(`(${choice.hint})`)}`;
      lines.push(selected ? this.inverse(padAnsi(row, width)) : row);
      const line = lines.length - 1;
      this.pendingModalHits.push({
        line,
        action: () => {
          overlay.selected = i;
          overlay.resolve(choice.id);
        },
      });
    }
    return lines;
  }

  private buildFilesContent(overlay: FilesOverlay, width: number): string[] {
    const lines: string[] = [];
    lines.push(`${this.theme.muted('Path:')} /${overlay.path}`);
    this.pendingModalHits.push({
      line: 0,
      action: () => {
        this.runAction(() => this.filesGoParent(overlay));
      },
    });
    lines.push('');
    if (overlay.loading) {
      lines.push(this.theme.muted('  Loading…'));
      return lines;
    }
    if (overlay.entries.length === 0) {
      lines.push(this.theme.muted('  Empty directory.'));
      return lines;
    }
    if (overlay.index >= overlay.entries.length) overlay.index = overlay.entries.length - 1;
    if (overlay.index < 0) overlay.index = 0;
    const bodyHeight = Math.max(3, Math.min(this.rowsForOverlay(), 32) - 5);
    if (overlay.index < overlay.scroll) overlay.scroll = overlay.index;
    if (overlay.index >= overlay.scroll + bodyHeight) overlay.scroll = overlay.index - bodyHeight + 1;
    for (let i = overlay.scroll; i < Math.min(overlay.entries.length, overlay.scroll + bodyHeight); i += 1) {
      const entry = overlay.entries[i];
      const selected = i === overlay.index;
      const kind = entry.isDirectory ? this.theme.cyan('[D]') : '   ';
      const size = entry.isDirectory ? '     ' : formatBytes(entry.size).padStart(9);
      const modified = formatRelativeTime(entry.modifiedAt).padStart(7);
      const name = entry.isDirectory ? `${entry.name}/` : entry.name;
      const metaWidth = 18;
      let row = `${selected ? this.theme.cyan('›') : ' '} ${kind} ${name}`;
      row = padAnsi(row, width - metaWidth);
      row += `${this.theme.muted(size)} ${this.theme.muted(modified)}`;
      lines.push(selected ? this.inverse(padAnsi(row, width)) : row);
      const line = lines.length - 1;
      this.pendingModalHits.push({
        line,
        action: () => {
          overlay.index = i;
          this.runAction(() => this.filesOpenEntry(overlay, entry));
        },
      });
    }
    return lines;
  }

  private deviceActionItems(): Array<{
    id: 'enable' | 'disable' | 'attach' | 'settings' | 'activity' | 'stop' | 'refresh';
    label: string;
    detail?: string;
  }> {
    const agent = this.deviceAgent;
    const settings = agent?.getSettings();
    if (!agent || !settings) return [];
    const items: Array<{
      id: 'enable' | 'disable' | 'attach' | 'settings' | 'activity' | 'stop' | 'refresh';
      label: string;
      detail?: string;
    }> = [];
    if (!settings.enabled) {
      items.push({
        id: 'enable',
        label: this.activeConversationId
          ? 'Enable remote control & share this chat'
          : 'Enable remote control',
      });
    } else {
      items.push({ id: 'disable', label: 'Disable remote control' });
      if (this.activeConversationId) {
        const attached = agent.isAttached(this.activeConversationId);
        items.push({
          id: 'attach',
          label: attached
            ? 'Detach this device from this chat'
            : 'Share this chat with this device',
        });
      }
    }
    items.push({
      id: 'settings',
      label: 'Remote control settings',
      detail: `approval ${settings.approvalMode}`,
    });
    items.push({
      id: 'activity',
      label: 'Activity log',
      detail: `${this.deviceActivity.length} entries`,
    });
    items.push({ id: 'stop', label: 'Stop all calls & detach all chats' });
    items.push({ id: 'refresh', label: 'Refresh status' });
    return items;
  }

  private runDeviceAction(actionId: string): void {
    const agent = this.deviceAgent;
    if (!agent) return;
    const settings = agent.getSettings();
    if (actionId === 'enable') {
      agent.updateSettings({ enabled: true });
      this.pendingAutoAttachId = this.activeConversationId;
      this.setToast(
        this.activeConversationId
          ? 'Enabling remote control and sharing this chat…'
          : 'Remote control enabled. Send a message, then choose Share this chat.',
        'info',
        3500
      );
      return;
    }
    if (actionId === 'disable') {
      this.pendingAutoAttachId = null;
      agent.updateSettings({ enabled: false });
      this.setToast('Remote control disabled.', 'info', 2000);
      return;
    }
    if (actionId === 'attach') {
      if (!settings.enabled) {
        this.setToast('Enable remote control first.', 'warning');
        return;
      }
      if (!agent.isRegistered()) {
        this.setToast('Device is still registering — wait until it says ready.', 'warning');
        return;
      }
      if (!this.activeConversationId) {
        this.setToast('Send a message first to create a chat.', 'warning');
        return;
      }
      const attached = agent.toggleAttach(this.activeConversationId);
      this.setToast(
        attached
          ? `Shared with ${this.activeConversationId}. Waiting for server confirmation…`
          : `Detached from ${this.activeConversationId}.`,
        'success',
        2500
      );
      return;
    }
    if (actionId === 'settings') {
      this.openRemoteControlSettingsForm();
      return;
    }
    if (actionId === 'activity') {
      this.openText('Remote control activity', this.buildDeviceActivityText(), 'Esc close');
      return;
    }
    if (actionId === 'stop') {
      agent.stopAll();
      this.setToast('Stopped all remote calls and detached every chat.', 'success');
      return;
    }
    if (actionId === 'refresh') {
      agent.refreshRegistration();
      this.setToast('Refreshing device status…', 'info', 1500);
    }
  }

  private buildDevicesContent(overlay: DevicesOverlay, width: number): string[] {
    const agent = this.deviceAgent;
    const settings = agent?.getSettings();
    const lines: string[] = [];
    if (!agent || !settings) {
      return [this.theme.muted('Remote control is not initialized.')];
    }
    const actions = this.deviceActionItems();
    if (overlay.index >= actions.length) overlay.index = actions.length - 1;
    if (overlay.index < 0) overlay.index = 0;
    const support = agent.getPlatformSupport();
    const tools = getSupportedTools(settings, platformFromNode(), support).map((t) => t.name);
    const attached = agent.getAttachedConversationIds();
    const status = !settings.enabled
      ? this.theme.muted('off')
      : agent.isRegistered()
        ? this.theme.success('● registered and online')
        : this.theme.warning('◐ registering…');
    lines.push(`${this.theme.bold(settings.name)}  ${status}`);
    lines.push(
      this.theme.muted(
        `${tools.length} tools (${tools.slice(0, 4).join(', ')}${tools.length > 4 ? ', …' : ''}) · ${settings.approvalMode} · dir ${settings.workingDir}`
      )
    );
    lines.push(
      attached.length > 0
        ? `${this.theme.muted('Shared with:')} ${attached
            .map((id) => (id === this.activeConversationId ? this.theme.cyan(`${id} (this chat)`) : id))
            .join(', ')}`
        : this.theme.muted('Not shared with any chat')
    );
    if (this.deviceRejectReason) {
      lines.push(this.theme.danger(`Server rejected registration: ${this.deviceRejectReason}`));
    }
    lines.push('');
    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i];
      const selected = i === overlay.index;
      const arrow = selected ? this.theme.cyan('›') : ' ';
      const label = selected
        ? this.theme.cyan(this.theme.bold(action.label))
        : action.id === 'disable' || action.id === 'stop'
          ? this.theme.danger(action.label)
          : action.id === 'enable' || action.id === 'attach'
            ? this.theme.mint(action.label)
            : action.label;
      const detail = action.detail ? ` ${this.theme.muted(`— ${action.detail}`)}` : '';
      let row = `${arrow} ${label}${detail}`;
      if (selected) row = this.inverse(padAnsi(row, width));
      lines.push(row);
      const line = lines.length - 1;
      this.pendingModalHits.push({
        line,
        action: () => {
          overlay.index = i;
          this.runDeviceAction(action.id);
        },
      });
    }
    return lines;
  }

  private buildDeviceActivityText(): string {
    if (this.deviceActivity.length === 0) return 'No remote control activity yet.';
    const lines: string[] = [];
    for (const entry of this.deviceActivity.slice(0, 120)) {
      lines.push(
        `${formatDateTime(entry.timestamp)}  ${entry.status.toUpperCase().padEnd(9)}  ${entry.tool}  [${entry.decision}]  ${entry.conversationId}`
      );
      lines.push(`  args: ${entry.argsSummary}`);
      if (entry.error) lines.push(`  error: ${entry.error}`);
      if (entry.durationMs !== undefined) lines.push(`  duration: ${entry.durationMs}ms`);
    }
    return lines.join('\n');
  }
  private rowsForOverlay(): number {
    return this.screen.rows;
  }

  private filteredPickerItems(overlay: PickerOverlay): PickerItem[] {
    const needle = overlay.query.trim().toLowerCase();
    if (!needle) return overlay.items;
    return overlay.items.filter(
      (item) =>
        item.label.toLowerCase().includes(needle) ||
        item.id.toLowerCase().includes(needle) ||
        (item.detail ?? '').toLowerCase().includes(needle) ||
        (item.group ?? '').toLowerCase().includes(needle)
    );
  }

  private openForm(
    title: string,
    fields: FormFieldSpec[],
    submit: (values: FormValues) => Promise<string | null | void> | string | null | void,
    options: { description?: string; submitLabel?: string; cancel?: () => void } = {}
  ): FormOverlay {
    const overlay: FormOverlay = {
      kind: 'form',
      title,
      description: options.description,
      fields: makeFormFields(fields),
      active: 0,
      scroll: 0,
      submitLabel: options.submitLabel,
      submit,
      cancel: options.cancel,
    };
    this.pushOverlay(overlay);
    return overlay;
  }

  private openPicker(
    title: string,
    items: PickerItem[],
    onSelect: (item: PickerItem) => Promise<void> | void,
    options: {
      description?: string;
      footer?: string;
      searchable?: boolean;
      onCancel?: () => void;
      initialIndex?: number;
    } = {}
  ): PickerOverlay {
    const overlay: PickerOverlay = {
      kind: 'picker',
      title,
      description: options.description,
      items,
      index: options.initialIndex ?? 0,
      scroll: 0,
      query: '',
      searchable: options.searchable ?? items.length > 10,
      footer: options.footer,
      onSelect,
      onCancel: options.onCancel,
    };
    this.pushOverlay(overlay);
    return overlay;
  }

  private openText(title: string, content: string, footer?: string, rawLines?: string[]): TextOverlay {
    const overlay: TextOverlay = {
      kind: 'text',
      title,
      content,
      scroll: 0,
      footer,
      rawLines,
    };
    this.pushOverlay(overlay);
    return overlay;
  }

  private confirm(title: string, message: string, danger = false): Promise<boolean> {
    return new Promise((resolvePromise) => {
      const overlay: ConfirmOverlay = {
        kind: 'confirm',
        title,
        message,
        danger,
        resolve: (ok) => resolvePromise(ok),
      };
      this.pushOverlay(overlay);
    });
  }

  private runAction(fn: () => Promise<void> | void): void {
    void (async () => {
      try {
        await fn();
      } catch (err) {
        this.setToast(errorText(err), 'error', 6000);
      } finally {
        this.requestRender();
      }
    })();
  }

  private handleKey(str: string, key: KeyInfo): void {
    if (this.closed) return;
    if (key.mouse) {
      this.handleMouse(key.mouse);
      this.requestRender();
      return;
    }
    if (key.paste) {
      this.handlePaste(str);
      this.requestRender();
      return;
    }
    if (key.ctrl && key.name === 'q') {
      this.shutdown(0);
      return;
    }
    const overlay = this.overlays[this.overlays.length - 1];
    if (overlay) {
      this.handleOverlayKey(overlay, str, key);
    } else {
      this.handleMainKey(str, key);
    }
    this.requestRender();
  }

  private handleMouse(event: MouseEvent): void {
    const overlay = this.overlays[this.overlays.length - 1];
    if (overlay) {
      if (event.button === 'wheelUp' || event.button === 'wheelDown') {
        this.handleOverlayKey(overlay, '', {
          name: event.button === 'wheelUp' ? 'up' : 'down',
        });
        return;
      }
      if (event.action !== 'press') return;
      const x = event.x;
      const y = event.y;
      const matches = this.hits.filter(
        (hit) => hit.modal && x >= hit.x0 && x <= hit.x1 && y >= hit.y0 && y <= hit.y1
      );
      if (matches.length > 0) matches[matches.length - 1].action();
      return;
    }
    if (event.button === 'wheelUp' || event.button === 'wheelDown') {
      const direction = event.button === 'wheelUp' ? 1 : -1;
      if (
        this.layout.sidebarWidth > 0 &&
        event.x < this.layout.sidebarWidth &&
        event.y >= this.layout.mainTop
      ) {
        const list = this.filteredConversations();
        this.sidebarIndex = Math.max(
          0,
          Math.min(list.length, this.sidebarIndex - direction)
        );
        return;
      }
      if (event.y >= this.layout.mainTop && event.y < this.layout.composerTop) {
        this.chatAutoScroll = false;
        this.chatScroll = Math.max(0, this.chatScroll + direction * 3);
        if (this.chatScroll === 0) this.chatAutoScroll = true;
      }
      return;
    }
    if (event.action !== 'press') return;
    const x = event.x;
    const y = event.y;
    const matches = this.hits.filter(
      (hit) => !hit.modal && x >= hit.x0 && x <= hit.x1 && y >= hit.y0 && y <= hit.y1
    );
    if (matches.length > 0) matches[matches.length - 1].action();
  }

  private handlePaste(text: string): void {
    if (!text) return;
    const overlay = this.overlays[this.overlays.length - 1];
    if (overlay) {
      if (overlay.kind === 'form') {
        const field = overlay.fields[overlay.active];
        if (!field || field.type === 'boolean' || field.type === 'select') return;
        const clean =
          field.type === 'textarea' ? text.replace(/\r\n/g, '\n') : text.replace(/[\r\n]+/g, ' ');
        this.insertFormText(field, clean);
        overlay.error = undefined;
        return;
      }
      if (overlay.kind === 'picker' && overlay.searchable) {
        overlay.query += text.replace(/[\r\n]+/g, ' ').trim();
        overlay.index = 0;
        overlay.scroll = 0;
      }
      return;
    }
    if (this.focus === 'composer') {
      this.insertComposer(text.replace(/\r\n/g, '\n'));
    }
  }

  private isEnter(key: KeyInfo): boolean {
    return key.name === 'return' || key.name === 'enter';
  }

  private handleMainKey(str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    if (str && str !== 'g') this.pendingG = false;
    if (name === 'f1') {
      this.openHelp();
      return;
    }
    if (name === 'f2') {
      this.openModelPicker(false);
      return;
    }
    if (name === 'f3') {
      this.openChatSettings();
      return;
    }
    if (name === 'f4') {
      this.openDevicesOverlay();
      return;
    }
    if (name === 'f5') {
      this.openFilesForActive();
      return;
    }
    if (name === 'f6') {
      this.openArtifactsPicker();
      return;
    }
    if (name === 'f7') {
      this.openContextOverlay();
      return;
    }
    if (name === 'f8') {
      this.openSettingsHub();
      return;
    }
    if (name === 'f9') {
      if (this.user?.role === 'admin') this.openAdminHub();
      else this.setToast('Administrator access is required.', 'warning');
      return;
    }
    if (key.ctrl && name === 'k') {
      this.openCommandPalette();
      return;
    }
    if (key.ctrl && name === 'r') {
      this.runAction(async () => {
        await this.refreshAll();
        this.setToast('Refreshed.', 'success', 1500);
      });
      return;
    }
    if (key.ctrl && name === 'b') {
      this.sidebarHidden = !this.sidebarHidden;
      return;
    }
    if (key.ctrl && name === 'c') {
      if (this.activeTurn) this.cancelActiveTurn();
      else this.shutdown(0);
      return;
    }

    if (this.focus !== 'composer' && !key.ctrl && !key.meta && (name === 'space' || str === ' ')) {
      this.openCommandPalette();
      return;
    }
    if (this.focus !== 'composer' && !key.ctrl && !key.meta && str === '?') {
      this.openHelp();
      return;
    }
    if (this.focus !== 'composer' && !key.ctrl && !key.meta && str === ':') {
      this.openCommandPalette();
      return;
    }
    if (this.focus === 'sidebar') {
      this.handleSidebarKey(str, key);
      return;
    }
    if (this.focus === 'chat') {
      this.handleChatKey(str, key);
      return;
    }
    this.handleComposerKey(str, key);
  }

  private consumeGG(str: string): boolean {
    if (str === 'g') {
      if (this.pendingG) {
        this.pendingG = false;
        return true;
      }
      this.pendingG = true;
      return false;
    }
    this.pendingG = false;
    return false;
  }

  private openSidebarFilterForm(): void {
    this.openForm(
      'Filter conversations',
      [{ key: 'filter', label: 'Title or id contains', type: 'text', value: this.sidebarFilter }],
      (values) => {
        this.sidebarFilter = String(values.filter ?? '').trim();
        this.sidebarIndex = 0;
        this.sidebarScroll = 0;
      },
      { submitLabel: 'Apply filter' }
    );
  }

  private handleSidebarKey(str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    const list = this.filteredConversations();
    const maxIndex = list.length;
    const conv = this.sidebarIndex > 0 ? list[this.sidebarIndex - 1] : null;
    const gg = this.consumeGG(str);
    if (gg) {
      this.sidebarIndex = 0;
      return;
    }
    if (str === 'g') return;
    if (name === 'up' || str === 'k') {
      this.sidebarIndex = Math.max(0, this.sidebarIndex - 1);
      return;
    }
    if (name === 'down' || str === 'j') {
      this.sidebarIndex = Math.min(maxIndex, this.sidebarIndex + 1);
      return;
    }
    if (name === 'pageup') {
      this.sidebarIndex = Math.max(0, this.sidebarIndex - 8);
      return;
    }
    if (name === 'pagedown') {
      this.sidebarIndex = Math.min(maxIndex, this.sidebarIndex + 8);
      return;
    }
    if (name === 'home') {
      this.sidebarIndex = 0;
      return;
    }
    if (name === 'end' || str === 'G') {
      this.sidebarIndex = maxIndex;
      return;
    }
    if (name === 'tab') {
      this.focus = key.shift ? 'chat' : 'composer';
      return;
    }
    if (name === 'escape') {
      if (this.sidebarFilter) this.sidebarFilter = '';
      else this.focus = 'chat';
      return;
    }
    if (name === 'return' || name === 'enter' || str === 'l') {
      if (this.sidebarIndex === 0) {
        this.newConversationDraft();
        return;
      }
      if (conv) {
        this.runAction(async () => {
          await this.openConversation(conv.id);
          this.focus = str === 'l' ? 'chat' : 'composer';
        });
      }
      return;
    }
    if (str === 'i' || str === 'a') {
      this.focus = 'composer';
      return;
    }
    if (str === 'n') {
      this.newConversationDraft();
      return;
    }
    if (str === '/') {
      this.openSidebarFilterForm();
      return;
    }
    if (str === 'P') {
      this.openProjectFilterPicker();
      return;
    }
    if (str === ':' && !key.ctrl && !key.meta) {
      this.openCommandPalette();
      return;
    }
    if (str === '?') {
      this.openHelp();
      return;
    }
    if (!conv) return;
    if (str === 'p') {
      this.runAction(async () => {
        const updated = await this.api.patchConversation(conv.id, { pinned: !conv.pinned });
        this.upsertConversation(updated);
        if (updated.id === this.activeConversationId) this.conversation = updated;
      });
      return;
    }
    if (str === 'r') {
      this.openForm(
        'Rename conversation',
        [{ key: 'title', label: 'Title', type: 'text', value: conv.title, required: true }],
        async (values) => {
          const updated = await this.api.patchConversation(conv.id, {
            title: String(values.title).trim(),
          });
          this.upsertConversation(updated);
          if (updated.id === this.activeConversationId) this.conversation = updated;
        },
        { submitLabel: 'Rename' }
      );
      return;
    }
    if (str === 'd') {
      this.runAction(async () => {
        const ok = await this.confirm(
          'Delete conversation',
          `Delete "${conv.title}" (${conv.id}) and its container? This cannot be undone.`,
          true
        );
        if (!ok) return;
        await this.api.deleteConversation(conv.id);
        this.conversations = this.conversations.filter((c) => c.id !== conv.id);
        if (conv.id === this.activeConversationId) this.newConversationDraft();
        this.sidebarIndex = Math.max(
          0,
          Math.min(this.sidebarIndex, this.filteredConversations().length)
        );
      });
      return;
    }
    if (str === 'e') {
      this.runAction(async () => {
        const updated = await this.api.endConversation(conv.id);
        this.upsertConversation(updated);
        if (updated.id === this.activeConversationId) this.conversation = updated;
        this.setToast(`Ended chat session for ${conv.id}.`, 'success');
      });
      return;
    }
    if (str === 'c') {
      this.cancelConversation(conv.id);
      return;
    }
  }

  private handleChatKey(str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    const page = Math.max(3, this.screen.rows - 14);
    const gg = this.consumeGG(str);
    if (gg) {
      this.chatAutoScroll = false;
      this.chatScroll = 999999;
      return;
    }
    if (str === 'g') return;
    if (name === 'tab') {
      this.focus = key.shift ? 'composer' : 'composer';
      return;
    }
    if (name === 'escape') {
      if (this.activeTurn) this.cancelActiveTurn();
      else this.focus = 'composer';
      return;
    }
    if (str === 'i' || str === 'l' || name === 'return' || name === 'enter') {
      this.focus = 'composer';
      return;
    }
    if (str === 'h') {
      if (!this.sidebarHidden && this.screen.cols >= 72) this.focus = 'sidebar';
      else this.focus = 'composer';
      return;
    }
    if (str === ':' && !key.ctrl && !key.meta) {
      this.openCommandPalette();
      return;
    }
    if (str === '?') {
      this.openHelp();
      return;
    }
    if (str === '/') {
      this.openSidebarFilterForm();
      return;
    }
    if (name === 'up' || str === 'k') {
      this.chatAutoScroll = false;
      this.chatScroll += 1;
      return;
    }
    if (name === 'down' || str === 'j') {
      this.chatAutoScroll = false;
      this.chatScroll = Math.max(0, this.chatScroll - 1);
      if (this.chatScroll === 0) this.chatAutoScroll = true;
      return;
    }
    if (name === 'pageup') {
      this.chatAutoScroll = false;
      this.chatScroll += page;
      return;
    }
    if (name === 'pagedown') {
      this.chatAutoScroll = false;
      this.chatScroll = Math.max(0, this.chatScroll - page);
      if (this.chatScroll === 0) this.chatAutoScroll = true;
      return;
    }
    if (name === 'home') {
      this.chatAutoScroll = false;
      this.chatScroll = 999999;
      return;
    }
    if (name === 'end' || str === 'G') {
      this.chatAutoScroll = true;
      this.chatScroll = 0;
      return;
    }
  }

  private handleComposerKey(str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    if (name === 'tab') {
      if (this.sidebarHidden || this.screen.cols < 72) {
        this.focus = key.shift ? 'chat' : 'chat';
      } else {
        this.focus = key.shift ? 'chat' : 'sidebar';
      }
      return;
    }
    if (name === 'escape') {
      if (this.activeTurn) this.cancelActiveTurn();
      else this.focus = 'chat';
      return;
    }
    if ((key.meta && this.isEnter(key)) || (key.ctrl && name === 'j')) {
      this.insertComposer('\n');
      return;
    }
    if (this.isEnter(key) && !key.shift) {
      this.sendComposerPrompt();
      return;
    }
    if (key.ctrl && name === 'u') {
      this.composerValue = this.composerValue.slice(this.composerCursor);
      this.composerCursor = 0;
      return;
    }
    if (key.ctrl && name === 'a') {
      this.composerCursor = 0;
      return;
    }
    if (key.ctrl && name === 'e') {
      this.composerCursor = this.composerValue.length;
      return;
    }
    if (key.ctrl && name === 'w') {
      const before = this.composerValue.slice(0, this.composerCursor);
      const after = this.composerValue.slice(this.composerCursor);
      const next = before.replace(/\S*\s*$/, '');
      this.composerValue = `${next}${after}`;
      this.composerCursor = next.length;
      return;
    }
    if (name === 'backspace') {
      if (this.composerCursor > 0) {
        this.composerValue =
          this.composerValue.slice(0, this.composerCursor - 1) +
          this.composerValue.slice(this.composerCursor);
        this.composerCursor -= 1;
      }
      return;
    }
    if (name === 'delete') {
      if (this.composerCursor < this.composerValue.length) {
        this.composerValue =
          this.composerValue.slice(0, this.composerCursor) +
          this.composerValue.slice(this.composerCursor + 1);
      }
      return;
    }
    if (name === 'left') {
      this.composerCursor = Math.max(0, this.composerCursor - 1);
      return;
    }
    if (name === 'right') {
      this.composerCursor = Math.min(this.composerValue.length, this.composerCursor + 1);
      return;
    }
    if (name === 'home') {
      const lineStart = this.composerValue.lastIndexOf('\n', this.composerCursor - 1) + 1;
      this.composerCursor = lineStart;
      return;
    }
    if (name === 'end') {
      const nextNl = this.composerValue.indexOf('\n', this.composerCursor);
      this.composerCursor = nextNl === -1 ? this.composerValue.length : nextNl;
      return;
    }
    if (name === 'up' && !this.composerValue.includes('\n')) {
      if (this.composerHistory.length > 0) {
        this.composerHistoryIndex = Math.max(0, this.composerHistoryIndex - 1);
        this.composerValue = this.composerHistory[this.composerHistoryIndex] ?? '';
        this.composerCursor = this.composerValue.length;
      }
      return;
    }
    if (name === 'down' && !this.composerValue.includes('\n')) {
      if (this.composerHistoryIndex < this.composerHistory.length - 1) {
        this.composerHistoryIndex += 1;
        this.composerValue = this.composerHistory[this.composerHistoryIndex] ?? '';
      } else {
        this.composerHistoryIndex = this.composerHistory.length;
        this.composerValue = '';
      }
      this.composerCursor = this.composerValue.length;
      return;
    }
    if (name === 'pageup' || name === 'pagedown') {
      this.chatAutoScroll = false;
      this.chatScroll = Math.max(0, this.chatScroll + (name === 'pageup' ? 10 : -10));
      return;
    }
    if (str && !key.ctrl && !key.meta && name !== 'escape') {
      const cleaned = str.replace(/\t/g, '  ').replace(/\r/g, '');
      if (cleaned) this.insertComposer(cleaned);
    }
  }

  private insertComposer(text: string): void {
    this.composerValue =
      this.composerValue.slice(0, this.composerCursor) +
      text +
      this.composerValue.slice(this.composerCursor);
    this.composerCursor += text.length;
  }

  private handleOverlayKey(overlay: Overlay, str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    if (name === 'escape') {
      this.closeTopOverlay(true);
      return;
    }
    switch (overlay.kind) {
      case 'form':
        this.handleFormKey(overlay, str, key);
        return;
      case 'picker':
        this.handlePickerKey(overlay, str, key);
        return;
      case 'text':
        this.handleTextKey(overlay, str, key);
        return;
      case 'confirm':
        if (str === 'y' || str === 'Y' || this.isEnter(key)) {
          const resolve = overlay.resolve;
          this.removeOverlay(overlay);
          resolve(true);
        } else if (str === 'n' || str === 'N') {
          this.closeTopOverlay(true);
        }
        return;
      case 'permission':
        this.handlePermissionKey(overlay, str, key);
        return;
      case 'deviceApproval':
        this.handleDeviceApprovalKey(overlay, str, key);
        return;
      case 'files':
        this.handleFilesKey(overlay, str, key);
        return;
      case 'devices':
        this.handleDevicesKey(overlay, str, key);
        return;
    }
  }

  private handleFormKey(overlay: FormOverlay, str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    const field = overlay.fields[overlay.active];
    if (!field) return;
    if ((key.ctrl && name === 's') || (key.ctrl && name === 'return')) {
      this.runAction(() => this.submitForm(overlay));
      return;
    }
    if (name === 'tab') {
      this.moveFormField(overlay, key.shift ? -1 : 1);
      return;
    }
    if (name === 'up') {
      if (field.type === 'select') {
        this.cycleSelect(field, -1);
      } else {
        this.moveFormField(overlay, -1);
      }
      return;
    }
    if (name === 'down') {
      if (field.type === 'select') {
        this.cycleSelect(field, 1);
      } else {
        this.moveFormField(overlay, 1);
      }
      return;
    }
    if (field.type === 'boolean') {
      if (str === ' ' || this.isEnter(key) || name === 'left' || name === 'right') {
        field.value = !Boolean(field.value);
      }
      return;
    }
    if (field.type === 'select') {
      if (name === 'left') this.cycleSelect(field, -1);
      else if (name === 'right' || str === ' ') this.cycleSelect(field, 1);
      else if (this.isEnter(key)) this.moveFormField(overlay, 1);
      return;
    }
    if (field.type === 'textarea' && this.isEnter(key) && !key.ctrl && !key.meta) {
      this.insertFormText(field, '\n');
      return;
    }
    if (this.isEnter(key) && field.type !== 'textarea') {
      if (overlay.active >= overlay.fields.length - 1) {
        this.runAction(() => this.submitForm(overlay));
      } else {
        this.moveFormField(overlay, 1);
      }
      return;
    }
    if (name === 'backspace') {
      const value = String(field.value ?? '');
      const cursor = field.cursor ?? value.length;
      if (cursor > 0) {
        field.value = value.slice(0, cursor - 1) + value.slice(cursor);
        field.cursor = cursor - 1;
      }
      return;
    }
    if (name === 'delete') {
      const value = String(field.value ?? '');
      const cursor = field.cursor ?? value.length;
      if (cursor < value.length) {
        field.value = value.slice(0, cursor) + value.slice(cursor + 1);
      }
      return;
    }
    if (name === 'left') {
      const value = String(field.value ?? '');
      field.cursor = Math.max(0, (field.cursor ?? value.length) - 1);
      return;
    }
    if (name === 'right') {
      const value = String(field.value ?? '');
      field.cursor = Math.min(value.length, (field.cursor ?? value.length) + 1);
      return;
    }
    if (name === 'home') {
      const value = String(field.value ?? '');
      const cursor = field.cursor ?? value.length;
      const lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
      field.cursor = lineStart;
      return;
    }
    if (name === 'end') {
      const value = String(field.value ?? '');
      const cursor = field.cursor ?? value.length;
      const nextNl = value.indexOf('\n', cursor);
      field.cursor = nextNl === -1 ? value.length : nextNl;
      return;
    }
    if (key.ctrl && name === 'u') {
      const value = String(field.value ?? '');
      const cursor = field.cursor ?? value.length;
      field.value = value.slice(cursor);
      field.cursor = 0;
      return;
    }
    if (str && !key.ctrl && !key.meta && name !== 'escape') {
      const cleaned = str.replace(/\r/g, '');
      if (cleaned) this.insertFormText(field, cleaned);
    }
  }

  private insertFormText(field: FormFieldState, text: string): void {
    const value = String(field.value ?? '');
    const cursor = Math.max(0, Math.min(value.length, field.cursor ?? value.length));
    field.value = value.slice(0, cursor) + text + value.slice(cursor);
    field.cursor = cursor + text.length;
    if (field.value !== undefined) {
      const activeOverlay = this.overlays[this.overlays.length - 1];
      if (activeOverlay?.kind === 'form') activeOverlay.error = undefined;
    }
  }

  private moveFormField(overlay: FormOverlay, delta: number): void {
    const next = Math.max(0, Math.min(overlay.fields.length - 1, overlay.active + delta));
    overlay.active = next;
    overlay.error = undefined;
    const field = overlay.fields[next];
    if (field && field.type !== 'boolean' && field.cursor === undefined) {
      field.cursor = String(field.value ?? '').length;
    }
  }

  private cycleSelect(field: FormFieldState, delta: number): void {
    const options = field.options ?? [];
    if (options.length === 0) return;
    const idx = options.findIndex((o) => o.value === String(field.value));
    const next = (Math.max(-1, idx) + delta + options.length) % options.length;
    field.value = options[next].value;
  }

  private async submitForm(overlay: FormOverlay): Promise<void> {
    const values: FormValues = {};
    for (const field of overlay.fields) {
      if (field.type === 'boolean') {
        values[field.key] = Boolean(field.value);
      } else {
        const raw = String(field.value ?? '');
        if (field.required && !raw.trim()) {
          overlay.error = `${field.label} is required.`;
          this.requestRender();
          return;
        }
        if (field.type === 'number') {
          const num = Number(raw);
          if (!Number.isFinite(num)) {
            overlay.error = `${field.label} must be a number.`;
            this.requestRender();
            return;
          }
          values[field.key] = String(num);
        } else {
          values[field.key] = raw;
        }
      }
    }
    overlay.error = undefined;
    this.requestRender();
    try {
      const result = await overlay.submit(values);
      if (typeof result === 'string' && result) {
        overlay.error = result;
        this.requestRender();
        return;
      }
      this.removeOverlay(overlay);
    } catch (err) {
      overlay.error = errorText(err);
      this.requestRender();
    }
  }

  private handlePickerKey(overlay: PickerOverlay, str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    const items = this.filteredPickerItems(overlay);
    if (!overlay.searchable) {
      const gg = this.consumeGG(str);
      if (gg) {
        overlay.index = 0;
        return;
      }
      if (str === 'g') return;
      if (str === 'G') {
        overlay.index = Math.max(0, items.length - 1);
        return;
      }
      if (str === 'j') {
        overlay.index = Math.min(Math.max(0, items.length - 1), overlay.index + 1);
        return;
      }
      if (str === 'k') {
        overlay.index = Math.max(0, overlay.index - 1);
        return;
      }
    }
    if (overlay.searchable) {
      if (str && !key.ctrl && !key.meta && name !== 'escape' && !this.isEnter(key)) {
        overlay.query += str.replace(/[\r\n]/g, '');
        overlay.index = 0;
        overlay.scroll = 0;
        return;
      }
      if (name === 'backspace') {
        overlay.query = overlay.query.slice(0, -1);
        overlay.index = 0;
        overlay.scroll = 0;
        return;
      }
    }
    if (name === 'up') {
      overlay.index = Math.max(0, overlay.index - 1);
      return;
    }
    if (name === 'down') {
      overlay.index = Math.min(Math.max(0, items.length - 1), overlay.index + 1);
      return;
    }
    if (name === 'pageup') {
      overlay.index = Math.max(0, overlay.index - 8);
      return;
    }
    if (name === 'pagedown') {
      overlay.index = Math.min(Math.max(0, items.length - 1), overlay.index + 8);
      return;
    }
    if (name === 'home') {
      overlay.index = 0;
      return;
    }
    if (name === 'end') {
      overlay.index = Math.max(0, items.length - 1);
      return;
    }
    if (this.isEnter(key)) {
      const item = items[overlay.index];
      if (!item || item.disabled) return;
      this.removeOverlay(overlay);
      this.runAction(async () => {
        await overlay.onSelect(item);
      });
    }
  }

  private handleTextKey(overlay: TextOverlay, str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    const gg = this.consumeGG(str);
    if (gg) {
      overlay.scroll = 0;
      return;
    }
    if (str === 'g') return;
    if (str === 'G') {
      overlay.scroll = 999999;
      return;
    }
    if (name === 'up' || str === 'k') overlay.scroll = Math.max(0, overlay.scroll - 1);
    else if (name === 'down' || str === 'j') overlay.scroll += 1;
    else if (name === 'pageup') overlay.scroll = Math.max(0, overlay.scroll - 15);
    else if (name === 'pagedown') overlay.scroll += 15;
    else if (name === 'home') overlay.scroll = 0;
    else if (name === 'end' || str === 'G') overlay.scroll = 999999;
  }

  private handlePermissionKey(overlay: PermissionOverlay, str: string, key: KeyInfo): void {
    const options = overlay.permission.options ?? [];
    const name = key.name ?? '';
    if (options.length === 0) {
      if (this.isEnter(key)) overlay.resolve({ cancelled: true });
      return;
    }
    if (name === 'up' || str === 'k') {
      overlay.selected = (overlay.selected - 1 + options.length) % options.length;
      return;
    }
    if (name === 'down' || str === 'j') {
      overlay.selected = (overlay.selected + 1) % options.length;
      return;
    }
    if (this.isEnter(key)) {
      const opt = options[overlay.selected];
      overlay.resolve(opt ? { optionId: opt.optionId } : { cancelled: true });
      return;
    }
    const lower = str.toLowerCase();
    const findKind = (kindPrefix: string) => options.find((o) => o.kind.startsWith(kindPrefix));
    if (lower === 'y' || lower === 'yes') {
      const opt = findKind('allow_once') ?? findKind('allow');
      overlay.resolve(opt ? { optionId: opt.optionId } : { cancelled: true });
      return;
    }
    if (lower === 'a') {
      const opt = findKind('allow_always') ?? findKind('allow');
      overlay.resolve(opt ? { optionId: opt.optionId } : { cancelled: true });
      return;
    }
    if (lower === 'n' || lower === 'no') {
      const opt = findKind('reject');
      overlay.resolve(opt ? { optionId: opt.optionId } : { cancelled: true });
      return;
    }
    if (/^[1-9]$/.test(str)) {
      const opt = options[Number(str) - 1];
      if (opt) overlay.resolve({ optionId: opt.optionId });
    }
  }

  private handleDeviceApprovalKey(
    overlay: DeviceApprovalOverlay,
    str: string,
    key: KeyInfo
  ): void {
    const name = key.name ?? '';
    if (name === 'up' || str === 'k') {
      overlay.selected = (overlay.selected + 2) % 3;
      return;
    }
    if (name === 'down' || str === 'j') {
      overlay.selected = (overlay.selected + 1) % 3;
      return;
    }
    if (this.isEnter(key)) {
      overlay.resolve((['allow_once', 'allow_chat', 'deny'] as DeviceApprovalChoice[])[overlay.selected]);
      return;
    }
    const lower = str.toLowerCase();
    if (lower === 'y') overlay.resolve('allow_once');
    else if (lower === 'a') overlay.resolve('allow_chat');
    else if (lower === 'n') overlay.resolve('deny');
    else if (str === '1') overlay.resolve('allow_once');
    else if (str === '2') overlay.resolve('allow_chat');
    else if (str === '3') overlay.resolve('deny');
  }

  private handleFilesKey(overlay: FilesOverlay, str: string, key: KeyInfo): void {
    const name = key.name ?? '';
    const gg = this.consumeGG(str);
    if (gg) {
      overlay.index = 0;
      return;
    }
    if (str === 'g') return;
    if (str === 'G') {
      overlay.index = Math.max(0, overlay.entries.length - 1);
      return;
    }
    if (name === 'up' || str === 'k') {
      overlay.index = Math.max(0, overlay.index - 1);
      return;
    }
    if (name === 'down' || str === 'j') {
      overlay.index = Math.min(Math.max(0, overlay.entries.length - 1), overlay.index + 1);
      return;
    }
    if (name === 'pageup') {
      overlay.index = Math.max(0, overlay.index - 10);
      return;
    }
    if (name === 'pagedown') {
      overlay.index = Math.min(Math.max(0, overlay.entries.length - 1), overlay.index + 10);
      return;
    }
    if (name === 'backspace' || name === 'left') {
      this.runAction(() => this.filesGoParent(overlay));
      return;
    }
    if (this.isEnter(key)) {
      const entry = overlay.entries[overlay.index];
      if (!entry) return;
      this.runAction(() => this.filesOpenEntry(overlay, entry));
      return;
    }
    if (str === 'n') {
      this.filesNewFileForm(overlay);
      return;
    }
    if (str === 'm') {
      this.filesNewFolderForm(overlay);
      return;
    }
    if (str === 'u') {
      this.filesUploadForm(overlay);
      return;
    }
    if (str === 'd') {
      const entry = overlay.entries[overlay.index];
      if (!entry) return;
      this.runAction(async () => {
        const ok = await this.confirm(
          'Delete file',
          `Delete /${entry.path}${entry.isDirectory ? ' and its contents' : ''}?`,
          true
        );
        if (!ok) return;
        if (overlay.scope === 'project') await this.api.deleteProjectFile(overlay.targetId, entry.path);
        else await this.api.deleteWorkspaceFile(overlay.targetId, entry.path);
        await this.reloadFilesOverlay(overlay);
        this.setToast(`Deleted ${entry.path}`, 'success');
      });
      return;
    }
    if (str === 'r') {
      this.runAction(() => this.reloadFilesOverlay(overlay));
    }
  }

  private handleDevicesKey(overlay: DevicesOverlay, str: string, key: KeyInfo): void {
    const actions = this.deviceActionItems();
    if (actions.length === 0) return;
    if (overlay.index >= actions.length) overlay.index = actions.length - 1;
    const name = key.name ?? '';
    if (name === 'up' || str === 'k') {
      overlay.index = Math.max(0, overlay.index - 1);
      return;
    }
    if (name === 'down' || str === 'j') {
      overlay.index = Math.min(actions.length - 1, overlay.index + 1);
      return;
    }
    if (name === 'home' || str === 'g') {
      overlay.index = 0;
      return;
    }
    if (name === 'end' || str === 'G') {
      overlay.index = actions.length - 1;
      return;
    }
    if (this.isEnter(key)) {
      this.runDeviceAction(actions[overlay.index].id);
      return;
    }
    if (str === 'e') this.runDeviceAction(this.deviceAgent?.getSettings().enabled ? 'disable' : 'enable');
    else if (str === 'a') this.runDeviceAction('attach');
    else if (str === 's') this.runDeviceAction('settings');
    else if (str === 'l') this.runDeviceAction('activity');
    else if (str === 'x') this.runDeviceAction('stop');
    else if (str === 'r') this.runDeviceAction('refresh');
  }

  private openWelcomeOverlay(errorMessage?: string): void {
    const items: PickerItem[] = [
      { id: 'login', label: 'Sign in', detail: 'Use an existing Ensemble account', accent: 'mint' },
      { id: 'register', label: 'Create account', detail: 'Register a new account on this server' },
      { id: 'server', label: 'Configure server URL', detail: `Current: ${this.serverUrl}` },
    ];
    if (errorMessage) {
      items.unshift({ id: 'error', label: 'Server error', detail: errorMessage, disabled: true, accent: 'red' });
    }
    this.openPicker(
      'Welcome to Ensemble',
      items,
      (item) => {
        if (item.id === 'login') this.openLoginForm();
        else if (item.id === 'register') this.openRegisterForm();
        else if (item.id === 'server') this.openServerUrlForm();
      },
      {
        description: 'Many agents. One workspace. Connect to an Ensemble server to continue.',
        searchable: false,
        footer: '↑↓ select · Enter choose · Ctrl+Q quit',
      }
    );
  }

  private openLoginForm(): void {
    this.openForm(
      'Sign in to Ensemble',
      [
        { key: 'identifier', label: 'Username or email', type: 'text', required: true },
        { key: 'password', label: 'Password', type: 'password', required: true },
      ],
      async (values) => {
        const raw = await this.api.requestRaw<{ user: UserPublic }>(
          'POST',
          '/api/auth/login',
          { identifier: String(values.identifier).trim(), password: String(values.password) },
          { authContext: 'credentials' }
        );
        const cookie = extractSessionCookie(getSetCookieHeaders(raw.headers));
        if (!cookie) throw new Error('Login succeeded but no session cookie was returned.');
        storeSession(this.serverUrl, cookie, raw.data.user);
        if (!this.config.serverUrl) {
          this.config = { ...this.config, serverUrl: this.serverUrl };
          saveConfig(this.config);
        }
        this.overlays = [];
        await this.initSession();
      },
      { submitLabel: 'Sign in' }
    );
  }

  private openRegisterForm(): void {
    this.openForm(
      'Create Ensemble account',
      [
        { key: 'username', label: 'Username', type: 'text', required: true },
        { key: 'email', label: 'Email', type: 'text', required: true },
        { key: 'password', label: 'Password (min 6 chars)', type: 'password', required: true },
      ],
      async (values) => {
        const raw = await this.api.requestRaw<{ user: UserPublic }>(
          'POST',
          '/api/auth/register',
          {
            username: String(values.username).trim(),
            email: String(values.email).trim(),
            password: String(values.password),
          },
          { authContext: 'credentials' }
        );
        const cookie = extractSessionCookie(getSetCookieHeaders(raw.headers));
        if (!cookie) throw new Error('Registration succeeded but no session cookie was returned.');
        storeSession(this.serverUrl, cookie, raw.data.user);
        if (!this.config.serverUrl) {
          this.config = { ...this.config, serverUrl: this.serverUrl };
          saveConfig(this.config);
        }
        this.overlays = [];
        await this.initSession();
      },
      { submitLabel: 'Create account' }
    );
  }

  private openServerUrlForm(): void {
    this.openForm(
      'Server URL',
      [
        {
          key: 'serverUrl',
          label: 'Ensemble server URL',
          type: 'text',
          value: this.serverUrl,
          required: true,
          description: 'Example: http://localhost:3001 or https://ensemble.example.com',
        },
      ],
      async (values) => {
        const url = normalizeServerUrl(String(values.serverUrl));
        this.config = { ...loadConfig(), serverUrl: url };
        saveConfig(this.config);
        this.serverUrl = url;
        await this.initSession();
      },
      { submitLabel: 'Save server' }
    );
  }

  private async refreshAll(): Promise<void> {
    await this.loadAllData();
    if (this.activeConversationId) {
      const exists = this.conversations.some((c) => c.id === this.activeConversationId);
      if (exists) {
        const wasStreaming = this.activeTurn;
        await this.openConversation(this.activeConversationId, false);
        if (!wasStreaming) this.activeTurn = false;
      } else {
        this.newConversationDraft(false);
      }
    } else {
      const visible = this.visibleModels();
      if (visible.length > 0 && !visible.some((m) => m.id === this.selectedModelId)) {
        const model = visible.find((m) => m.id === this.config.defaultModelId) ?? visible[0];
        this.selectedModel = model;
        this.selectedModelId = model.id;
        this.selectedModelName = model.displayName;
      }
    }
    this.requestRender();
  }

  private openHelp(): void {
    const content = [
      'Ensemble CLI — full-screen TUI',
      '',
      'Layout, mouse & 60% keyboards',
      '  Header chips are clickable: title, connection/model/options, device status, and ☰ Actions.',
      '  Mouse: click sidebar chats / "+ New chat", the composer, overlay rows and buttons (Save/Cancel);',
      '  use the wheel to scroll the chat and sidebar.',
      '  No F-row keys required: open the searchable Actions palette with Ctrl+K anywhere, Space in',
      '  NORMAL sidebar/chat, : in normal mode, or by clicking ☰ Actions in the header.',
      '  Messages use role headers (You / Ensemble · model) and dim horizontal separators between turns.',
      '',
      'Modes & focus',
      '  INSERT · COMPOSER   Type; Enter send/queue; Alt+Enter/Ctrl+J newline; Esc → normal chat.',
      '  NORMAL · SIDEBAR    j/k move, gg/G top/bottom, Enter open/new, l open & read, i compose.',
      '  NORMAL · CHAT       j/k scroll, gg/G top/bottom, h sidebar, l/i compose, Esc cancel/compose.',
      '  Tab / Shift+Tab     Cycle focus: composer → sidebar → chat.',
      '',
      'Sidebar (normal)',
      '  The "+ New chat [n]" row is always visible at the top; select it and press Enter, or press n.',
      '  j/k or ↑↓           Move selection (includes New chat)',
      '  gg / G              Top / bottom',
      '  Enter               Open selected / start new chat',
      '  l                   Open selected and focus chat',
      '  n                   New chat',
      '  /                   Filter conversations',
      '  P                   Filter by project',
      '  p / r / d / e / c   Pin, rename, delete, end session, cancel turn',
      '',
      'Chat (normal)',
      '  j/k or ↑↓           Scroll down / up',
      '  gg / G              Top / bottom',
      '  PgUp / PgDn         Page scroll',
      '  h                   Focus sidebar',
      '  l / i               Focus composer',
      '  Space / : / Ctrl+K  Actions palette (every action and screen)',
      '  ? or F1             This help',
      '',
      'Composer (insert)',
      '  Enter               Send (queues while a reply is streaming)',
      '  Alt+Enter / Ctrl+J  Insert newline',
      '  Esc                 Cancel active turn, or return to normal chat',
      '  /                   ACP slash commands and custom prompt /slug commands',
      '',
      'Overlays, pickers & forms',
      '  j/k or ↑↓           Move selection / field (type to search in searchable pickers)',
      '  gg / G              First / last item',
      '  Enter               Choose / toggle / next field',
      '  Ctrl+S              Save form (mouse: click [ Save ] or [ Cancel ])',
      '  Esc                 Close / cancel',
      '  Files overlay: Enter open/edit, Backspace parent, n file, m folder, u upload, d delete, r refresh.',
      '  Approval/permission: j/k choose option, Enter confirm, y allow once, a allow always/chat, n/Esc deny.',
      '',
      'Remote device control',
      '  Open the header device status chip, Actions → Devices & remote control, or F4.',
      '  Choose "Enable remote control & share this chat" to register and attach this chat in one step.',
      '  Wait for "registered and online"; the header then shows ◉ remote active.',
      '  The Devices screen lists actions: Disable, Share/Detach this chat, Remote control settings,',
      '  Activity log, Stop all calls & detach all chats, Refresh status. Select with j/k or click, Enter run.',
      '  Capabilities (shell, files, screen, input, apps, info), approval mode, working directory and',
      '  command allowlist live in Remote control settings. Calls stream in Activity; risky ones ask approval.',
      '',
      'Optional F-key shortcuts (all available from the Actions palette)',
      '  F2 Model/agent · F3 Chat settings · F4 Devices · F5 Files · F6 Artifacts · F7 Context',
      '  F8 Settings · F9 Admin panel · Ctrl+R Refresh · Ctrl+B Toggle sidebar · Ctrl+Q Quit',
    ].join('\n');
    this.openText('Help & Vim keys', content, 'j/k scroll · gg/G top/bottom · Esc close');
  }

  private openCommandPalette(): void {
    const items: PickerItem[] = [
      { id: 'new', label: 'New chat', group: 'Chat', accent: 'mint' },
      { id: 'model', label: 'Choose model / agent', group: 'Chat' },
      { id: 'chat-settings', label: 'Chat settings', group: 'Chat' },
      { id: 'attach', label: 'Attach local file', group: 'Chat' },
      { id: 'clear-attachments', label: 'Clear staged attachments', group: 'Chat' },
      { id: 'queue', label: 'Manage queued prompts', group: 'Chat' },
      { id: 'cancel', label: 'Cancel active turn', group: 'Chat' },
      { id: 'compact', label: 'Compact conversation context', group: 'Chat' },
      { id: 'edit-last', label: 'Edit last user message', group: 'Chat' },
      { id: 'regenerate', label: 'Regenerate last response', group: 'Chat' },
      { id: 'context', label: 'Context usage & runtime info', group: 'Chat' },
      { id: 'devices', label: 'Devices & remote control', group: 'Remote Control' },
      { id: 'remote-settings', label: 'Remote control settings', group: 'Remote Control' },
      { id: 'remote-activity', label: 'Remote control activity log', group: 'Remote Control' },
      { id: 'remote-stop', label: 'Stop all remote calls and detach devices', group: 'Remote Control' },
      { id: 'files', label: 'Workspace files', group: 'Workspace' },
      { id: 'artifacts', label: 'Artifacts', group: 'Workspace' },
      { id: 'forwards', label: 'Port forwards', group: 'Workspace' },
      { id: 'projects', label: 'Projects', group: 'Workspace' },
      { id: 'project-filter', label: 'Filter sidebar by project', group: 'Workspace' },
      { id: 'settings', label: 'Settings', group: 'Settings' },
      { id: 'auth', label: 'Account / sign in / server URL', group: 'Settings' },
      { id: 'personal-agents', label: 'Your agents', group: 'Personal' },
      { id: 'personal-prompts', label: 'Custom prompts', group: 'Personal' },
      { id: 'personal-skills', label: 'Custom skills', group: 'Personal' },
      { id: 'mcp', label: 'MCP servers & marketplace', group: 'Personal' },
      { id: 'hidden-models', label: 'Hidden models', group: 'Personal' },
      { id: 'shared-links', label: 'Shared links', group: 'Personal' },
      { id: 'refresh', label: 'Refresh data', group: 'System' },
      { id: 'help', label: 'Help and shortcuts', group: 'System' },
      { id: 'quit', label: 'Quit', group: 'System' },
    ];
    if (this.user?.role === 'admin') {
      items.splice(25, 0, { id: 'admin', label: 'Admin panel', group: 'Admin' });
    }
    this.openPicker(
      'Command palette',
      items,
      async (item) => {
        await this.runPaletteAction(item.id);
      },
      { searchable: true, description: 'Type to search actions and screens.' }
    );
  }

  private async runPaletteAction(id: string): Promise<void> {
    switch (id) {
      case 'new':
        this.newConversationDraft();
        return;
      case 'model':
        this.openModelPicker(false);
        return;
      case 'chat-settings':
        this.openChatSettings();
        return;
      case 'attach':
        this.openAttachForm();
        return;
      case 'clear-attachments':
        this.pendingAttachments = [];
        this.setToast('Cleared staged attachments.', 'info', 1500);
        return;
      case 'queue':
        this.openQueuePicker();
        return;
      case 'cancel':
        this.cancelActiveTurn();
        return;
      case 'compact':
        await this.compactActiveConversation();
        return;
      case 'edit-last':
        this.openEditLastMessageForm();
        return;
      case 'regenerate':
        await this.regenerateLastResponse();
        return;
      case 'context':
        this.openContextOverlay();
        return;
      case 'devices':
        this.openDevicesOverlay();
        return;
      case 'remote-settings':
        this.openRemoteControlSettingsForm();
        return;
      case 'remote-activity':
        this.openText('Remote control activity', this.buildDeviceActivityText(), 'Esc close');
        return;
      case 'remote-stop':
        this.deviceAgent?.stopAll();
        this.setToast('Stopped all remote calls and detached every chat.', 'success');
        return;
      case 'files':
        this.openFilesForActive();
        return;
      case 'artifacts':
        this.openArtifactsPicker();
        return;
      case 'forwards':
        this.openForwardsPicker();
        return;
      case 'projects':
        this.openProjectsHub();
        return;
      case 'project-filter':
        this.openProjectFilterPicker();
        return;
      case 'settings':
        this.openSettingsHub();
        return;
      case 'auth':
        this.openAuthMenu();
        return;
      case 'personal-agents':
        this.openPersonalAgents();
        return;
      case 'personal-prompts':
        this.openPersonalPrompts();
        return;
      case 'personal-skills':
        this.openPersonalSkills();
        return;
      case 'mcp':
        this.openMcpHub();
        return;
      case 'hidden-models':
        this.openHiddenModels();
        return;
      case 'shared-links':
        this.openSharedLinks();
        return;
      case 'admin':
        this.openAdminHub();
        return;
      case 'refresh':
        await this.refreshAll();
        this.setToast('Refreshed.', 'success', 1500);
        return;
      case 'help':
        this.openHelp();
        return;
      case 'quit':
        this.shutdown(0);
        return;
      default:
        return;
    }
  }
  private sendComposerPrompt(): void {
    const raw = this.composerValue;
    let content = raw.trim();
    const attachments = [...this.pendingAttachments];
    if (!content && attachments.length === 0) return;
    if (!this.selectedModelId) {
      this.setToast('Choose a model first with F2.', 'warning');
      return;
    }
    if (content.startsWith('/')) {
      const spaceIdx = content.search(/\s/);
      const slug = (spaceIdx === -1 ? content.slice(1) : content.slice(1, spaceIdx)).toLowerCase();
      const trailing = spaceIdx === -1 ? '' : content.slice(spaceIdx + 1).trim();
      const matched = this.prompts.find((p) => p.enabled && p.slug.toLowerCase() === slug);
      if (matched) {
        content = /\{\{\s*input\s*\}\}/i.test(matched.content)
          ? matched.content.replace(/\{\{\s*input\s*\}\}/gi, trailing).trim()
          : trailing
            ? `${matched.content}\n\n${trailing}`
            : matched.content;
      }
    }
    if (raw.trim()) {
      this.composerHistory.push(raw);
      this.composerHistoryIndex = this.composerHistory.length;
    }
    this.composerValue = '';
    this.composerCursor = 0;
    this.pendingAttachments = [];
    this.chatAutoScroll = true;
    this.chatScroll = 0;
    this.focus = 'composer';

    this.runAction(async () => {
      if (!this.activeConversationId) {
        const created = await this.api.createConversation({
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking,
          projectId: this.selectedProjectId,
          mcpServerIds: this.selectedMcpServerIds,
        });
        this.activeConversationId = created.id;
        this.conversation = created;
        this.messages = [];
        this.upsertConversation(created);
        this.chat?.setSelection({
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking,
        });
        this.chat?.setConversation(created.id, {
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking,
        });
        if (this.deviceAgent?.getSettings().enabled && this.deviceAgent.isRegistered()) {
          this.deviceAgent.attach(created.id);
        }
      }
      const conversationId = this.activeConversationId!;
      const queueMode = this.activeTurn || Boolean(this.chat?.isTurnActive);
      if (queueMode) {
        await this.ws?.ensureOpen();
        const sent = this.ws?.send({
          type: 'send_prompt',
          conversationId,
          content,
          attachments: attachments.length > 0 ? attachments : undefined,
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking ?? undefined,
          deliveryMode: 'queue',
        });
        if (!sent) throw new Error('WebSocket is not connected.');
        this.setToast('Prompt queued — it will run after the current reply.', 'info', 2000);
        return;
      }
      if (!this.chat) throw new Error('Chat session is not ready.');
      this.activeTurn = true;
      this.activeTurnStartedAt = Date.now();
        try {
        const result = await this.chat.sendPrompt(content, {
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking,
          modelName: this.selectedModelName,
          attachments: attachments.length > 0 ? attachments : undefined,
        });
        if (result.error) this.setToast(`Turn failed: ${result.error}`, 'error', 6000);
        else if (result.stopReason === 'cancelled') this.setToast('Turn cancelled.', 'warning');
      } finally {
        this.activeTurn = false;
            this.progress = null;
        this.activeTurnStartedAt = 0;
        void this.refreshConversations();
      }
    });
  }

  private cancelActiveTurn(): void {
    if (!this.activeConversationId || !this.activeTurn) {
      this.setToast('No active reply to cancel.', 'info', 1500);
      return;
    }
    this.setToast('Cancelling…', 'warning', 1500);
    if (this.chat?.cancel()) return;
    if (this.ws?.isOpen) {
      this.ws.send({ type: 'cancel_turn', conversationId: this.activeConversationId });
    }
  }

  private cancelConversation(conversationId: string): void {
    if (conversationId === this.activeConversationId && this.activeTurn) {
      this.cancelActiveTurn();
      return;
    }
    if (this.ws?.isOpen) {
      this.ws.send({ type: 'cancel_turn', conversationId });
      this.setToast(`Cancellation requested for ${conversationId}.`, 'info', 1800);
    } else {
      this.setToast('Not connected.', 'warning');
    }
  }

  private async compactActiveConversation(): Promise<void> {
    if (!this.activeConversationId) {
      this.setToast('No active conversation to compact.', 'info');
      return;
    }
    const result = await this.api.compactConversation(this.activeConversationId);
    this.conversation = result.conversation;
    this.contextUsage = result.usage;
    this.upsertConversation(result.conversation);
    this.setToast(
      `Compacted context: ${result.usage.usedTokens.toLocaleString()} / ${result.usage.contextWindowTokens.toLocaleString()} tokens.`,
      'success',
      3000
    );
  }

  private openQueuePicker(): void {
    if (!this.activeConversationId) {
      this.setToast('No active conversation.', 'info');
      return;
    }
    if (this.queue.length === 0) {
      this.setToast('No queued prompts.', 'info');
      return;
    }
    const items: PickerItem[] = this.queue.map((item, idx) => ({
      id: item.id,
      label: `${idx + 1}. ${truncateText(item.content.replace(/\s+/g, ' '), 70)}`,
      detail: item.modelEntryId,
      badge: 'queued',
    }));
    this.openPicker('Queued prompts', items, (item) => {
      const queued = this.queue.find((q) => q.id === item.id);
      if (!queued) return;
      this.openPicker(
        `Queue: ${truncateText(queued.content, 50)}`,
        [
          { id: 'steer', label: 'Run now (steer)', accent: 'mint' },
          { id: 'run', label: 'Run next (queue)' },
          { id: 'cancel', label: 'Remove from queue', accent: 'red' },
        ],
        (action) => {
          if (!this.activeConversationId || !this.ws?.isOpen) {
            this.setToast('Not connected.', 'warning');
            return;
          }
          if (action.id === 'cancel') {
            this.ws.send({
              type: 'cancel_queued_prompt',
              conversationId: this.activeConversationId,
              queueId: queued.id,
            });
            this.setToast('Removed queued prompt.', 'info');
          } else {
            this.ws.send({
              type: 'run_queued_prompt',
              conversationId: this.activeConversationId,
              queueId: queued.id,
              deliveryMode: action.id === 'steer' ? 'steer' : 'run',
            });
            this.setToast(action.id === 'steer' ? 'Steering now…' : 'Running next…', 'info');
          }
        },
        { searchable: false }
      );
    }, { searchable: false, footer: '↑↓ select · Enter actions · Esc close' });
  }

  private openEditLastMessageForm(): void {
    if (!this.activeConversationId) {
      this.setToast('Open a conversation first.', 'warning');
      return;
    }
    const lastUser = [...this.messages].reverse().find((m) => m.role === 'user');
    if (!lastUser) {
      this.setToast('No user message to edit.', 'info');
      return;
    }
    this.openForm(
      'Edit last user message',
      [{ key: 'content', label: 'Message', type: 'textarea', value: lastUser.content, required: true }],
      async (values) => {
        const content = String(values.content).trim();
        const res = await this.api.editConversationMessage(this.activeConversationId!, lastUser.id, {
          content,
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking,
        });
        if (res.messages) this.messages = res.messages;
        this.activeTurn = true;
        this.activeTurnStartedAt = Date.now();
        this.setToast('Edited message; regenerating response…', 'info', 2000);
      },
      { submitLabel: 'Save & regenerate' }
    );
  }

  private async regenerateLastResponse(): Promise<void> {
    if (!this.activeConversationId) {
      this.setToast('Open a conversation first.', 'warning');
      return;
    }
    const lastUser = [...this.messages].reverse().find((m) => m.role === 'user');
    if (!lastUser) {
      this.setToast('No user message to regenerate from.', 'info');
      return;
    }
    const ok = await this.confirm(
      'Regenerate response',
      `Regenerate the response for your last prompt: "${truncateText(lastUser.content, 120)}"?`,
      false
    );
    if (!ok) return;
    const res = await this.api.editConversationMessage(this.activeConversationId, lastUser.id, {
      content: lastUser.content,
      modelEntryId: this.selectedModelId,
      permissionPolicy: this.selectedPolicy,
      thinkingLevel: this.selectedThinking,
    });
    if (res.messages) this.messages = res.messages;
    this.activeTurn = true;
    this.activeTurnStartedAt = Date.now();
    this.setToast('Regenerating response…', 'info', 2000);
  }

  private openAttachForm(): void {
    this.openForm(
      'Attach local file',
      [
        {
          key: 'path',
          label: 'Local file path',
          type: 'text',
          required: true,
          placeholder: '/path/to/file',
          description: 'The file is uploaded to the conversation and included with your next prompt.',
        },
      ],
      async (values) => {
        const path = resolve(String(values.path).trim());
        if (!existsSync(path)) throw new Error(`File not found: ${path}`);
        const st = statSync(path);
        if (!st.isFile()) throw new Error('Not a regular file.');
        const data = readFileSync(path);
        if (!this.activeConversationId) {
          const created = await this.api.createConversation({
            modelEntryId: this.selectedModelId,
            permissionPolicy: this.selectedPolicy,
            thinkingLevel: this.selectedThinking,
            projectId: this.selectedProjectId,
            mcpServerIds: this.selectedMcpServerIds,
          });
          this.activeConversationId = created.id;
          this.conversation = created;
          this.messages = [];
          this.upsertConversation(created);
          this.chat?.setConversation(created.id, {
            modelEntryId: this.selectedModelId,
            permissionPolicy: this.selectedPolicy,
            thinkingLevel: this.selectedThinking,
          });
          if (this.deviceAgent?.getSettings().enabled && this.deviceAgent.isRegistered()) {
            this.deviceAgent.attach(created.id);
          }
        }
        const filename = basename(path);
        const attachment = await this.api.uploadConversationAttachment(
          this.activeConversationId!,
          filename,
          mimeFromFilename(filename),
          data
        );
        this.pendingAttachments.push(attachment);
        this.setToast(`Attached ${attachment.name} (${formatBytes(attachment.size)}).`, 'success');
      },
      { submitLabel: 'Upload & attach' }
    );
  }

  private openModelPicker(saveDefault: boolean): void {
    const visible = this.visibleModels();
    if (visible.length === 0) {
      this.setToast('No models are available for your account.', 'warning');
      return;
    }
    const groups = new Map<string, UserModelOption[]>();
    for (const model of visible) {
      const group = modelProviderLabel(model);
      groups.set(group, [...(groups.get(group) ?? []), model]);
    }
    const items: PickerItem[] = [];
    for (const [group, list] of groups) {
      for (const model of list) {
        items.push({
          id: model.id,
          label: model.displayName,
          group,
          detail: `${modelKindLabel(model)} · ${model.id}${model.defaultThinkingLevel ? ` · thinking ${model.defaultThinkingLevel}` : ''}`,
          selected: model.id === this.selectedModelId,
          badge: model.kind === 'agent' ? 'agent' : undefined,
        });
      }
    }
    this.openPicker(
      saveDefault ? 'Default model' : 'Model / agent',
      items,
      async (item) => {
        const model = this.findModel(item.id);
        if (!model) return;
        this.selectedModel = model;
        this.selectedModelId = model.id;
        this.selectedModelName = model.displayName;
        let thinkingChanged = false;
        if (
          this.selectedThinking &&
          model.thinkingLevels &&
          model.thinkingLevels.length > 0 &&
          !model.thinkingLevels.includes(this.selectedThinking)
        ) {
          this.selectedThinking = model.defaultThinkingLevel ?? null;
          thinkingChanged = true;
        }
        this.chat?.setSelection({
          modelEntryId: this.selectedModelId,
          permissionPolicy: this.selectedPolicy,
          thinkingLevel: this.selectedThinking,
        });
        this.chat?.setThinkingLevelLive(this.selectedThinking ?? 'off');
        if (this.activeConversationId) {
          const updated = await this.api.patchConversation(this.activeConversationId, {
            modelEntryId: model.id,
            ...(thinkingChanged ? { thinkingLevel: this.selectedThinking } : {}),
          });
          this.upsertConversation(updated);
          this.conversation = updated;
        }
        if (saveDefault) {
          this.config = { ...loadConfig(), defaultModelId: model.id };
          saveConfig(this.config);
        }
        this.setToast(
          `${saveDefault ? 'Default model' : 'Model'} set to ${model.displayName} (${model.id}).`,
          'success'
        );
      },
      { description: 'Grouped by provider/lab. Use Search to filter models and custom agents.', searchable: true }
    );
  }

  private openPolicyPicker(saveDefault: boolean): void {
    const items: PickerItem[] = PERMISSION_POLICIES.map((policy) => ({
      id: policy,
      label: policy,
      detail: policyDescription(policy),
      selected: policy === (saveDefault ? this.config.defaultPermissionPolicy ?? 'ask' : this.selectedPolicy),
      accent: policy === 'ask' ? 'mint' : policy === 'auto-read' ? 'cyan' : 'amber',
    }));
    this.openPicker(
      saveDefault ? 'Default permission policy' : 'Permission policy',
      items,
      async (item) => {
        const policy = validatePolicyValue(item.id);
        if (!policy) return;
        if (saveDefault) {
          this.config = { ...loadConfig(), defaultPermissionPolicy: policy };
          saveConfig(this.config);
          this.setToast(`Default policy set to ${policy}.`, 'success');
        } else {
          this.selectedPolicy = policy;
          this.chat?.setSelection({
            modelEntryId: this.selectedModelId,
            permissionPolicy: this.selectedPolicy,
            thinkingLevel: this.selectedThinking,
          });
          if (this.activeConversationId) {
            const updated = await this.api.patchConversation(this.activeConversationId, {
              permissionPolicy: policy,
            });
            this.conversation = updated;
            this.upsertConversation(updated);
          }
          this.setToast(`Permission policy set to ${policy}.`, 'success');
        }
      },
      { searchable: false }
    );
  }

  private openThinkingPicker(saveDefault: boolean): void {
    const items: PickerItem[] = [
      {
        id: '__default__',
        label: 'Model default',
        detail: this.selectedModel?.defaultThinkingLevel
          ? `model default: ${this.selectedModel.defaultThinkingLevel}`
          : 'use the model default',
        selected: saveDefault
          ? !this.config.defaultThinkingLevel
          : this.selectedThinking === null,
      },
      ...THINKING_LEVELS.map((level) => ({
        id: level,
        label: level,
        detail:
          this.selectedModel?.thinkingLevels?.length
            ? this.selectedModel.thinkingLevels.includes(level)
              ? 'supported by current model'
              : 'not advertised by current model'
            : 'all levels allowed',
        selected: saveDefault
          ? this.config.defaultThinkingLevel === level
          : this.selectedThinking === level,
      })),
    ];
    this.openPicker(
      saveDefault ? 'Default thinking level' : 'Thinking level',
      items,
      async (item) => {
        const level = item.id === '__default__' ? null : validateThinkingValue(item.id);
        if (item.id !== '__default__' && !level) return;
        if (saveDefault) {
          const nextConfig = { ...loadConfig() };
          if (level) nextConfig.defaultThinkingLevel = level;
          else delete nextConfig.defaultThinkingLevel;
          this.config = nextConfig;
          saveConfig(nextConfig);
          this.setToast(`Default thinking level: ${level ?? 'model default'}.`, 'success');
        } else {
          this.selectedThinking = level;
          this.chat?.setSelection({
            modelEntryId: this.selectedModelId,
            permissionPolicy: this.selectedPolicy,
            thinkingLevel: this.selectedThinking,
          });
          if (this.activeConversationId) {
            const updated = await this.api.patchConversation(this.activeConversationId, {
              thinkingLevel: level,
            });
            this.conversation = updated;
            this.upsertConversation(updated);
          }
          if (level) this.chat?.setThinkingLevelLive(level);
          this.setToast(`Thinking level set to ${level ?? 'model default'}.`, 'success');
        }
      },
      { searchable: false }
    );
  }

  private openModePicker(): void {
    const modes = this.runtimeState?.modes;
    if (!modes || modes.availableModes.length === 0) {
      this.setToast('This conversation has not advertised ACP modes yet.', 'info');
      return;
    }
    const items: PickerItem[] = modes.availableModes.map((mode) => ({
      id: mode.id,
      label: mode.name,
      detail: mode.description ?? mode.id,
      selected: mode.id === modes.currentModeId,
    }));
    this.openPicker(
      'ACP mode',
      items,
      (item) => {
        if (!this.activeConversationId || !this.ws?.isOpen) {
          this.setToast('Not connected.', 'warning');
          return;
        }
        if (this.ws.send({ type: 'set_mode', conversationId: this.activeConversationId, modeId: item.id })) {
          this.setToast(`Mode set to ${item.label}.`, 'success');
        }
      },
      { searchable: false, description: `Current mode: ${modes.currentModeId}` }
    );
  }

  private openMcpSelectionForm(): void {
    if (!this.activeConversationId) {
      this.setToast('Open a conversation first to choose MCP servers.', 'info');
      return;
    }
    const list = this.mcpServers
      .map((s) => `${s.id} — ${s.name}${s.userDisabled ? ' (disabled)' : ''} [${s.userStatus}]`)
      .join('\n');
    this.openForm(
      'MCP servers for this chat',
      [
        {
          key: 'ids',
          label: 'Server IDs (comma separated, blank = user default)',
          type: 'text',
          value: (this.selectedMcpServerIds ?? []).join(', '),
          description: `Available servers:\n${list || '(none)'}`,
        },
      ],
      async (values) => {
        const raw = String(values.ids ?? '').trim();
        const ids = raw
          ? Array.from(new Set(raw.split(',').map((v) => v.trim()).filter(Boolean)))
          : [];
        const next = ids.length > 0 ? ids : null;
        const updated = await this.api.patchConversation(this.activeConversationId!, {
          mcpServerIds: next,
        });
        this.selectedMcpServerIds = next;
        this.conversation = updated;
        this.upsertConversation(updated);
        this.setToast(next ? `Using ${next.length} MCP server(s).` : 'Using default MCP servers.', 'success');
      },
      { submitLabel: 'Save MCP selection' }
    );
  }

  private openProjectPickerForChat(): void {
    this.runAction(async () => {
      const res = await this.api.fetchProjects();
      this.projects = res.projects ?? [];
      const items: PickerItem[] = [
        { id: '__none__', label: 'No project', detail: 'Do not attach to a project', selected: !this.selectedProjectId },
        ...this.projects.map((p) => ({
          id: p.id,
          label: p.name,
          detail: p.description || p.instructions || p.id,
          selected: p.id === this.selectedProjectId,
        })),
      ];
      this.openPicker(
        'Project for this chat',
        items,
        async (item) => {
          const projectId = item.id === '__none__' ? null : item.id;
          this.selectedProjectId = projectId;
          if (this.activeConversationId) {
            const updated = await this.api.patchConversation(this.activeConversationId, { projectId });
            this.conversation = updated;
            this.upsertConversation(updated);
          }
          this.setToast(
            projectId ? `Project set to ${this.projects.find((p) => p.id === projectId)?.name ?? projectId}.` : 'Project cleared.',
            'success'
          );
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openTitleForm(): void {
    if (!this.activeConversationId) {
      this.setToast('Send a message first to create the conversation.', 'info');
      return;
    }
    const current = this.conversation?.title ?? '';
    this.openForm(
      'Rename conversation',
      [{ key: 'title', label: 'Title', type: 'text', value: current, required: true }],
      async (values) => {
        const updated = await this.api.patchConversation(this.activeConversationId!, {
          title: String(values.title).trim(),
        });
        this.conversation = updated;
        this.upsertConversation(updated);
        this.setToast('Title updated.', 'success', 1500);
      },
      { submitLabel: 'Rename' }
    );
  }

  private openShareForm(): void {
    if (!this.activeConversationId) {
      this.setToast('Open a conversation first.', 'info');
      return;
    }
    const conv = this.conversation;
    this.openForm(
      'Share conversation',
      [
        {
          key: 'mode',
          label: 'Access',
          type: 'select',
          value: conv?.shareMode ?? 'off',
          options: [
            { label: 'Off (private)', value: 'off' },
            { label: 'Public link', value: 'public' },
            { label: 'Registered users', value: 'registered' },
          ],
        },
        { key: 'oneTime', label: 'One-time link (public only)', type: 'boolean', value: Boolean(conv?.shareOneTime) },
        {
          key: 'expiresAt',
          label: 'Expires (optional ISO date/time or epoch ms)',
          type: 'text',
          value: conv?.shareExpiresAt ? new Date(conv.shareExpiresAt).toISOString() : '',
        },
      ],
      async (values) => {
        const mode = String(values.mode) as 'off' | 'public' | 'registered';
        let expiresAt: number | null | undefined;
        const rawExpires = String(values.expiresAt ?? '').trim();
        if (rawExpires) {
          const parsed = /^\d+$/.test(rawExpires)
            ? Number(rawExpires)
            : Date.parse(rawExpires);
          if (!Number.isFinite(parsed)) throw new Error('Invalid expiration date.');
          expiresAt = parsed;
        } else if (conv?.shareExpiresAt) {
          expiresAt = null;
        }
        const updated = await this.api.updateConversationShare(this.activeConversationId!, mode, {
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          oneTime: Boolean(values.oneTime),
        });
        this.conversation = updated;
        this.upsertConversation(updated);
        if (updated.shareToken && updated.shareMode && updated.shareMode !== 'off') {
          this.openText(
            'Share link',
            `${this.serverUrl}/share/${updated.shareToken}\n\nMode: ${updated.shareMode}${
              updated.shareOneTime ? ' (one-time)' : ''
            }\n${updated.shareExpiresAt ? `Expires: ${formatDateTime(updated.shareExpiresAt)}\n` : ''}`,
            'Esc close'
          );
        } else {
          this.setToast('Sharing disabled.', 'success', 1500);
        }
      },
      { submitLabel: 'Save sharing' }
    );
  }

  private openContextOverlay(): void {
    const lines: string[] = [];
    lines.push(`Conversation: ${this.activeConversationId ?? '(new chat, not created yet)'}`);
    if (this.conversation) {
      lines.push(`Title: ${this.conversation.title}`);
      lines.push(`Model: ${this.selectedModelName} (${this.selectedModelId})`);
      lines.push(
        `Policy: ${this.selectedPolicy} · Thinking: ${this.selectedThinking ?? 'model default'}`
      );
      lines.push(`Container: ${this.conversation.containerStatus}${this.conversation.containerName ? ` (${this.conversation.containerName})` : ''}`);
      if (this.conversation.acpSessionId) lines.push(`ACP session: ${this.conversation.acpSessionId}`);
    } else {
      lines.push(`Draft model: ${this.selectedModelName} (${this.selectedModelId})`);
      lines.push(`Draft policy: ${this.selectedPolicy} · Thinking: ${this.selectedThinking ?? 'model default'}`);
    }
    const usage = this.contextUsage ?? this.runtimeState?.contextUsage;
    lines.push('');
    lines.push('Context usage');
    if (!usage) {
      lines.push('  No context data yet.');
    } else {
      lines.push(
        `  ${usage.usedTokens.toLocaleString()} / ${usage.contextWindowTokens.toLocaleString()} tokens (${usage.usedPercent.toFixed(1)}%) · source ${usage.source} · threshold ${usage.thresholdPercent}%`
      );
      for (const segment of usage.segments ?? []) {
        lines.push(`  ${segment.label.padEnd(16)} ${String(segment.tokens).padStart(8)}  ${segment.percent.toFixed(1)}%`);
      }
      if (usage.compactedCount > 0) lines.push(`  Compactions: ${usage.compactedCount}`);
    }
    if (this.runtimeState) {
      lines.push('');
      lines.push(`Runtime: ${this.runtimeState.status} · container ${this.runtimeState.containerStatus}`);
      if (this.runtimeState.modes) {
        lines.push(
          `Modes: ${this.runtimeState.modes.currentModeId} (${this.runtimeState.modes.availableModes.map((m) => m.id).join(', ')})`
        );
      }
      if (this.runtimeState.availableCommands?.length) {
        lines.push(
          `ACP commands: ${this.runtimeState.availableCommands.map((c) => `/${c.name}`).join(', ')}`
        );
      }
      if (this.runtimeState.notice) lines.push(`Notice: ${this.runtimeState.notice}`);
      if (this.runtimeState.error) lines.push(`Error: ${this.runtimeState.error}`);
    }
    if (this.queue.length > 0) {
      lines.push('');
      lines.push(`Queued prompts (${this.queue.length})`);
      for (const item of this.queue) {
        lines.push(`  ${truncateText(item.content.replace(/\s+/g, ' '), 100)}`);
      }
    }
    const mcp = this.mcpServers;
    if (mcp.length > 0) {
      lines.push('');
      lines.push(`MCP servers: ${mcp.map((s) => `${s.name}${s.userDisabled ? ' (off)' : ''}`).join(', ')}`);
    }
    lines.push('');
    lines.push(
      `Personal resources: ${this.prompts.length} prompt(s) · ${this.skills.length} skill(s) · ${this.projects.length} project(s)`
    );
    const agent = this.deviceAgent;
    if (agent) {
      lines.push('');
      lines.push(
        `Remote control: ${agent.getSettings().enabled ? (this.deviceRegistered ? 'enabled/registered' : 'enabled/registering') : 'off'}${
          this.activeConversationId && agent.isAttached(this.activeConversationId)
            ? ' · THIS CHAT ATTACHED'
            : ''
        }`
      );
      const attached = agent.getAttachedConversationIds();
      if (attached.length > 0) lines.push(`  Attached chats: ${attached.join(', ')}`);
    }
    if (this.forwards.length > 0) {
      lines.push('');
      lines.push('Port forwards');
      for (const pf of this.forwards) {
        lines.push(
          `  :${pf.containerPort} → ${this.serverUrl}/p/${pf.shareToken} · ${pf.status}${pf.publicAccess ? ' · public' : ''}`
        );
      }
    }
    this.openText('Context & runtime', lines.join('\n'), 'Esc close · F3 → Compact context');
  }

  private openChatSettings(): void {
    const items: PickerItem[] = [
      { id: 'model', label: 'Model / agent', detail: this.selectedModelName, group: 'Composer' },
      { id: 'policy', label: 'Permission policy', detail: this.selectedPolicy, group: 'Composer' },
      { id: 'thinking', label: 'Thinking level', detail: this.selectedThinking ?? 'model default', group: 'Composer' },
      {
        id: 'mode',
        label: 'ACP mode',
        detail: this.runtimeState?.modes?.currentModeId ?? 'not advertised yet',
        group: 'Composer',
      },
      {
        id: 'mcp',
        label: 'MCP servers',
        detail: this.selectedMcpServerIds ? this.selectedMcpServerIds.join(', ') : 'user default',
        group: 'Composer',
      },
      {
        id: 'device',
        label: this.activeConversationId && this.deviceAgent?.isAttached(this.activeConversationId)
          ? 'Detach this device from chat'
          : 'Share this device with chat',
        detail: this.deviceAgent?.getSettings().enabled ? '' : 'enable remote control first',
        group: 'Composer',
      },
      { id: 'project', label: 'Project', detail: this.selectedProjectId ?? 'none', group: 'Conversation' },
      { id: 'title', label: 'Rename conversation', detail: this.conversation?.title ?? '', group: 'Conversation' },
      { id: 'share', label: 'Share link', detail: this.conversation?.shareMode ?? 'off', group: 'Conversation' },
      { id: 'pin', label: this.conversation?.pinned ? 'Unpin conversation' : 'Pin conversation', group: 'Conversation' },
      { id: 'compact', label: 'Compact context', group: 'Conversation' },
      { id: 'queue', label: 'Manage queued prompts', detail: `${this.queue.length} queued`, group: 'Conversation' },
      { id: 'edit-last', label: 'Edit last user message', group: 'Conversation' },
      { id: 'regenerate', label: 'Regenerate last response', group: 'Conversation' },
      { id: 'cancel', label: 'Cancel active turn', group: 'Conversation' },
      { id: 'end', label: 'End chat session (keep history)', detail: this.conversation?.containerStatus, group: 'Conversation' },
      { id: 'delete', label: 'Delete conversation', accent: 'red', group: 'Conversation' },
      { id: 'attach', label: 'Attach local file', group: 'Attachments' },
      { id: 'context', label: 'Context & runtime details', group: 'Info' },
    ];
    this.openPicker(
      'Chat settings',
      items,
      (item) => {
        this.runAction(async () => {
          switch (item.id) {
            case 'model':
              this.openModelPicker(false);
              return;
            case 'policy':
              this.openPolicyPicker(false);
              return;
            case 'thinking':
              this.openThinkingPicker(false);
              return;
            case 'mode':
              this.openModePicker();
              return;
            case 'mcp':
              this.openMcpSelectionForm();
              return;
            case 'device':
              this.toggleDeviceForActiveChat();
              return;
            case 'project':
              this.openProjectPickerForChat();
              return;
            case 'title':
              this.openTitleForm();
              return;
            case 'share':
              this.openShareForm();
              return;
            case 'pin':
              await this.togglePinActive();
              return;
            case 'compact':
              await this.compactActiveConversation();
              return;
            case 'queue':
              this.openQueuePicker();
              return;
            case 'edit-last':
              this.openEditLastMessageForm();
              return;
            case 'regenerate':
              await this.regenerateLastResponse();
              return;
            case 'cancel':
              this.cancelActiveTurn();
              return;
            case 'end':
              await this.endActiveConversation();
              return;
            case 'delete':
              await this.deleteActiveConversation();
              return;
            case 'attach':
              this.openAttachForm();
              return;
            case 'context':
              this.openContextOverlay();
              return;
          }
        });
      },
      { searchable: true, description: `Current chat: ${this.conversation?.title ?? 'New chat'}` }
    );
  }

  private toggleDeviceForActiveChat(): void {
    const agent = this.deviceAgent;
    if (!agent) return;
    if (!agent.getSettings().enabled) {
      this.setToast('Enable remote control first (F4 → e or F8 → Remote control settings).', 'warning');
      return;
    }
    if (!agent.isRegistered()) {
      this.setToast('Device is still registering — wait until it says ready.', 'warning');
      return;
    }
    if (!this.activeConversationId) {
      this.setToast('Send a message first to create the conversation, then share this device.', 'warning');
      return;
    }
    const attached = agent.toggleAttach(this.activeConversationId);
    this.setToast(
      attached
        ? 'This device is now shared with the current chat.'
        : 'This device was detached from the current chat.',
      'success'
    );
  }

  private async togglePinActive(): Promise<void> {
    if (!this.activeConversationId || !this.conversation) return;
    const updated = await this.api.patchConversation(this.activeConversationId, {
      pinned: !this.conversation.pinned,
    });
    this.conversation = updated;
    this.upsertConversation(updated);
  }

  private async endActiveConversation(): Promise<void> {
    if (!this.activeConversationId) return;
    const updated = await this.api.endConversation(this.activeConversationId);
    this.conversation = updated;
    this.upsertConversation(updated);
    this.setToast(`Ended chat session for ${updated.id}. History is preserved.`, 'success');
  }

  private async deleteActiveConversation(): Promise<void> {
    if (!this.activeConversationId) return;
    const id = this.activeConversationId;
    const title = this.conversation?.title ?? id;
    const ok = await this.confirm(
      'Delete conversation',
      `Delete "${title}" (${id}) and its container? This cannot be undone.`,
      true
    );
    if (!ok) return;
    await this.api.deleteConversation(id);
    this.conversations = this.conversations.filter((c) => c.id !== id);
    this.newConversationDraft();
    this.setToast(`Deleted conversation ${id}.`, 'success');
  }

  private openFilesForActive(): void {
    if (!this.activeConversationId) {
      this.setToast('Open or create a conversation first to browse workspace files.', 'info');
      return;
    }
    this.openFilesOverlay('conversation', this.activeConversationId, '');
  }

  private openFilesOverlay(scope: 'conversation' | 'project', targetId: string, path: string): void {
    const overlay: FilesOverlay = {
      kind: 'files',
      title: scope === 'project' ? 'Project files' : 'Workspace files',
      scope,
      targetId,
      path,
      entries: [],
      index: 0,
      scroll: 0,
      loading: true,
    };
    this.pushOverlay(overlay);
    this.runAction(() => this.reloadFilesOverlay(overlay));
  }

  private async reloadFilesOverlay(overlay: FilesOverlay): Promise<void> {
    overlay.loading = true;
    this.requestRender();
    try {
      const res =
        overlay.scope === 'project'
          ? await this.api.fetchProjectFiles(overlay.targetId, overlay.path)
          : await this.api.fetchWorkspaceFiles(overlay.targetId, overlay.path);
      overlay.entries = res.entries ?? [];
      overlay.index = Math.max(0, Math.min(overlay.index, overlay.entries.length - 1));
      overlay.path = res.path ?? overlay.path;
    } finally {
      overlay.loading = false;
      this.requestRender();
    }
  }

  private async filesGoParent(overlay: FilesOverlay): Promise<void> {
    if (!overlay.path) return;
    const parts = overlay.path.split('/').filter(Boolean);
    parts.pop();
    overlay.path = parts.join('/');
    overlay.index = 0;
    overlay.scroll = 0;
    await this.reloadFilesOverlay(overlay);
  }

  private async filesOpenEntry(overlay: FilesOverlay, entry: WorkspaceFileEntry): Promise<void> {
    if (entry.isDirectory) {
      overlay.path = entry.path;
      overlay.index = 0;
      overlay.scroll = 0;
      await this.reloadFilesOverlay(overlay);
      return;
    }
    const file =
      overlay.scope === 'project'
        ? await this.api.fetchProjectFileContent(overlay.targetId, entry.path)
        : await this.api.fetchWorkspaceFileContent(overlay.targetId, entry.path);
    if (file.isBinary || file.tooLarge) {
      this.openText(
        `/ ${file.path}`,
        `${file.isBinary ? 'Binary file' : 'File is too large to edit'} · ${formatBytes(file.size)} · ${file.mimeType}`,
        'Esc close'
      );
      return;
    }
    this.openForm(
      `/ ${file.path}`,
      [
        {
          key: 'content',
          label: 'Content',
          type: 'textarea',
          value: file.content,
          description: `${formatBytes(file.size)} · ${file.mimeType}`,
        },
      ],
      async (values) => {
        if (overlay.scope === 'project') {
          await this.api.saveProjectFileContent(overlay.targetId, entry.path, String(values.content));
        } else {
          await this.api.saveWorkspaceFileContent(overlay.targetId, entry.path, String(values.content));
        }
        this.setToast(`Saved ${entry.path}.`, 'success', 1500);
        await this.reloadFilesOverlay(overlay);
      },
      { submitLabel: 'Save file' }
    );
  }

  private filesNewFileForm(overlay: FilesOverlay): void {
    const prefix = overlay.path ? `${overlay.path}/` : '';
    this.openForm(
      'New file',
      [
        { key: 'path', label: 'Path', type: 'text', value: prefix, required: true },
        { key: 'content', label: 'Content', type: 'textarea', value: '' },
      ],
      async (values) => {
        const path = String(values.path).trim().replace(/^\/+/, '');
        if (overlay.scope === 'project') {
          await this.api.saveProjectFileContent(overlay.targetId, path, String(values.content));
        } else {
          await this.api.saveWorkspaceFileContent(overlay.targetId, path, String(values.content));
        }
        this.setToast(`Created ${path}.`, 'success', 1500);
        await this.reloadFilesOverlay(overlay);
      },
      { submitLabel: 'Create file' }
    );
  }

  private filesNewFolderForm(overlay: FilesOverlay): void {
    const prefix = overlay.path ? `${overlay.path}/` : '';
    this.openForm(
      'New folder',
      [{ key: 'path', label: 'Folder path', type: 'text', value: prefix, required: true }],
      async (values) => {
        const path = String(values.path).trim().replace(/^\/+/, '');
        if (overlay.scope === 'project') await this.api.createProjectFolder(overlay.targetId, path);
        else await this.api.createWorkspaceFolder(overlay.targetId, path);
        this.setToast(`Created folder ${path}.`, 'success', 1500);
        await this.reloadFilesOverlay(overlay);
      },
      { submitLabel: 'Create folder' }
    );
  }

  private filesUploadForm(overlay: FilesOverlay): void {
    this.openForm(
      'Upload local file',
      [
        {
          key: 'localPath',
          label: 'Local file path',
          type: 'text',
          required: true,
          description: `Uploads into /${overlay.path || ''}`,
        },
      ],
      async (values) => {
        const path = resolve(String(values.localPath).trim());
        if (!existsSync(path)) throw new Error(`File not found: ${path}`);
        const st = statSync(path);
        if (!st.isFile()) throw new Error('Not a regular file.');
        const data = readFileSync(path);
        const filename = basename(path);
        if (overlay.scope === 'project') {
          await this.api.uploadProjectFile(overlay.targetId, overlay.path, filename, data);
        } else {
          await this.api.uploadWorkspaceFile(overlay.targetId, overlay.path, filename, data);
        }
        this.setToast(`Uploaded ${filename}.`, 'success', 1500);
        await this.reloadFilesOverlay(overlay);
      },
      { submitLabel: 'Upload' }
    );
  }

  private openArtifactsPicker(): void {
    if (!this.activeConversationId) {
      this.setToast('Open a conversation first.', 'info');
      return;
    }
    this.runAction(async () => {
      const detail = await this.api.conversation(this.activeConversationId!);
      this.artifacts = detail.artifacts ?? [];
      const items: PickerItem[] = [
        { id: '__present__', label: 'Present workspace file as artifact', detail: 'Publish a file from /workspace', accent: 'mint' },
        ...this.artifacts.map((a) => ({
          id: a.id,
          label: a.title || a.filePath,
          detail: `${a.type} · /${a.filePath} · ${formatRelativeTime(a.updatedAt)}`,
        })),
      ];
      this.openPicker(
        'Artifacts',
        items,
        (item) => {
          if (item.id === '__present__') {
            this.openForm(
              'Present artifact',
              [
                { key: 'path', label: 'Workspace file path', type: 'text', required: true },
                { key: 'title', label: 'Title (optional)', type: 'text' },
              ],
              async (values) => {
                const artifact = await this.api.presentWorkspaceArtifact(this.activeConversationId!, {
                  path: String(values.path).trim(),
                  title: String(values.title ?? '').trim() || undefined,
                });
                this.artifacts = [artifact, ...this.artifacts.filter((a) => a.id !== artifact.id)];
                this.setToast(`Published artifact "${artifact.title}".`, 'success');
              },
              { submitLabel: 'Publish' }
            );
            return;
          }
          const artifact = this.artifacts.find((a) => a.id === item.id);
          if (!artifact) return;
          this.openPicker(
            `Artifact: ${artifact.title}`,
            [
              { id: 'view', label: 'View content', accent: 'mint' },
              { id: 'delete', label: 'Delete artifact', accent: 'red' },
            ],
            (action) => {
              this.runAction(async () => {
                if (action.id === 'view') {
                  const detail = await this.api.fetchArtifactDetail(this.activeConversationId!, artifact.id);
                  this.openText(
                    detail.title || detail.filePath,
                    `Type: ${detail.type}${detail.language ? ` · ${detail.language}` : ''}\nPath: /${detail.filePath}\n\n${detail.content}`,
                    'Esc close'
                  );
                } else {
                  const ok = await this.confirm(
                    'Delete artifact',
                    `Delete artifact "${artifact.title}"?`,
                    true
                  );
                  if (!ok) return;
                  await this.api.deleteArtifact(this.activeConversationId!, artifact.id);
                  this.artifacts = this.artifacts.filter((a) => a.id !== artifact.id);
                  this.setToast('Artifact deleted.', 'success');
                }
              });
            },
            { searchable: false }
          );
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openForwardsPicker(): void {
    if (!this.activeConversationId) {
      this.setToast('Open a conversation first.', 'info');
      return;
    }
    this.runAction(async () => {
      this.forwards = await this.api.fetchConversationForwards(this.activeConversationId!);
      const items: PickerItem[] = [
        { id: '__new__', label: 'New port forward', detail: 'Expose a container port', accent: 'mint' },
        { id: '__scan__', label: 'Scan listening ports', detail: 'Detect ports inside the chat container' },
        ...this.forwards.map((pf) => ({
          id: pf.id,
          label: `:${pf.containerPort} ${pf.label || ''}`.trim(),
          detail: `${pf.status}${pf.publicAccess ? ' · public' : ''} · ${this.serverUrl}/p/${pf.shareToken}`,
        })),
      ];
      this.openPicker(
        'Port forwards',
        items,
        (item) => {
          if (item.id === '__new__') {
            this.openForwardForm();
            return;
          }
          if (item.id === '__scan__') {
            this.runAction(async () => {
              const ports = await this.api.scanConversationPorts(this.activeConversationId!);
              if (ports.length === 0) {
                this.setToast('No listening ports detected in the container.', 'info');
                return;
              }
              this.openPicker(
                'Detected ports',
                ports.map((p) => ({
                  id: String(p.port),
                  label: `:${p.port} ${p.processName || ''}`,
                  detail: `${p.address}${p.isHttp ? ' · HTTP' : ''}${p.title ? ` · ${p.title}` : ''}${p.forwardId ? ' · already forwarded' : ''}`,
                })),
                (portItem) => {
                  this.openForwardForm(Number(portItem.id));
                },
                { searchable: ports.length > 8 }
              );
            });
            return;
          }
          const pf = this.forwards.find((f) => f.id === item.id);
          if (!pf) return;
          this.openPicker(
            `Port forward :${pf.containerPort}`,
            [
              { id: 'public', label: pf.publicAccess ? 'Disable public access' : 'Enable public access' },
              { id: 'status', label: pf.status === 'active' ? 'Stop forward' : 'Start forward' },
              { id: 'url', label: 'Show URL and details' },
              { id: 'delete', label: 'Delete forward', accent: 'red' },
            ],
            (action) => {
              this.runAction(async () => {
                if (action.id === 'url') {
                  this.openText(
                    `Port forward :${pf.containerPort}`,
                    `URL: ${this.serverUrl}/p/${pf.shareToken}\nStatus: ${pf.status}\nPublic: ${pf.publicAccess}\nLabel: ${pf.label}\nCreated: ${formatDateTime(pf.createdAt)}`,
                    'Esc close'
                  );
                } else if (action.id === 'delete') {
                  const ok = await this.confirm('Delete forward', `Delete port forward :${pf.containerPort}?`, true);
                  if (!ok) return;
                  await this.api.deletePortForward(pf.id);
                  this.forwards = this.forwards.filter((f) => f.id !== pf.id);
                  this.setToast('Port forward deleted.', 'success');
                } else {
                  const patch =
                    action.id === 'public'
                      ? { publicAccess: !pf.publicAccess }
                      : { status: pf.status === 'active' ? ('stopped' as const) : ('active' as const) };
                  const updated = await this.api.updatePortForward(pf.id, patch);
                  this.forwards = this.forwards.map((f) => (f.id === updated.id ? updated : f));
                  this.setToast('Port forward updated.', 'success');
                }
              });
            },
            { searchable: false }
          );
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openForwardForm(prefillPort?: number): void {
    if (!this.activeConversationId) return;
    this.openForm(
      'New port forward',
      [
        { key: 'port', label: 'Container port (1-65535)', type: 'number', value: String(prefillPort ?? ''), required: true },
        { key: 'label', label: 'Label (optional)', type: 'text' },
        { key: 'publicAccess', label: 'Public access', type: 'boolean', value: false },
      ],
      async (values) => {
        const port = Number(values.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535.');
        const forward = await this.api.createPortForward(this.activeConversationId!, {
          port,
          label: String(values.label ?? '').trim() || undefined,
          publicAccess: Boolean(values.publicAccess),
        });
        this.forwards = [forward, ...this.forwards];
        this.openText(
          'Port forward created',
          `URL: ${this.serverUrl}/p/${forward.shareToken}\nPort: ${forward.containerPort}\nStatus: ${forward.status}`,
          'Esc close'
        );
      },
      { submitLabel: 'Create forward' }
    );
  }

  private openDevicesOverlay(): void {
    const overlay: DevicesOverlay = {
      kind: 'devices',
      index: 0,
      scroll: 0,
      devices: this.devices,
      activity: this.deviceActivity,
    };
    this.pushOverlay(overlay);
    if (this.deviceAgent?.getSettings().enabled) {
      this.deviceAgent.refreshRegistration();
    }
  }

  private openRemoteControlSettingsForm(): void {
    const agent = this.deviceAgent;
    if (!agent) return;
    const settings = agent.getSettings();
    const support = agent.getPlatformSupport();
    const supportedTools = getSupportedTools(settings, platformFromNode(), support).map((t) => t.name);
    const fields: FormFieldSpec[] = [
      { key: 'enabled', label: 'Allow this device to be controlled', type: 'boolean', value: settings.enabled },
      { key: 'name', label: 'Device name', type: 'text', value: settings.name, required: true },
      { key: 'approvalMode', label: 'Approval mode', type: 'select', value: settings.approvalMode, options: [
        { label: 'Confirm risky (default)', value: 'confirm_risky' },
        { label: 'Approve every action', value: 'approve_all' },
        { label: 'Full trust while enabled', value: 'full_trust' },
      ], description: 'confirm_risky asks for risky shell commands, outside-scope writes, deletes, app launches/installs.' },
      { key: 'shell', label: 'Capability: run commands (shell)', type: 'boolean', value: settings.capabilities.shell },
      { key: 'files', label: 'Capability: files', type: 'boolean', value: settings.capabilities.files },
      { key: 'screen', label: `Capability: screen capture (${support.screen ? 'available' : 'unavailable on this host'})`, type: 'boolean', value: settings.capabilities.screen },
      { key: 'input', label: `Capability: input / accessibility (${support.input ? 'available' : 'unavailable on this host'})`, type: 'boolean', value: settings.capabilities.input },
      { key: 'apps', label: 'Capability: launch apps', type: 'boolean', value: settings.capabilities.apps },
      { key: 'info', label: 'Capability: device info', type: 'boolean', value: settings.capabilities.info },
      { key: 'workingDir', label: 'Working directory', type: 'text', value: settings.workingDir, required: true },
      {
        key: 'allowlist',
        label: 'Command allowlist (comma or newline separated)',
        type: 'textarea',
        value: settings.commandAllowlist.join(', '),
      },
      {
        key: 'tools',
        label: 'Advertised tools',
        type: 'text',
        value: supportedTools.join(', '),
        description: `Device ID: ${settings.deviceId} · platform: ${platformFromNode()} · backend: ${support.backend}`,
      },
    ];
    this.openForm(
      'Remote control settings',
      fields.map((f) => (f.key === 'tools' ? { ...f, type: 'text' } : f)),
      (values) => {
        const allowlist = String(values.allowlist ?? '')
          .split(/[,\n]/)
          .map((v) => v.trim())
          .filter(Boolean);
        const next: Partial<DeviceSettings> = {
          enabled: Boolean(values.enabled),
          name: String(values.name).trim(),
          approvalMode: String(values.approvalMode) as DeviceSettings['approvalMode'],
          capabilities: {
            ...agent.getSettings().capabilities,
            shell: Boolean(values.shell),
            files: Boolean(values.files),
            screen: Boolean(values.screen),
            input: Boolean(values.input),
            apps: Boolean(values.apps),
            info: Boolean(values.info),
          },
          workingDir: String(values.workingDir).trim(),
          commandAllowlist: allowlist,
        };
        agent.updateSettings(next);
        this.setToast(
          next.enabled
            ? 'Remote control settings saved; device is registering.'
            : 'Remote control settings saved; device is off.',
          'success'
        );
      },
      { submitLabel: 'Save remote control' }
    );
  }

  private openSettingsHub(): void {
    const items: PickerItem[] = [
      { id: 'server', label: 'Server URL', detail: this.serverUrl, group: 'Connection & Account' },
      { id: 'account', label: 'Account details / whoami', detail: this.user ? `${this.user.username} (${this.user.role})` : 'signed out', group: 'Connection & Account' },
      { id: 'login', label: 'Sign in', group: 'Connection & Account' },
      { id: 'register', label: 'Create account', group: 'Connection & Account' },
      { id: 'logout', label: 'Sign out', accent: 'red', group: 'Connection & Account' },
      { id: 'default-model', label: 'Default model / agent', detail: this.config.defaultModelId ?? 'first available', group: 'Chat Defaults' },
      { id: 'default-policy', label: 'Default permission policy', detail: this.config.defaultPermissionPolicy ?? 'ask', group: 'Chat Defaults' },
      { id: 'default-thinking', label: 'Default thinking level', detail: this.config.defaultThinkingLevel ?? 'model default', group: 'Chat Defaults' },
      { id: 'color', label: 'Color mode', detail: this.colorMode, group: 'Chat Defaults' },
      { id: 'remote-settings', label: 'Remote control settings', detail: this.deviceAgent?.getSettings().enabled ? 'enabled' : 'off', group: 'Remote Control' },
      { id: 'remote-activity', label: 'Remote control activity log', detail: `${this.deviceActivity.length} entries`, group: 'Remote Control' },
      { id: 'remote-stop', label: 'Stop all remote calls and detach devices', group: 'Remote Control' },
      { id: 'devices', label: 'Devices & attachments', group: 'Remote Control' },
      { id: 'color-config', label: 'Config file & credentials paths', detail: getConfigPath(), group: 'Connection & Account' },
    ];
    const personal: PickerItem[] = [
      { id: 'personal-agents', label: 'Your agents', group: 'Personal Resources' },
      { id: 'personal-prompts', label: 'Custom prompts', group: 'Personal Resources' },
      { id: 'personal-skills', label: 'Custom skills', group: 'Personal Resources' },
      { id: 'mcp', label: 'MCP servers & marketplace', group: 'Personal Resources' },
      { id: 'hidden-models', label: 'Hidden models', group: 'Personal Resources' },
      { id: 'projects', label: 'Projects', group: 'Personal Resources' },
      { id: 'shared-links', label: 'Shared links', group: 'Personal Resources' },
    ];
    items.push(...personal);
    if (this.user?.role === 'admin') {
      items.push({ id: 'admin', label: 'Server admin panel', detail: 'Site settings, providers, models, users, devices…', group: 'Administration' });
    }
    items.push({ id: 'help', label: 'Help and shortcuts', group: 'About' });
    this.openPicker(
      'Settings',
      items,
      (item) => {
        this.runAction(async () => {
          switch (item.id) {
            case 'server':
              this.openServerUrlForm();
              return;
            case 'account':
              this.openAccountDetails();
              return;
            case 'login':
              this.openLoginForm();
              return;
            case 'register':
              this.openRegisterForm();
              return;
            case 'logout':
              await this.signOut();
              return;
            case 'default-model':
              this.openModelPicker(true);
              return;
            case 'default-policy':
              this.openPolicyPicker(true);
              return;
            case 'default-thinking':
              this.openThinkingPicker(true);
              return;
            case 'color':
              this.openColorPicker();
              return;
            case 'remote-settings':
              this.openRemoteControlSettingsForm();
              return;
            case 'remote-activity':
              this.openText('Remote control activity', this.buildDeviceActivityText(), 'Esc close · clear from F8 Settings');
              return;
            case 'remote-stop':
              this.deviceAgent?.stopAll();
              this.setToast('Stopped all remote calls and detached every chat.', 'success');
              return;
            case 'devices':
              this.openDevicesOverlay();
              return;
            case 'color-config':
              this.openText(
                'Configuration paths',
                `Config dir: ${getConfigDir()}\nConfig: ${getConfigPath()}\nCredentials: ${getCredentialsPath()}\nDevice settings: ${join(getConfigDir(), 'device.json')}\nServer: ${this.serverUrl}`,
                'Esc close'
              );
              return;
            case 'personal-agents':
              this.openPersonalAgents();
              return;
            case 'personal-prompts':
              this.openPersonalPrompts();
              return;
            case 'personal-skills':
              this.openPersonalSkills();
              return;
            case 'mcp':
              this.openMcpHub();
              return;
            case 'hidden-models':
              this.openHiddenModels();
              return;
            case 'projects':
              this.openProjectsHub();
              return;
            case 'shared-links':
              this.openSharedLinks();
              return;
            case 'admin':
              this.openAdminHub();
              return;
            case 'help':
              this.openHelp();
              return;
          }
        });
      },
      { searchable: true, description: `Server ${this.serverUrl} · ${this.user ? this.user.username : 'signed out'}` }
    );
  }

  private openColorPicker(): void {
    const items: PickerItem[] = [
      { id: 'auto', label: 'auto', detail: 'Color when the terminal supports it', selected: this.colorMode === 'auto' },
      { id: 'always', label: 'always', detail: 'Force ANSI truecolor', selected: this.colorMode === 'always' },
      { id: 'never', label: 'never', detail: 'Plain monochrome output', selected: this.colorMode === 'never' },
    ];
    this.openPicker(
      'Color mode',
      items,
      (item) => {
        const mode = item.id as ColorMode;
        this.config = { ...loadConfig(), color: mode };
        saveConfig(this.config);
        this.colorMode = mode;
        this.theme = createTheme(
          shouldUseColor(mode, Boolean(this.stdout.isTTY || this.ctx.stderr.isTTY))
        );
        this.setToast(`Color mode set to ${mode}.`, 'success');
      },
      { searchable: false }
    );
  }

  private openAccountDetails(): void {
    if (!this.user || !this.authStatus) {
      this.openText('Account', 'Not signed in.', 'Esc close');
      return;
    }
    this.openText(
      'Account',
      `Username: ${this.user.username}\nEmail: ${this.user.email}\nRole: ${this.user.role}\nUser ID: ${this.user.id}\nCreated: ${formatDateTime(this.user.createdAt)}\nServer: ${this.serverUrl}\nRegistration: ${this.authStatus.allowRegistration ? 'open' : 'closed'}\nHas users: ${this.authStatus.hasUsers ? 'yes' : 'no'}`,
      'Esc close'
    );
  }

  private openAuthMenu(): void {
    const items: PickerItem[] = [
      { id: 'server', label: 'Server URL', detail: this.serverUrl },
      { id: 'login', label: 'Sign in' },
      { id: 'register', label: 'Create account' },
      { id: 'account', label: 'Account details', detail: this.user ? `${this.user.username} (${this.user.role})` : 'signed out' },
      ...(this.user ? [{ id: 'logout', label: 'Sign out', accent: 'red' as const }] : []),
    ];
    this.openPicker(
      'Connection & Account',
      items,
      (item) => {
        this.runAction(async () => {
          if (item.id === 'server') this.openServerUrlForm();
          else if (item.id === 'login') this.openLoginForm();
          else if (item.id === 'register') this.openRegisterForm();
          else if (item.id === 'account') this.openAccountDetails();
          else if (item.id === 'logout') await this.signOut();
        });
      },
      { searchable: false }
    );
  }

  private async signOut(): Promise<void> {
    const ok = await this.confirm('Sign out', `Sign out of ${this.serverUrl}?`, false);
    if (!ok) return;
    try {
      await this.api.logout();
    } catch {
      // still clear local session
    }
    removeSession(this.serverUrl);
    this.overlays = [];
    await this.initSession();
  }

  private openProjectFilterPicker(): void {
    this.runAction(async () => {
      const res = await this.api.fetchProjects();
      this.projects = res.projects ?? [];
      const items: PickerItem[] = [
        { id: '__all__', label: 'All projects', detail: 'Show all conversations', selected: !this.projectFilterId },
        ...this.projects.map((p) => ({
          id: p.id,
          label: p.name,
          detail: `${p.chatCount ?? 0} chats${p.description ? ` · ${p.description}` : ''}`,
          selected: p.id === this.projectFilterId,
        })),
      ];
      this.openPicker(
        'Filter sidebar by project',
        items,
        (item) => {
          this.projectFilterId = item.id === '__all__' ? null : item.id;
          this.sidebarIndex = 0;
          this.sidebarScroll = 0;
          if (this.projectFilterId) {
            this.selectedProjectId = this.projectFilterId;
          } else {
            this.selectedProjectId = null;
          }
          this.setToast(
            this.projectFilterId
              ? `Filtering chats by ${this.projects.find((p) => p.id === this.projectFilterId)?.name ?? this.projectFilterId}.`
              : 'Showing all conversations.',
            'info',
            1800
          );
        },
        { searchable: items.length > 8, description: 'Also sets the project for new chats in this filter.' }
      );
    });
  }
  private openJsonEditor(
    title: string,
    value: unknown,
    onSubmit: (payload: Record<string, unknown>) => Promise<void> | void,
    options: { description?: string; after?: () => void } = {}
  ): void {
    this.openForm(
      title,
      [
        {
          key: 'json',
          label: 'JSON',
          type: 'textarea',
          value: jsonStringify(value),
          required: true,
          description: options.description ?? 'Edit the JSON document and save with Ctrl+S.',
        },
      ],
      async (values) => {
        const parsed = parseJsonField(String(values.json));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('JSON must be an object.');
        }
        await onSubmit(parsed as Record<string, unknown>);
        if (options.after) options.after();
      },
      { submitLabel: 'Save JSON' }
    );
  }

  private openPersonalAgents(): void {
    this.runAction(async () => {
      const res = await this.api.fetchUserAgents();
      const agents = res.agents ?? [];
      const items: PickerItem[] = [
        { id: '__new__', label: 'New personal agent', detail: 'Create a custom agent from a base model', accent: 'mint' },
        ...agents.map((agent) => ({
          id: agent.id,
          label: agent.name,
          detail: `${agent.baseModelDisplayName ?? agent.baseModelId} · ${agent.enabled ? 'enabled' : 'disabled'} · ${agent.description || 'no description'}`,
          badge: agent.isGlobal ? 'global' : agent.accessScope,
        })),
      ];
      this.openPicker(
        'Your agents',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              const baseModel = this.visibleModels()[0]?.id ?? '';
              this.openJsonEditor(
                'New personal agent',
                {
                  name: 'My Agent',
                  description: '',
                  iconKey: 'agent',
                  baseModelId: baseModel,
                  systemPrompt: 'You are a helpful assistant.',
                  enabled: true,
                },
                async (payload) => {
                  await this.api.saveUserAgent(payload);
                  this.setToast('Agent saved.', 'success');
                },
                { after: () => this.openPersonalAgents() }
              );
              return;
            }
            const agent = agents.find((a) => a.id === item.id);
            if (!agent) return;
            this.openPicker(
              `Agent: ${agent.name}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'toggle', label: agent.enabled ? 'Disable agent' : 'Enable agent' },
                { id: 'delete', label: 'Delete agent', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit agent: ${agent.name}`,
                      agent,
                      async (payload) => {
                        await this.api.saveUserAgent({ ...payload, id: agent.id });
                        this.setToast('Agent saved.', 'success');
                      },
                      { after: () => this.openPersonalAgents() }
                    );
                  } else if (action.id === 'toggle') {
                    await this.api.saveUserAgent({ ...agent, enabled: !agent.enabled });
                    this.setToast(`Agent ${agent.enabled ? 'disabled' : 'enabled'}.`, 'success');
                    this.openPersonalAgents();
                  } else {
                    const ok = await this.confirm('Delete agent', `Delete agent "${agent.name}"?`, true);
                    if (!ok) return;
                    await this.api.deleteUserAgent(agent.id);
                    this.setToast('Agent deleted.', 'success');
                    this.openPersonalAgents();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8, footer: '↑↓ select · Enter actions · Esc close' }
      );
    });
  }

  private openPersonalPrompts(): void {
    this.runAction(async () => {
      const res = await this.api.fetchUserPrompts();
      const prompts = res.prompts ?? [];
      const items: PickerItem[] = [
        { id: '__new__', label: 'New custom prompt', detail: 'Reusable prompt triggered with /slug', accent: 'mint' },
        ...prompts.map((prompt) => ({
          id: prompt.id,
          label: `/${prompt.slug} — ${prompt.name}`,
          detail: prompt.description || truncateText(prompt.content.replace(/\s+/g, ' '), 70),
          badge: prompt.enabled ? 'on' : 'off',
        })),
      ];
      this.openPicker(
        'Custom prompts',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New custom prompt',
                {
                  name: 'My Prompt',
                  slug: 'my-prompt',
                  description: '',
                  content: 'Do something useful with {{input}}',
                  enabled: true,
                },
                async (payload) => {
                  await this.api.saveUserPrompt(payload as never);
                  this.setToast('Prompt saved.', 'success');
                },
                { after: () => this.openPersonalPrompts() }
              );
              return;
            }
            const prompt = prompts.find((p) => p.id === item.id);
            if (!prompt) return;
            this.openPicker(
              `Prompt: ${prompt.name}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'toggle', label: prompt.enabled ? 'Disable prompt' : 'Enable prompt' },
                { id: 'delete', label: 'Delete prompt', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit prompt: ${prompt.name}`,
                      prompt,
                      async (payload) => {
                        await this.api.saveUserPrompt({ ...payload, id: prompt.id } as never);
                        this.setToast('Prompt saved.', 'success');
                      },
                      { after: () => this.openPersonalPrompts() }
                    );
                  } else if (action.id === 'toggle') {
                    await this.api.saveUserPrompt({ ...prompt, enabled: !prompt.enabled } as never);
                    this.setToast(`Prompt ${prompt.enabled ? 'disabled' : 'enabled'}.`, 'success');
                    this.openPersonalPrompts();
                  } else {
                    if (!prompt.isGlobal) {
                      const ok = await this.confirm('Delete prompt', `Delete prompt "${prompt.name}"?`, true);
                      if (!ok) return;
                      await this.api.deleteUserPrompt(prompt.id);
                    } else {
                      this.setToast('Global prompts are managed in the admin panel.', 'warning');
                      return;
                    }
                    this.setToast('Prompt deleted.', 'success');
                    this.openPersonalPrompts();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8, footer: '↑↓ select · Enter actions · Esc close' }
      );
    });
  }

  private openPersonalSkills(): void {
    this.runAction(async () => {
      const res = await this.api.fetchUserSkills();
      const skills = res.skills ?? [];
      this.skills = skills;
      const items: PickerItem[] = [
        { id: '__new__', label: 'New custom skill', detail: 'Add workspace instructions for agents', accent: 'mint' },
        ...skills.map((skill) => ({
          id: skill.id,
          label: skill.name,
          detail: skill.description || truncateText(skill.instructions.replace(/\s+/g, ' '), 70),
          badge: skill.enabled && !skill.userDisabled ? 'on' : 'off',
        })),
      ];
      this.openPicker(
        'Custom skills',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New custom skill',
                {
                  name: 'My Skill',
                  slug: 'my-skill',
                  description: '',
                  instructions: 'Follow these instructions carefully.',
                  enabled: true,
                },
                async (payload) => {
                  await this.api.saveUserSkill(payload as never);
                  this.setToast('Skill saved.', 'success');
                },
                { after: () => this.openPersonalSkills() }
              );
              return;
            }
            const skill = skills.find((s) => s.id === item.id);
            if (!skill) return;
            const active = skill.enabled && !skill.userDisabled;
            this.openPicker(
              `Skill: ${skill.name}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'toggle', label: active ? 'Disable skill' : 'Enable skill' },
                { id: 'delete', label: 'Delete skill', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit skill: ${skill.name}`,
                      skill,
                      async (payload) => {
                        await this.api.saveUserSkill({ ...payload, id: skill.id } as never);
                        this.setToast('Skill saved.', 'success');
                      },
                      { after: () => this.openPersonalSkills() }
                    );
                  } else if (action.id === 'toggle') {
                    await this.api.toggleUserSkill(skill.id, !active);
                    this.setToast(`Skill ${active ? 'disabled' : 'enabled'}.`, 'success');
                    this.openPersonalSkills();
                  } else {
                    if (skill.isGlobal) {
                      this.setToast('Global skills are managed in the admin panel.', 'warning');
                      return;
                    }
                    const ok = await this.confirm('Delete skill', `Delete skill "${skill.name}"?`, true);
                    if (!ok) return;
                    await this.api.deleteUserSkill(skill.id);
                    this.setToast('Skill deleted.', 'success');
                    this.openPersonalSkills();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8, footer: '↑↓ select · Enter actions · Esc close' }
      );
    });
  }

  private openMcpHub(): void {
    this.runAction(async () => {
      const data = await this.api.fetchMcpServers();
      this.mcpServers = data.servers ?? [];
      const items: PickerItem[] = [
        { id: '__new__', label: 'Add personal MCP server', detail: 'HTTP or SSE remote server with optional bearer token', accent: 'mint' },
        ...(data.mcpMarketplaceEnabled
          ? [{ id: '__market__', label: 'MCP Marketplace', detail: `${data.marketplace?.length ?? 0} available servers` }]
          : []),
        ...this.mcpServers.map((server) => ({
          id: server.id,
          label: server.name,
          detail: `${server.transport} · ${server.userStatus}${server.userDisabled ? ' (disabled)' : ''}${server.description ? ` · ${server.description}` : ''}`,
          badge: server.isPersonal ? 'personal' : server.userStatus,
        })),
      ];
      this.openPicker(
        'MCP servers',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'Add personal MCP server',
                { name: 'My MCP', transport: 'http', url: 'https://example.com/mcp', description: '', enabled: true },
                async (payload) => {
                  await this.api.savePersonalMcp(payload);
                  this.setToast('MCP server saved.', 'success');
                },
                { after: () => this.openMcpHub() }
              );
              return;
            }
            if (item.id === '__market__') {
              const marketplace = data.marketplace ?? [];
              this.openPicker(
                'MCP Marketplace',
                marketplace.map((m) => ({
                  id: m.id,
                  label: m.name,
                  detail: m.description || `${m.transport} · ${m.authMode}`,
                  selected: m.installed,
                  badge: m.installed ? 'installed' : m.transport,
                })),
                (marketItem) => {
                  this.runAction(async () => {
                    const chosen = marketplace.find((m) => m.id === marketItem.id);
                    if (!chosen) return;
                    if (chosen.installed) {
                      const ok = await this.confirm('Uninstall MCP server', `Uninstall "${chosen.name}"?`, false);
                      if (!ok) return;
                      await this.api.uninstallMarketplaceMcp(chosen.id);
                      this.setToast('Uninstalled.', 'success');
                    } else {
                      await this.api.installMarketplaceMcp(chosen.id);
                      this.setToast('Installed.', 'success');
                    }
                    this.openMcpHub();
                  });
                },
                { searchable: true }
              );
              return;
            }
            const server = this.mcpServers.find((s) => s.id === item.id);
            if (!server) return;
            const actions: PickerItem[] = [
              { id: 'toggle', label: server.userDisabled ? 'Enable server' : 'Disable server' },
              ...(server.isPersonal ? [{ id: 'edit', label: 'Edit personal JSON' }] : []),
              ...(server.isPersonal ? [{ id: 'test', label: 'Test connection' }] : []),
              ...(server.credentialFields?.length
                ? [{ id: 'credentials', label: 'Configure credentials' }]
                : []),
              { id: 'disconnect', label: 'Disconnect credentials' },
              ...(server.authMode === 'user_oauth' ? [{ id: 'oauth', label: 'Start OAuth login' }] : []),
              ...(server.isPersonal ? [{ id: 'delete', label: 'Delete personal server', accent: 'red' as const }] : []),
            ];
            this.openPicker(
              `MCP: ${server.name}`,
              actions,
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'toggle') {
                    await this.api.toggleUserMcp(server.id, Boolean(server.userDisabled));
                    this.setToast(server.userDisabled ? 'Server enabled.' : 'Server disabled.', 'success');
                    this.openMcpHub();
                  } else if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit MCP: ${server.name}`,
                      { id: server.id, name: server.name, description: server.description, transport: server.transport, url: server.url, enabled: !server.userDisabled },
                      async (payload) => {
                        await this.api.savePersonalMcp({ ...payload, id: server.id });
                        this.setToast('MCP server saved.', 'success');
                      },
                      { description: 'Leave bearerToken blank to keep the existing secret.', after: () => this.openMcpHub() }
                    );
                  } else if (action.id === 'test') {
                    const res = await this.api.testPersonalMcp(server.id);
                    this.openText(
                      `Test ${server.name}`,
                      res.ok
                        ? `Connected.\nTools:\n${res.tools?.map((t) => `- ${t.name}${t.description ? ` — ${t.description}` : ''}`).join('\n') || '(none)'}`
                        : `Failed: ${res.error ?? 'unknown error'}`,
                      'Esc close'
                    );
                  } else if (action.id === 'credentials') {
                    const fields: FormFieldSpec[] = server.credentialFields.map((field) => ({
                      key: field.key,
                      label: field.label,
                      type: field.secret ? 'password' : 'text',
                      required: field.required,
                      placeholder: field.placeholder,
                    }));
                    fields.push({ key: '__accountLabel', label: 'Account label (optional)', type: 'text' });
                    this.openForm(
                      `Credentials: ${server.name}`,
                      fields,
                      async (values) => {
                        const map: Record<string, string> = {};
                        for (const field of server.credentialFields) {
                          if (typeof values[field.key] === 'string' && String(values[field.key]).length > 0) {
                            map[field.key] = String(values[field.key]);
                          }
                        }
                        await this.api.saveMcpCredentials(
                          server.id,
                          map,
                          String(values.__accountLabel ?? '').trim() || undefined
                        );
                        this.setToast('Credentials saved.', 'success');
                      },
                      { submitLabel: 'Save credentials' }
                    );
                  } else if (action.id === 'disconnect') {
                    const ok = await this.confirm('Disconnect credentials', `Disconnect credentials for "${server.name}"?`, true);
                    if (!ok) return;
                    await this.api.disconnectMcpCredentials(server.id);
                    this.setToast('Credentials disconnected.', 'success');
                    this.openMcpHub();
                  } else if (action.id === 'oauth') {
                    const flow = await this.api.startMcpOAuth(server.id);
                    this.openText(
                      `OAuth: ${server.name}`,
                      `Flow: ${flow.flowId}\nPhase: ${flow.phase}\n${flow.authorizationUrl ? `URL: ${flow.authorizationUrl}\n` : ''}${flow.message ?? ''}${flow.error ? `\nError: ${flow.error}` : ''}`,
                      'Esc close · complete from the server callback or F8 → MCP credentials'
                    );
                  } else if (action.id === 'delete') {
                    const ok = await this.confirm('Delete MCP server', `Delete personal MCP server "${server.name}"?`, true);
                    if (!ok) return;
                    await this.api.deletePersonalMcp(server.id);
                    this.setToast('MCP server deleted.', 'success');
                    this.openMcpHub();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8, footer: '↑↓ select · Enter choose · Esc close' }
      );
    });
  }

  private openHiddenModels(): void {
    this.runAction(async () => {
      const res = await this.api.models(true);
      this.models = res.models ?? [];
      this.hiddenIds = res.hiddenIds ?? [];
      for (const model of this.models) {
        if (model.isHidden === undefined) model.isHidden = this.hiddenIds.includes(model.id);
      }
      const items: PickerItem[] = this.models.map((model) => ({
        id: model.id,
        label: model.displayName,
        group: modelProviderLabel(model),
        detail: `${modelKindLabel(model)} · ${model.id}`,
        selected: !model.isHidden,
        badge: model.isHidden ? 'hidden' : 'visible',
      }));
      this.openPicker(
        'Model visibility',
        items,
        async (item) => {
          const hidden = new Set(this.hiddenIds);
          if (hidden.has(item.id)) hidden.delete(item.id);
          else hidden.add(item.id);
          const next = await this.api.setUserHiddenModels(Array.from(hidden));
          this.hiddenIds = next;
          for (const model of this.models) model.isHidden = next.includes(model.id);
          this.setToast(
            next.includes(item.id) ? `Hidden ${item.label}.` : `Restored ${item.label}.`,
            'success',
            1500
          );
          this.openHiddenModels();
        },
        { searchable: true, description: 'Select a model to toggle visibility in pickers and defaults.' }
      );
    });
  }

  private openProjectsHub(): void {
    this.runAction(async () => {
      const res = await this.api.fetchProjects();
      this.projects = res.projects ?? [];
      const items: PickerItem[] = [
        { id: '__new__', label: 'New project', detail: 'Group chats with shared instructions and files', accent: 'mint' },
        ...this.projects.map((project) => ({
          id: project.id,
          label: project.name,
          detail: `${project.chatCount ?? 0} chats · ${project.description || 'no description'}`,
          badge: project.id === this.projectFilterId ? 'filtered' : undefined,
        })),
      ];
      this.openPicker(
        'Projects',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openProjectForm(null);
              return;
            }
            const project = this.projects.find((p) => p.id === item.id);
            if (!project) return;
            this.openPicker(
              `Project: ${project.name}`,
              [
                { id: 'edit', label: 'Edit project' },
                { id: 'files', label: 'Project files' },
                { id: 'filter', label: project.id === this.projectFilterId ? 'Clear sidebar filter' : 'Filter sidebar by project' },
                { id: 'delete', label: 'Delete project', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') this.openProjectForm(project);
                  else if (action.id === 'files') this.openFilesOverlay('project', project.id, '');
                  else if (action.id === 'filter') {
                    this.projectFilterId = this.projectFilterId === project.id ? null : project.id;
                    this.sidebarIndex = 0;
                    this.sidebarScroll = 0;
                    this.setToast(this.projectFilterId ? `Filtering by ${project.name}.` : 'Showing all chats.', 'info');
                  } else if (action.id === 'delete') {
                    const ok = await this.confirm(
                      'Delete project',
                      `Delete project "${project.name}"? Chats will be kept (use the web Admin/Project view to delete chats if needed).`,
                      true
                    );
                    if (!ok) return;
                    await this.api.deleteProject(project.id, false);
                    if (this.projectFilterId === project.id) this.projectFilterId = null;
                    this.setToast('Project deleted.', 'success');
                    this.openProjectsHub();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openProjectForm(existing: Project | null): void {
    this.openForm(
      existing ? `Edit project: ${existing.name}` : 'New project',
      [
        { key: 'name', label: 'Name', type: 'text', value: existing?.name ?? '', required: true },
        { key: 'description', label: 'Description', type: 'text', value: existing?.description ?? '' },
        { key: 'instructions', label: 'Instructions', type: 'textarea', value: existing?.instructions ?? '' },
      ],
      async (values) => {
        await this.api.saveProject({
          ...(existing ? { id: existing.id } : {}),
          name: String(values.name).trim(),
          description: String(values.description ?? '').trim(),
          instructions: String(values.instructions ?? ''),
        });
        this.setToast('Project saved.', 'success');
        this.openProjectsHub();
      },
      { submitLabel: 'Save project' }
    );
  }

  private openSharedLinks(): void {
    this.runAction(async () => {
      const shares = await this.api.fetchUserSharedLinks();
      const items: PickerItem[] = shares.map((share) => ({
        id: share.id,
        label: share.title || share.id,
        detail: `${share.shareMode ?? 'shared'}${share.shareOneTime ? ' · one-time' : ''} · ${this.serverUrl}/share/${share.shareToken ?? ''}`,
        badge: share.shareMode ?? 'shared',
      }));
      if (items.length === 0) {
        this.setToast('No shared links yet. Share a chat from F3 → Share link.', 'info');
        return;
      }
      this.openPicker(
        'Shared links',
        items,
        (item) => {
          const share = shares.find((s) => s.id === item.id);
          if (!share) return;
          this.openPicker(
            `Shared link: ${share.title}`,
            [
              { id: 'open', label: 'Open conversation', accent: 'mint' },
              { id: 'show', label: 'Show link details' },
              { id: 'disable', label: 'Disable sharing', accent: 'red' },
            ],
            (action) => {
              this.runAction(async () => {
                if (action.id === 'open') {
                  await this.openConversation(share.id);
                  this.focus = 'composer';
                } else if (action.id === 'show') {
                  this.openText(
                    'Shared link',
                    `URL: ${this.serverUrl}/share/${share.shareToken}\nMode: ${share.shareMode}\nOne-time: ${share.shareOneTime ? 'yes' : 'no'}\n${share.shareExpiresAt ? `Expires: ${formatDateTime(share.shareExpiresAt)}\n` : ''}Conversation: ${share.id}`,
                    'Esc close'
                  );
                } else {
                  await this.api.updateConversationShare(share.id, 'off');
                  this.setToast('Sharing disabled.', 'success');
                  this.openSharedLinks();
                }
              });
            },
            { searchable: false }
          );
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminHub(): void {
    const items: PickerItem[] = [
      { id: 'settings', label: 'Site settings', detail: 'All server configuration fields', group: 'Configuration' },
      { id: 'device-policy', label: 'Remote device policy', detail: 'Enable remote control, timeout, allowed tools', group: 'Configuration' },
      { id: 'providers', label: 'Providers', detail: 'ACP harnesses and API providers', group: 'Models & Accounts' },
      { id: 'accounts', label: 'Accounts', detail: 'Provider accounts, credentials and rotation', group: 'Models & Accounts' },
      { id: 'models', label: 'Models', detail: 'Model entries, access scope, thinking levels', group: 'Models & Accounts' },
      { id: 'registry', label: 'ACP Registry', detail: 'Install/uninstall official ACP harnesses', group: 'Models & Accounts' },
      { id: 'users', label: 'Users', detail: 'Roles, emails, password resets, chats', group: 'People' },
      { id: 'agents', label: 'Global agents', detail: 'Shared custom agents', group: 'Content' },
      { id: 'prompts', label: 'Global prompts', detail: 'Server-wide custom prompts', group: 'Content' },
      { id: 'skills', label: 'Global skills', detail: 'Server-wide custom skills', group: 'Content' },
      { id: 'mcp', label: 'MCP servers', detail: 'Admin-managed MCP servers and marketplace', group: 'Content' },
      { id: 'online-devices', label: 'Online devices', detail: 'Currently connected remote devices', group: 'Operations' },
      { id: 'containers', label: 'Containers', detail: 'Managed ACP containers', group: 'Operations' },
      { id: 'forwards', label: 'Port forwards', detail: 'All user port forwards', group: 'Operations' },
      { id: 'logs', label: 'Logs', detail: 'Recent server logs', group: 'Operations' },
    ];
    this.openPicker(
      'Admin panel',
      items,
      (item) => {
        this.runAction(async () => {
          switch (item.id) {
            case 'settings':
              this.openAdminSettingsForm();
              return;
            case 'device-policy':
              this.openAdminDevicePolicyForm();
              return;
            case 'providers':
              this.openAdminProviders();
              return;
            case 'accounts':
              this.openAdminAccounts();
              return;
            case 'models':
              this.openAdminModels();
              return;
            case 'users':
              this.openAdminUsers();
              return;
            case 'registry':
              this.openAdminRegistry();
              return;
            case 'agents':
              this.openAdminAgents();
              return;
            case 'prompts':
              this.openAdminPrompts();
              return;
            case 'skills':
              this.openAdminSkills();
              return;
            case 'mcp':
              this.openAdminMcpServers();
              return;
            case 'online-devices':
              await this.openAdminOnlineDevices();
              return;
            case 'containers':
              this.openAdminContainers();
              return;
            case 'forwards':
              this.openAdminForwards();
              return;
            case 'logs':
              this.openAdminLogsForm();
              return;
          }
        });
      },
      { searchable: true, description: 'Administrator tools for this Ensemble server.' }
    );
  }

  private openAdminSettingsForm(): void {
    this.runAction(async () => {
      const settings = await this.api.adminFetchSettings();
      const entries = Object.entries(settings).sort(([a], [b]) => a.localeCompare(b));
      const original = new Map<string, unknown>(entries);
      const fields: FormFieldSpec[] = entries.map(([key, value]) => {
        if (typeof value === 'boolean') {
          return { key, label: key, type: 'boolean', value };
        }
        if (typeof value === 'number') {
          return { key, label: key, type: 'number', value: String(value) };
        }
        if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
          return { key, label: key, type: 'text', value: jsonStringify(value), description: 'JSON value' };
        }
        if (value === null) {
          return { key, label: key, type: 'text', value: '', description: 'null (or JSON/string)' };
        }
        const isSecret = /(apiKey|secret|token|password)$/i.test(key);
        return {
          key,
          label: key,
          type: isSecret ? 'password' : 'text',
          value: String(value),
        };
      });
      this.openForm(
        'Site settings',
        fields,
        async (values) => {
          const patch: Record<string, unknown> = {};
          for (const [key, originalValue] of original.entries()) {
            const value = values[key];
            if (typeof originalValue === 'boolean') {
              if (Boolean(value) !== originalValue) patch[key] = Boolean(value);
            } else if (typeof originalValue === 'number') {
              const num = Number(value);
              if (!Number.isFinite(num)) throw new Error(`${key} must be a number.`);
              if (num !== originalValue) patch[key] = num;
            } else if (Array.isArray(originalValue) || (originalValue !== null && typeof originalValue === 'object')) {
              const raw = String(value ?? '').trim();
              let parsed: unknown;
              try {
                parsed = JSON.parse(raw);
              } catch {
                throw new Error(`${key} must be valid JSON.`);
              }
              if (jsonStringify(parsed) !== jsonStringify(originalValue)) patch[key] = parsed;
            } else if (originalValue === null) {
              const raw = String(value ?? '').trim();
              let parsed: unknown = null;
              if (raw) {
                if (raw.startsWith('[') || raw.startsWith('{') || raw.startsWith('"') || raw === 'true' || raw === 'false') {
                  try {
                    parsed = JSON.parse(raw);
                  } catch {
                    parsed = raw;
                  }
                } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
                  parsed = Number(raw);
                } else parsed = raw;
              }
              if (jsonStringify(parsed) !== jsonStringify(originalValue)) patch[key] = parsed;
            } else if (String(value) !== String(originalValue)) {
              patch[key] = String(value);
            }
          }
          if (Object.keys(patch).length === 0) {
            this.setToast('No settings changed.', 'info', 1500);
            return;
          }
          await this.api.adminUpdateSettings(patch);
          this.setToast(`Updated ${Object.keys(patch).length} setting(s).`, 'success');
        },
        { submitLabel: 'Save site settings', description: 'All fields from GET /api/admin/settings. Only changed values are sent.' }
      );
    });
  }

  private openAdminDevicePolicyForm(): void {
    this.runAction(async () => {
      const data = await this.api.adminFetchDevices();
      const s = data.settings ?? {};
      const allowedRaw = s.allowedTools;
      this.openForm(
        'Remote device policy',
        [
          { key: 'enabled', label: 'Remote device control enabled', type: 'boolean', value: Boolean(s.enabled) },
          { key: 'toolTimeoutMs', label: 'Tool timeout (ms)', type: 'number', value: String(s.toolTimeoutMs ?? 120000) },
          {
            key: 'allowedTools',
            label: 'Allowed tools (JSON array or blank for all)',
            type: 'text',
            value: Array.isArray(allowedRaw) ? JSON.stringify(allowedRaw) : '',
            description: 'Example: ["device_info","shell_exec","fs_list"] · blank means allow all tools',
          },
          {
            key: 'maxTransferUploadBytes',
            label: 'Max transfer upload bytes',
            type: 'number',
            value: String(s.maxTransferUploadBytes ?? 20971520),
          },
          {
            key: 'maxTransferDownloadBytes',
            label: 'Max transfer download bytes',
            type: 'number',
            value: String(s.maxTransferDownloadBytes ?? 20971520),
          },
        ],
        async (values) => {
          const rawTools = String(values.allowedTools ?? '').trim();
          let allowedTools: string[] | null = null;
          if (rawTools) {
            const parsed = parseJsonField(rawTools);
            if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== 'string')) {
              throw new Error('allowedTools must be a JSON array of strings.');
            }
            allowedTools = parsed as string[];
          }
          await this.api.adminUpdateDeviceSettings({
            enabled: Boolean(values.enabled),
            toolTimeoutMs: Number(values.toolTimeoutMs),
            allowedTools,
            maxTransferUploadBytes: Number(values.maxTransferUploadBytes),
            maxTransferDownloadBytes: Number(values.maxTransferDownloadBytes),
          });
          this.setToast('Remote device policy saved.', 'success');
        },
        { submitLabel: 'Save policy' }
      );
    });
  }

  private openAdminOnlineDevices(): Promise<void> {
    return this.runAsync(async () => {
      const data = await this.api.adminFetchDevices();
      const lines: string[] = [];
      for (const entry of data.userDevices ?? []) {
        lines.push(`${entry.username} (${entry.email || entry.userId})`);
        for (const device of entry.devices) {
          lines.push(
            `  ${device.online ? '● online' : '○ offline'} ${device.name} · ${device.platform} · ${device.deviceId} · chats: ${device.attachedConversationIds.join(', ') || 'none'}`
          );
        }
      }
      this.openText('Online remote devices', lines.join('\n') || 'No users currently have online devices.', 'Esc close');
    });
  }

  private async runAsync(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.setToast(errorText(err), 'error', 6000);
    } finally {
      this.requestRender();
    }
  }

  private openAdminProviders(): void {
    this.runAction(async () => {
      const providers = await this.api.adminFetchProviders();
      const items: PickerItem[] = [
        { id: '__new__', label: 'New provider', detail: 'Add an ACP harness or API provider (JSON)', accent: 'mint' },
        ...providers.map((p) => ({
          id: String(p.id ?? ''),
          label: String(p.name ?? p.id ?? 'Provider'),
          detail: `${String(p.kind ?? '')} · ${p.enabled ? 'enabled' : 'disabled'} · ${String(p.command ?? p.baseUrl ?? '')}`,
          badge: String(p.builtIn ? 'built-in' : p.kind ?? ''),
        })),
      ];
      this.openPicker(
        'Providers',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New provider',
                {
                  name: 'New Provider',
                  kind: 'acp',
                  description: '',
                  command: 'npx',
                  args: [],
                  enabled: true,
                  autoScanModels: false,
                },
                async (payload) => {
                  await this.api.adminSaveProvider(payload);
                  this.setToast('Provider created.', 'success');
                },
                { after: () => this.openAdminProviders() }
              );
              return;
            }
            const provider = providers.find((p) => String(p.id) === item.id);
            if (!provider) return;
            this.openPicker(
              `Provider: ${String(provider.name)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'toggle', label: provider.enabled ? 'Disable provider' : 'Enable provider' },
                { id: 'scan', label: 'Scan models' },
                { id: 'delete', label: 'Delete provider', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit provider: ${String(provider.name)}`,
                      provider,
                      async (payload) => {
                        await this.api.adminSaveProvider({ ...payload, id: provider.id });
                        this.setToast('Provider saved.', 'success');
                      },
                      { after: () => this.openAdminProviders() }
                    );
                  } else if (action.id === 'toggle') {
                    await this.api.adminSaveProvider({ ...provider, enabled: !provider.enabled });
                    this.setToast(`Provider ${provider.enabled ? 'disabled' : 'enabled'}.`, 'success');
                    this.openAdminProviders();
                  } else if (action.id === 'scan') {
                    const res = await this.api.adminScanProvider(String(provider.id));
                    this.openText(
                      `Scan ${String(provider.name)}`,
                      res.error ? `Error: ${res.error}` : `Scan complete. Added: ${res.added?.length ?? 0} model(s).`,
                      'Esc close'
                    );
                  } else if (action.id === 'delete') {
                    const ok = await this.confirm('Delete provider', `Delete provider "${String(provider.name)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeleteProvider(String(provider.id));
                    this.setToast('Provider deleted.', 'success');
                    this.openAdminProviders();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminAccounts(): void {
    this.runAction(async () => {
      const accounts = await this.api.adminFetchAccounts();
      const items: PickerItem[] = accounts.map((a) => ({
        id: String(a.id ?? ''),
        label: String(a.label ?? a.id ?? 'Account'),
        detail: `${String(a.providerId ?? '')} · ${String(a.status ?? '')} · ${String(a.authState ?? '')}${a.hasApiKey ? ' · key set' : ''}`,
        accent: a.status === 'active' ? 'mint' : a.status === 'disabled' ? 'red' : 'amber',
      }));
      if (items.length === 0) {
        this.setToast('No accounts configured.', 'info');
        return;
      }
      this.openPicker(
        'Provider accounts',
        items,
        (item) => {
          this.runAction(async () => {
            const account = accounts.find((a) => String(a.id) === item.id);
            if (!account) return;
            this.openPicker(
              `Account: ${String(account.label)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'reset', label: 'Reset rate limit / cooldown' },
                { id: 'scan', label: 'Scan models' },
                { id: 'delete', label: 'Delete account', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit account: ${String(account.label)}`,
                      account,
                      async (payload) => {
                        await this.api.adminSaveAccount({ ...payload, id: account.id });
                        this.setToast('Account saved.', 'success');
                      },
                      { description: 'Leave apiKey blank/omit to keep the existing encrypted key.', after: () => this.openAdminAccounts() }
                    );
                  } else if (action.id === 'reset') {
                    await this.api.adminResetAccount(String(account.id));
                    this.setToast('Account reset.', 'success');
                    this.openAdminAccounts();
                  } else if (action.id === 'scan') {
                    const res = await this.api.adminScanAccount(String(account.id));
                    this.openText('Scan account', res.error ? `Error: ${res.error}` : `Added ${res.added?.length ?? 0} model(s).`, 'Esc close');
                  } else if (action.id === 'delete') {
                    const ok = await this.confirm('Delete account', `Delete account "${String(account.label)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeleteAccount(String(account.id));
                    this.setToast('Account deleted.', 'success');
                    this.openAdminAccounts();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminModels(): void {
    this.runAction(async () => {
      const models = await this.api.adminFetchModels();
      const items: PickerItem[] = models.map((m) => ({
        id: String(m.id ?? ''),
        label: String(m.displayName ?? m.id ?? 'Model'),
        detail: `${String(m.id ?? '')} · ${String(m.providerId ?? '')} · ${String(m.accessScope ?? '')} · ${m.enabled ? 'enabled' : 'disabled'}`,
        accent: m.accessScope === 'hidden' ? 'red' : m.accessScope === 'admin_only' ? 'amber' : 'mint',
      }));
      if (items.length === 0) {
        this.setToast('No models configured. Add a provider and scan models first.', 'info');
        return;
      }
      this.openPicker(
        'Admin models',
        items,
        (item) => {
          this.runAction(async () => {
            const model = models.find((m) => String(m.id) === item.id);
            if (!model) return;
            this.openPicker(
              `Model: ${String(model.displayName ?? model.id)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'access', label: 'Set access scope' },
                { id: 'toggle', label: model.enabled ? 'Disable model' : 'Enable model' },
                { id: 'reset', label: 'Reset from provider defaults' },
                { id: 'delete', label: 'Delete model', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit model: ${String(model.displayName ?? model.id)}`,
                      model,
                      async (payload) => {
                        await this.api.adminSaveModel({ ...payload, id: model.id });
                        this.setToast('Model saved.', 'success');
                      },
                      { after: () => this.openAdminModels() }
                    );
                  } else if (action.id === 'access') {
                    this.openPicker(
                      'Access scope',
                      [
                        { id: 'all', label: 'all', detail: 'Visible to every user' },
                        { id: 'admin_only', label: 'admin_only', detail: 'Only admins can use this model' },
                        { id: 'hidden', label: 'hidden', detail: 'Hidden from everyone' },
                      ],
                      async (scopeItem) => {
                        await this.api.adminSaveModel({ ...model, id: model.id, accessScope: scopeItem.id });
                        this.setToast(`Access scope set to ${scopeItem.id}.`, 'success');
                        this.openAdminModels();
                      },
                      { searchable: false }
                    );
                  } else if (action.id === 'toggle') {
                    await this.api.adminSaveModel({ ...model, id: model.id, enabled: !model.enabled });
                    this.setToast(`Model ${model.enabled ? 'disabled' : 'enabled'}.`, 'success');
                    this.openAdminModels();
                  } else if (action.id === 'reset') {
                    await this.api.adminResetModel(String(model.id));
                    this.setToast('Model reset.', 'success');
                    this.openAdminModels();
                  } else if (action.id === 'delete') {
                    const ok = await this.confirm('Delete model', `Delete model "${String(model.displayName ?? model.id)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeleteModel(String(model.id));
                    this.setToast('Model deleted.', 'success');
                    this.openAdminModels();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: true }
      );
    });
  }

  private openAdminUsers(): void {
    this.runAction(async () => {
      const users = await this.api.adminFetchUsers();
      const items: PickerItem[] = users.map((u) => ({
        id: u.id,
        label: `${u.username} (${u.role})`,
        detail: `${u.email} · ${u.conversationCount} chats · ${u.messageCount} messages · ${formatBytes(u.diskUsageBytes)}`,
        badge: u.role,
      }));
      this.openPicker(
        'Users',
        items,
        (item) => {
          this.runAction(async () => {
            const user = users.find((u) => u.id === item.id);
            if (!user) return;
            this.openPicker(
              `User: ${user.username}`,
              [
                { id: 'role', label: user.role === 'admin' ? 'Demote to user' : 'Promote to admin' },
                { id: 'email', label: 'Change email' },
                { id: 'password', label: 'Reset password' },
                { id: 'chats', label: 'View chats' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'role') {
                    await this.api.adminUpdateUser(user.id, { role: user.role === 'admin' ? 'user' : 'admin' });
                    this.setToast('Role updated.', 'success');
                    this.openAdminUsers();
                  } else if (action.id === 'email') {
                    this.openForm(
                      `Email for ${user.username}`,
                      [{ key: 'email', label: 'Email', type: 'text', value: user.email, required: true }],
                      async (values) => {
                        await this.api.adminUpdateUser(user.id, { email: String(values.email).trim() });
                        this.setToast('Email updated.', 'success');
                        this.openAdminUsers();
                      },
                      { submitLabel: 'Save email' }
                    );
                  } else if (action.id === 'password') {
                    this.openForm(
                      `Reset password for ${user.username}`,
                      [{ key: 'password', label: 'New password (min 6 chars)', type: 'password', required: true }],
                      async (values) => {
                        await this.api.adminUpdateUser(user.id, { newPassword: String(values.password) });
                        this.setToast('Password reset.', 'success');
                      },
                      { submitLabel: 'Reset password' }
                    );
                  } else if (action.id === 'chats') {
                    const data = await this.api.request<{
                      user: UserPublic;
                      chats: Array<Conversation & { diskUsageBytes?: number }>;
                    }>('GET', `/api/admin/users/${encodeURIComponent(user.id)}/chats`);
                    const lines = (data.chats ?? []).map(
                      (c) =>
                        `${c.id}  ${c.title}  · ${c.messageCount ?? 0} msgs · ${formatBytes(c.diskUsageBytes ?? 0)} · ${formatRelativeTime(c.updatedAt)}`
                    );
                    this.openText(`Chats for ${user.username}`, lines.join('\n') || 'No chats.', 'Esc close');
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: users.length > 8 }
      );
    });
  }

  private openAdminRegistry(): void {
    this.runAction(async () => {
      const agents = await this.api.adminFetchRegistry();
      const items: PickerItem[] = agents.map((a) => ({
        id: a.id,
        label: a.name,
        detail: `${a.version} · ${a.description || ''}${a.installedVersion ? ' · installed ' + a.installedVersion : ''}`,
        badge: a.installedVersion ? 'installed' : a.distributionKinds.join('/'),
        accent: a.installedVersion ? 'mint' : undefined,
      }));
      this.openPicker(
        'ACP Registry',
        items,
        (item) => {
          this.runAction(async () => {
            const agent = agents.find((a) => a.id === item.id);
            if (!agent) return;
            const actions: PickerItem[] = agent.installedVersion
              ? [{ id: 'uninstall', label: 'Uninstall', accent: 'red' }]
              : [{ id: 'install', label: 'Install agent', accent: 'mint' }];
            this.openPicker(
              `ACP: ${agent.name}`,
              actions,
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'install') {
                    await this.api.adminInstallRegistryAgent(agent.id);
                    this.setToast(`Installed ${agent.name}.`, 'success');
                  } else {
                    const providers = await this.api.adminFetchProviders();
                    const provider = providers.find((p) => String(p.registryAgentId ?? '') === agent.id);
                    if (!provider) {
                      this.setToast('Could not find matching installed provider.', 'warning');
                      return;
                    }
                    await this.api.adminUninstallRegistryAgent(String(provider.id));
                    this.setToast(`Uninstalled ${agent.name}.`, 'success');
                  }
                  this.openAdminRegistry();
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: true }
      );
    });
  }

  private openAdminAgents(): void {
    this.runAction(async () => {
      const agents = await this.api.adminFetchAgents();
      const items: PickerItem[] = [
        { id: '__new__', label: 'New global agent', detail: 'JSON editor', accent: 'mint' },
        ...agents.map((a) => ({
          id: String(a.id ?? ''),
          label: String(a.name ?? a.id ?? 'Agent'),
          detail: `${String(a.baseModelId ?? '')} · ${a.enabled ? 'enabled' : 'disabled'} · ${String(a.accessScope ?? '')}`,
        })),
      ];
      this.openPicker(
        'Global agents',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New global agent',
                {
                  name: 'Global Agent',
                  description: '',
                  baseModelId: this.visibleModels()[0]?.id ?? '',
                  systemPrompt: '',
                  isGlobal: true,
                  accessScope: 'all',
                  enabledTools: {},
                  enabled: true,
                },
                async (payload) => {
                  await this.api.adminSaveAgent(payload);
                  this.setToast('Global agent saved.', 'success');
                },
                { after: () => this.openAdminAgents() }
              );
              return;
            }
            const agent = agents.find((a) => String(a.id) === item.id);
            if (!agent) return;
            this.openPicker(
              `Global agent: ${String(agent.name)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'delete', label: 'Delete agent', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit global agent: ${String(agent.name)}`,
                      agent,
                      async (payload) => {
                        await this.api.adminSaveAgent({ ...payload, id: agent.id });
                        this.setToast('Global agent saved.', 'success');
                      },
                      { after: () => this.openAdminAgents() }
                    );
                  } else {
                    const ok = await this.confirm('Delete global agent', `Delete "${String(agent.name)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeleteAgent(String(agent.id));
                    this.setToast('Global agent deleted.', 'success');
                    this.openAdminAgents();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminPrompts(): void {
    this.runAction(async () => {
      const prompts = await this.api.adminFetchPrompts();
      const items: PickerItem[] = [
        { id: '__new__', label: 'New global prompt', accent: 'mint' },
        ...prompts.map((p) => ({
          id: String(p.id ?? ''),
          label: String(p.name ?? p.id ?? 'Prompt'),
          detail: `/${String(p.slug ?? '')} · ${p.isGlobal ? 'global' : 'personal'} · ${String(p.accessScope ?? '')}`,
        })),
      ];
      this.openPicker(
        'Global prompts',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New global prompt',
                { name: 'Global Prompt', slug: 'global-prompt', description: '', content: '', isGlobal: true, accessScope: 'all', enabled: true },
                async (payload) => {
                  await this.api.adminSavePrompt(payload);
                  this.setToast('Global prompt saved.', 'success');
                },
                { after: () => this.openAdminPrompts() }
              );
              return;
            }
            const prompt = prompts.find((p) => String(p.id) === item.id);
            if (!prompt) return;
            this.openPicker(
              `Prompt: ${String(prompt.name)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'delete', label: 'Delete prompt', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit prompt: ${String(prompt.name)}`,
                      prompt,
                      async (payload) => {
                        await this.api.adminSavePrompt({ ...payload, id: prompt.id });
                        this.setToast('Prompt saved.', 'success');
                      },
                      { after: () => this.openAdminPrompts() }
                    );
                  } else {
                    const ok = await this.confirm('Delete prompt', `Delete "${String(prompt.name)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeletePrompt(String(prompt.id));
                    this.setToast('Prompt deleted.', 'success');
                    this.openAdminPrompts();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminSkills(): void {
    this.runAction(async () => {
      const skills = await this.api.adminFetchSkills();
      const items: PickerItem[] = [
        { id: '__new__', label: 'New global skill', accent: 'mint' },
        ...skills.map((s) => ({
          id: String(s.id ?? ''),
          label: String(s.name ?? s.id ?? 'Skill'),
          detail: `/${String(s.slug ?? '')} · ${s.isGlobal ? 'global' : 'personal'} · ${s.enabled ? 'enabled' : 'disabled'}`,
        })),
      ];
      this.openPicker(
        'Global skills',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New global skill',
                { name: 'Global Skill', slug: 'global-skill', description: '', instructions: '', isGlobal: true, accessScope: 'all', enabled: true },
                async (payload) => {
                  await this.api.adminSaveSkill(payload);
                  this.setToast('Global skill saved.', 'success');
                },
                { after: () => this.openAdminSkills() }
              );
              return;
            }
            const skill = skills.find((s) => String(s.id) === item.id);
            if (!skill) return;
            this.openPicker(
              `Skill: ${String(skill.name)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'delete', label: 'Delete skill', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit skill: ${String(skill.name)}`,
                      skill,
                      async (payload) => {
                        await this.api.adminSaveSkill({ ...payload, id: skill.id });
                        this.setToast('Skill saved.', 'success');
                      },
                      { after: () => this.openAdminSkills() }
                    );
                  } else {
                    const ok = await this.confirm('Delete skill', `Delete "${String(skill.name)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeleteSkill(String(skill.id));
                    this.setToast('Skill deleted.', 'success');
                    this.openAdminSkills();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminMcpServers(): void {
    this.runAction(async () => {
      const servers = await this.api.adminFetchMcpServers();
      const items: PickerItem[] = [
        { id: '__new__', label: 'New admin MCP server', accent: 'mint' },
        ...servers.map((s) => ({
          id: String(s.id ?? ''),
          label: String(s.name ?? s.id ?? 'Server'),
          detail: `${String(s.transport ?? '')} · ${s.enabled ? 'enabled' : 'disabled'} · ${String(s.accessScope ?? '')} · ${String(s.lastStatus ?? s.lastError ?? '')}`,
        })),
      ];
      this.openPicker(
        'Admin MCP servers',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__new__') {
              this.openJsonEditor(
                'New admin MCP server',
                { name: 'New MCP', description: '', transport: 'http', url: '', authMode: 'none', accessScope: 'all', enabled: true },
                async (payload) => {
                  await this.api.adminSaveMcpServer(payload);
                  this.setToast('Admin MCP server saved.', 'success');
                },
                { after: () => this.openAdminMcpServers() }
              );
              return;
            }
            const server = servers.find((s) => String(s.id) === item.id);
            if (!server) return;
            this.openPicker(
              `MCP: ${String(server.name)}`,
              [
                { id: 'edit', label: 'Edit JSON' },
                { id: 'test', label: 'Test connection' },
                { id: 'delete', label: 'Delete server', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'edit') {
                    this.openJsonEditor(
                      `Edit MCP: ${String(server.name)}`,
                      server,
                      async (payload) => {
                        await this.api.adminSaveMcpServer({ ...payload, id: server.id });
                        this.setToast('Admin MCP server saved.', 'success');
                      },
                      { after: () => this.openAdminMcpServers() }
                    );
                  } else if (action.id === 'test') {
                    const res = await this.api.request<{
                      ok: boolean;
                      tools?: Array<{ name: string; description?: string }>;
                      error?: string;
                    }>('POST', `/api/admin/mcp/servers/${encodeURIComponent(String(server.id))}/test`);
                    this.openText(
                      `Test ${String(server.name)}`,
                      res.ok
                        ? `Connected.\n${(res.tools ?? []).map((t) => `- ${t.name}${t.description ? ` — ${t.description}` : ''}`).join('\n') || '(no tools)'}`
                        : `Failed: ${res.error ?? 'unknown error'}`,
                      'Esc close'
                    );
                  } else {
                    const ok = await this.confirm('Delete MCP server', `Delete "${String(server.name)}"?`, true);
                    if (!ok) return;
                    await this.api.adminDeleteMcpServer(String(server.id));
                    this.setToast('Admin MCP server deleted.', 'success');
                    this.openAdminMcpServers();
                  }
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminContainers(): void {
    this.runAction(async () => {
      const containers = await this.api.adminFetchContainers();
      const items: PickerItem[] = [
        { id: '__reap__', label: 'Reap stale containers', detail: 'Remove containers past retention', accent: 'amber' },
        ...containers.map((c) => ({
          id: c.name,
          label: c.name,
          detail: `${c.status} · ${c.image} · conv ${c.conversationId} · user ${c.userId}`,
        })),
      ];
      this.openPicker(
        'Managed containers',
        items,
        (item) => {
          this.runAction(async () => {
            if (item.id === '__reap__') {
              const res = await this.api.adminReapContainers();
              this.setToast(`Reaped ${res.affected} container(s).`, 'success');
              this.openAdminContainers();
              return;
            }
            const container = containers.find((c) => c.name === item.id);
            if (!container) return;
            this.openPicker(
              `Container: ${container.name}`,
              [
                { id: 'stop', label: 'Stop container', accent: 'amber' },
                { id: 'remove', label: 'Remove container', accent: 'red' },
              ],
              (action) => {
                this.runAction(async () => {
                  if (action.id === 'stop') await this.api.adminStopContainer(container.name);
                  else await this.api.adminRemoveContainer(container.name);
                  this.setToast(`Container ${action.id === 'stop' ? 'stopped' : 'removed'}.`, 'success');
                  this.openAdminContainers();
                });
              },
              { searchable: false }
            );
          });
        },
        { searchable: containers.length > 8 }
      );
    });
  }

  private openAdminForwards(): void {
    this.runAction(async () => {
      const forwards = await this.api.adminFetchForwards();
      const items: PickerItem[] = forwards.map((f) => ({
        id: f.id,
        label: `:${f.containerPort} ${f.label || ''}`.trim(),
        detail: `${f.status} · conv ${f.conversationId} · ${f.publicAccess ? 'public' : 'private'} · ${this.serverUrl}/p/${f.shareToken}`,
      }));
      if (items.length === 0) {
        this.setToast('No port forwards.', 'info');
        return;
      }
      this.openPicker(
        'All port forwards',
        items,
        (item) => {
          this.runAction(async () => {
            const forward = forwards.find((f) => f.id === item.id);
            if (!forward) return;
            const ok = await this.confirm('Delete port forward', `Delete forward :${forward.containerPort}?`, true);
            if (!ok) return;
            await this.api.adminDeleteForward(forward.id);
            this.setToast('Port forward deleted.', 'success');
            this.openAdminForwards();
          });
        },
        { searchable: items.length > 8 }
      );
    });
  }

  private openAdminLogsForm(): void {
    this.openForm(
      'Server logs',
      [
        {
          key: 'level',
          label: 'Minimum level',
          type: 'select',
          value: 'debug',
          options: [
            { label: 'debug', value: 'debug' },
            { label: 'info', value: 'info' },
            { label: 'warn', value: 'warn' },
            { label: 'error', value: 'error' },
          ],
        },
        { key: 'query', label: 'Filter text (optional)', type: 'text' },
        { key: 'limit', label: 'Limit', type: 'number', value: '200' },
      ],
      async (values) => {
        const res = await this.api.adminFetchLogs(
          String(values.level),
          String(values.query ?? ''),
          Math.max(1, Math.min(1000, Number(values.limit) || 200))
        );
        const lines = (res.entries ?? []).map((entry) => {
          const ts = entry.timestamp ? String(entry.timestamp) : '';
          const level = entry.level ? String(entry.level).toUpperCase().padEnd(5) : '';
          const cat = entry.category ? `[${String(entry.category)}] ` : '';
          return `${ts} ${level} ${cat}${String(entry.message ?? jsonStringify(entry))}`;
        });
        this.openText(
          'Server logs',
          lines.join('\n') || 'No log entries matched.',
          'Esc close'
        );
      },
      { submitLabel: 'Load logs' }
    );
  }

}

function validatePolicyValue(value: string): PermissionPolicy | null {
  return isPermissionPolicy(value) ? value : null;
}

function validateThinkingValue(value: string): ThinkingLevel | null {
  return isThinkingLevel(value) ? value : null;
}

export async function runTui(ctx: CliContext, flags: ParsedFlags): Promise<number> {
  if (!ctx.stdinIsTTY) {
    throw new UsageError(
      'The full-screen TUI requires an interactive terminal. Use "ensemble prompt" or "ensemble conversations" for scripting.'
    );
  }
  const app = new TuiApp(ctx, flags);
  const onSigint = () => app.forceStop(130);
  const onSigterm = () => app.forceStop(143);
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  try {
    return await app.run();
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}
