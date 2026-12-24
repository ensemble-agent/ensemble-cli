import type { EnsembleApi } from './api.js';
import type { EnsembleWs } from './ws.js';
import type { StreamRenderer } from './renderer.js';
import type {
  ChatAttachment,
  ChatMessage,
  Conversation,
  ConversationContextUsage,
  PermissionPolicy,
  PermissionRequestItem,
  PlanEntryItem,
  QueuedPromptItem,
  SessionRuntimeState,
  ThinkingLevel,
  ToolCallItem,
  WsServerMessage,
} from './types.js';
import { CliError, ConnectionError } from './errors.js';

export interface TurnResult {
  conversationId: string;
  messageId: string;
  content: string;
  thought: string;
  toolCalls: ToolCallItem[];
  plan: PlanEntryItem[];
  permissions: PermissionRequestItem[];
  stopReason?: string;
  error?: string;
  cancelledByUser?: boolean;
}

export interface PermissionDecision {
  optionId?: string;
  cancelled?: boolean;
}

export type PermissionHandler = (
  permission: PermissionRequestItem,
  context: { conversationId: string; messageId: string }
) => Promise<PermissionDecision>;

export interface SendPromptOptions {
  modelEntryId?: string;
  permissionPolicy?: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  deliveryMode?: 'steer' | 'queue';
  modelName?: string | null;
  attachments?: ChatAttachment[];
}

export interface ChatSessionOptions {
  api: EnsembleApi;
  ws: EnsembleWs;
  renderer: StreamRenderer;
  permissionHandler: PermissionHandler;
  conversationId?: string | null;
  modelEntryId?: string | null;
  permissionPolicy?: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  onConversationUpdated?: (conversation: Conversation) => void;
  onSessionState?: (state: SessionRuntimeState) => void;
  onContextUsage?: (usage: ConversationContextUsage) => void;
  onQueueUpdated?: (queue: QueuedPromptItem[]) => void;
  onRunningChange?: (conversationId: string, running: boolean) => void;
  onReconnected?: () => void;
  onFatal?: (error: Error) => void;
}

interface ActiveTurn {
  startedAt: number;
  messageId: string | null;
  content: string;
  thought: string;
  toolCalls: Map<string, ToolCallItem>;
  plan: PlanEntryItem[];
  permissions: PermissionRequestItem[];
  handledPermissionIds: Set<string>;
  cancelled: boolean;
  done: boolean;
  resolve: (result: TurnResult) => void;
  reject: (error: Error) => void;
  permissionQueue: Promise<void>;
  fallbackTimer?: NodeJS.Timeout;
  reconcileTimer?: NodeJS.Timeout;
}

export class ChatSession {
  private readonly api: EnsembleApi;
  private readonly ws: EnsembleWs;
  private readonly renderer: StreamRenderer;
  private readonly permissionHandler: PermissionHandler;
  private readonly options: ChatSessionOptions;

  private conversationId: string | null;
  private subscribedConversationId: string | null = null;
  private modelEntryId: string | null;
  private permissionPolicy: PermissionPolicy;
  private thinkingLevel: ThinkingLevel | null;
  private runtimeState: SessionRuntimeState | null = null;
  private contextUsage: ConversationContextUsage | null = null;
  private conversation: Conversation | null = null;
  private activeTurn: ActiveTurn | null = null;
  private activeModelName: string | null = null;
  private readonly handledPermissionIds = new Set<string>();
  private disposed = false;

  private readonly onWsOpen = (reconnected: boolean) => {
    if (this.disposed) return;
    if (this.conversationId) {
      this.subscribe(this.conversationId);
    }
    if (reconnected) {
      this.renderer.onReconnected();
      this.options.onReconnected?.();
      this.scheduleReconcile();
    }
  };

  private readonly onWsMessage = (message: WsServerMessage) => {
    if (this.disposed) return;
    this.handleMessage(message);
  };

  private readonly onWsReconnecting = (attempt: number, delayMs: number) => {
    if (this.disposed) return;
    this.renderer.onReconnectScheduled(attempt, delayMs);
  };

  private readonly onWsFatal = (error: Error) => {
    if (this.disposed) return;
    this.failActiveTurn(error);
    this.options.onFatal?.(error);
  };

  constructor(options: ChatSessionOptions) {
    this.options = options;
    this.api = options.api;
    this.ws = options.ws;
    this.renderer = options.renderer;
    this.permissionHandler = options.permissionHandler;
    this.conversationId = options.conversationId ?? null;
    this.modelEntryId = options.modelEntryId ?? null;
    this.permissionPolicy = options.permissionPolicy ?? 'ask';
    this.thinkingLevel = options.thinkingLevel ?? null;
    this.ws.on('open', this.onWsOpen);
    this.ws.on('message', this.onWsMessage);
    this.ws.on('reconnecting', this.onWsReconnecting);
    this.ws.on('fatal', this.onWsFatal);
  }

  get currentConversationId(): string | null {
    return this.conversationId;
  }

  get currentRuntimeState(): SessionRuntimeState | null {
    return this.runtimeState;
  }

  get currentContextUsage(): ConversationContextUsage | null {
    return this.contextUsage;
  }

  get currentConversation(): Conversation | null {
    return this.conversation;
  }

  get isTurnActive(): boolean {
    return this.activeTurn !== null;
  }

  clearConversation(): void {
    this.clearTurnTimers();
    this.conversationId = null;
    this.subscribedConversationId = null;
    this.runtimeState = null;
    this.contextUsage = null;
    this.conversation = null;
    this.handledPermissionIds.clear();
  }

  setConversation(
    conversationId: string,
    options: {
      modelEntryId?: string | null;
      permissionPolicy?: PermissionPolicy;
      thinkingLevel?: ThinkingLevel | null;
    } = {}
  ): void {
    this.clearTurnTimers();
    this.conversationId = conversationId;
    if (options.modelEntryId !== undefined) this.modelEntryId = options.modelEntryId;
    if (options.permissionPolicy !== undefined) this.permissionPolicy = options.permissionPolicy;
    if (options.thinkingLevel !== undefined) this.thinkingLevel = options.thinkingLevel;
    this.handledPermissionIds.clear();
    if (this.ws.isOpen) this.subscribe(conversationId);
  }

  setSelection(options: {
    modelEntryId?: string | null;
    permissionPolicy?: PermissionPolicy;
    thinkingLevel?: ThinkingLevel | null;
  }): void {
    if (options.modelEntryId !== undefined) this.modelEntryId = options.modelEntryId;
    if (options.permissionPolicy !== undefined) this.permissionPolicy = options.permissionPolicy;
    if (options.thinkingLevel !== undefined) this.thinkingLevel = options.thinkingLevel;
  }

  setThinkingLevelLive(level: ThinkingLevel): void {
    this.thinkingLevel = level;
    if (this.conversationId && this.ws.isOpen) {
      this.ws.send({
        type: 'set_thinking_level',
        conversationId: this.conversationId,
        thinkingLevel: level,
      });
    }
  }

  private subscribe(conversationId: string): void {
    if (!this.ws.isOpen) return;
    this.subscribedConversationId = conversationId;
    this.ws.send({ type: 'subscribe', conversationId });
  }

  async start(): Promise<void> {
    await this.ws.start();
    if (this.conversationId && this.subscribedConversationId !== this.conversationId) {
      this.subscribe(this.conversationId);
    }
  }

  sendPrompt(content: string, options: SendPromptOptions = {}): Promise<TurnResult> {
    if (this.activeTurn) {
      return Promise.reject(new CliError('A reply is already streaming. Cancel it first.'));
    }
    if (!this.conversationId) {
      return Promise.reject(new CliError('No conversation is selected.'));
    }
    const modelEntryId = options.modelEntryId ?? this.modelEntryId;
    if (!modelEntryId) {
      return Promise.reject(new CliError('No model is selected. Use --model or /model.'));
    }
    this.activeModelName = options.modelName ?? this.activeModelName;
    const conversationId = this.conversationId;
    const permissionPolicy = options.permissionPolicy ?? this.permissionPolicy;
    const thinkingLevel =
      options.thinkingLevel !== undefined ? options.thinkingLevel : this.thinkingLevel;
    this.modelEntryId = modelEntryId;
    this.permissionPolicy = permissionPolicy;
    this.thinkingLevel = thinkingLevel;

    return new Promise<TurnResult>((resolve, reject) => {
      const turn: ActiveTurn = {
        startedAt: Date.now(),
        messageId: null,
        content: '',
        thought: '',
        toolCalls: new Map(),
        plan: [],
        permissions: [],
        handledPermissionIds: new Set(),
        cancelled: false,
        done: false,
        resolve,
        reject,
        permissionQueue: Promise.resolve(),
      };
      this.activeTurn = turn;
      this.renderer.resetTurn(options.modelName ?? null);

      const send = async () => {
        try {
          await this.ws.ensureOpen();
          if (this.activeTurn !== turn || turn.done) return;
          if (!this.ws.isOpen) {
            throw new ConnectionError('WebSocket connection is not open.');
          }
          const sent = this.ws.send({
            type: 'send_prompt',
            conversationId,
            content,
            ...(options.attachments && options.attachments.length > 0
              ? { attachments: options.attachments }
              : {}),
            modelEntryId,
            permissionPolicy,
            thinkingLevel: thinkingLevel ?? undefined,
            deliveryMode: options.deliveryMode,
          });
          if (!sent) throw new ConnectionError('Failed to send prompt over WebSocket.');
        } catch (err) {
          if (this.activeTurn === turn) {
            this.failActiveTurn(
              err instanceof Error ? err : new ConnectionError('Failed to send prompt.')
            );
          }
        }
      };
      void send();
    });
  }

  cancel(): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.done) return false;
    if (turn.cancelled) return true;
    turn.cancelled = true;
    this.renderer.onCancelling();
    const conversationId = this.conversationId;
    if (!conversationId) return false;
    const sendCancel = () => {
      if (this.ws.isOpen) {
        this.ws.send({ type: 'cancel_turn', conversationId });
      }
    };
    if (this.ws.isOpen) {
      sendCancel();
    } else {
      void this.ws
        .ensureOpen(5000)
        .then(() => {
          sendCancel();
        })
        .catch(() => {
          // fallback timer below resolves the turn
        });
    }
    if (!turn.fallbackTimer) {
      turn.fallbackTimer = setTimeout(() => {
        if (this.activeTurn === turn && !turn.done) {
          this.finalizeTurn(turn, {
            stopReason: 'cancelled',
            error: undefined,
            forceCancelled: true,
          });
        }
      }, 10_000);
      turn.fallbackTimer.unref?.();
    }
    return true;
  }

  private clearTurnTimers(): void {
    if (this.activeTurn?.fallbackTimer) clearTimeout(this.activeTurn.fallbackTimer);
    if (this.activeTurn?.reconcileTimer) clearTimeout(this.activeTurn.reconcileTimer);
  }

  private failActiveTurn(error: Error): void {
    const turn = this.activeTurn;
    if (!turn || turn.done) return;
    turn.done = true;
    if (turn.fallbackTimer) clearTimeout(turn.fallbackTimer);
    if (turn.reconcileTimer) clearTimeout(turn.reconcileTimer);
    this.activeTurn = null;
    turn.reject(error);
  }

  private finalizeTurn(
    turn: ActiveTurn,
    outcome: {
      stopReason?: string;
      error?: string;
      forceCancelled?: boolean;
    }
  ): void {
    if (turn.done) return;
    turn.done = true;
    if (turn.fallbackTimer) clearTimeout(turn.fallbackTimer);
    if (turn.reconcileTimer) clearTimeout(turn.reconcileTimer);
    const result: TurnResult = {
      conversationId: this.conversationId ?? '',
      messageId: turn.messageId ?? '',
      content: turn.content,
      thought: turn.thought,
      toolCalls: Array.from(turn.toolCalls.values()),
      plan: turn.plan,
      permissions: turn.permissions,
      stopReason: outcome.stopReason ?? (outcome.forceCancelled || turn.cancelled ? 'cancelled' : undefined),
      error: outcome.error,
      cancelledByUser: turn.cancelled || undefined,
    };
    if (this.activeTurn === turn) this.activeTurn = null;
    this.renderer.onTurnComplete({
      error: result.error,
      stopReason: result.stopReason,
      modelName: this.activeModelName,
    });
    turn.resolve(result);
  }

  private scheduleReconcile(): void {
    const turn = this.activeTurn;
    if (!turn || turn.done) return;
    if (turn.reconcileTimer) clearTimeout(turn.reconcileTimer);
    turn.reconcileTimer = setTimeout(() => {
      void this.reconcileFromServer();
    }, 150);
    turn.reconcileTimer.unref?.();
  }

  private async reconcileFromServer(): Promise<void> {
    const turn = this.activeTurn;
    const conversationId = this.conversationId;
    if (!turn || turn.done || !conversationId) return;
    try {
      const detail = await this.api.conversation(conversationId);
      if (this.activeTurn !== turn || turn.done) return;
      if (detail.runtimeState) {
        this.runtimeState = detail.runtimeState;
        this.options.onSessionState?.(detail.runtimeState);
      }
      if (detail.contextUsage) {
        this.contextUsage = detail.contextUsage;
        this.options.onContextUsage?.(detail.contextUsage);
      }
      let message: ChatMessage | undefined;
      if (turn.messageId) {
        message = detail.messages.find((m) => m.id === turn.messageId);
      }
      if (!message) {
        for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
          const candidate = detail.messages[i];
          if (candidate.role !== 'assistant') continue;
          if (
            candidate.isStreaming ||
            candidate.createdAt >= turn.startedAt - 1500 ||
            (turn.messageId && candidate.id === turn.messageId)
          ) {
            message = candidate;
            break;
          }
        }
      }
      if (!message) return;
      this.applySnapshot(message);
      if (!message.isStreaming && !turn.done) {
        this.finalizeTurn(turn, {
          stopReason: message.stopReason,
          error: message.error,
        });
      }
    } catch {
      // Reconnect snapshot may still arrive; ignore transient fetch errors.
    }
  }

  private handleMessage(message: WsServerMessage): void {
    switch (message.type) {
      case 'session_state': {
        if (message.state.conversationId !== this.conversationId) return;
        this.runtimeState = message.state;
        this.renderer.onSessionState(message.state);
        this.options.onSessionState?.(message.state);
        return;
      }
      case 'container_progress': {
        if (message.conversationId !== this.conversationId) return;
        this.renderer.onProgress(message.progress);
        return;
      }
      case 'message_created': {
        if (message.message.conversationId !== this.conversationId) return;
        if (message.message.role === 'assistant') {
          const turn = this.activeTurn;
          if (turn && !turn.messageId) turn.messageId = message.message.id;
          this.renderer.setModelName(message.message.modelDisplayName ?? null);
          this.renderer.onAssistantStart(message.message);
        }
        return;
      }
      case 'turn_delta': {
        if (message.conversationId !== this.conversationId) return;
        const turn = this.activeTurn;
        if (!turn || turn.done) return;
        if (!turn.messageId) turn.messageId = message.messageId;
        if (turn.messageId && message.messageId && turn.messageId !== message.messageId) return;
        if (message.deltaType === 'thought') {
          turn.thought += message.delta;
          this.renderer.onDelta('thought', message.delta);
        } else {
          turn.content += message.delta;
          this.renderer.onDelta('text', message.delta);
        }
        return;
      }
      case 'tool_call_update': {
        if (message.conversationId !== this.conversationId) return;
        const turn = this.activeTurn;
        if (!turn || turn.done) return;
        if (!turn.messageId) turn.messageId = message.messageId;
        if (turn.messageId && message.messageId && turn.messageId !== message.messageId) return;
        turn.toolCalls.set(message.toolCall.toolCallId, message.toolCall);
        this.renderer.onToolCall(message.toolCall);
        return;
      }
      case 'plan_update': {
        if (message.conversationId !== this.conversationId) return;
        const turn = this.activeTurn;
        if (!turn || turn.done) return;
        if (!turn.messageId) turn.messageId = message.messageId;
        turn.plan = message.plan;
        this.renderer.onPlan(message.plan);
        return;
      }
      case 'permission_request': {
        if (message.conversationId !== this.conversationId) return;
        const turn = this.activeTurn;
        if (turn && !turn.done) {
          if (!turn.messageId) turn.messageId = message.messageId;
          this.upsertPermission(turn, message.permission);
        }
        this.queuePermission(message.permission, message.messageId);
        return;
      }
      case 'permission_resolved': {
        if (message.conversationId !== this.conversationId) return;
        const turn = this.activeTurn;
        if (turn) {
          const target = turn.permissions.find((p) => p.requestId === message.requestId);
          if (target) {
            target.status = message.status;
            target.selectedOptionId = message.selectedOptionId;
          }
        }
        this.renderer.onPermissionResolved(message.status, message.selectedOptionId);
        return;
      }
      case 'turn_complete': {
        if (message.conversationId !== this.conversationId) return;
        const turn = this.activeTurn;
        if (!turn || turn.done) return;
        if (!turn.messageId && message.messageId) turn.messageId = message.messageId;
        this.finalizeTurn(turn, {
          stopReason: message.stopReason,
          error: message.error,
        });
        return;
      }
      case 'conversation_updated': {
        if (message.conversation.id !== this.conversationId) return;
        this.conversation = message.conversation;
        this.options.onConversationUpdated?.(message.conversation);
        return;
      }
      case 'conversation_running': {
        this.options.onRunningChange?.(message.conversationId, message.running);
        return;
      }
      case 'queue_updated': {
        if (message.conversationId !== this.conversationId) return;
        this.options.onQueueUpdated?.(message.queue);
        return;
      }
      case 'context_usage': {
        if (message.conversationId !== this.conversationId) return;
        this.contextUsage = message.usage;
        this.options.onContextUsage?.(message.usage);
        return;
      }
      case 'message_snapshot': {
        if (message.message.conversationId !== this.conversationId) return;
        if (message.message.role !== 'assistant') return;
        const turn = this.activeTurn;
        if (!turn || turn.done) {
          // Resuming a running chat: still surface any pending permission requests.
          for (const permission of message.message.permissions ?? []) {
            if (permission.status === 'pending') {
              this.queuePermission(permission, message.message.id);
            }
          }
          return;
        }
        this.applySnapshot(message.message);
        if (!message.message.isStreaming && !turn.done) {
          this.finalizeTurn(turn, {
            stopReason: message.message.stopReason,
            error: message.message.error,
          });
        }
        return;
      }
      case 'acp_trace': {
        if (message.conversationId !== this.conversationId) return;
        this.renderer.onTrace(message.entry);
        return;
      }
      case 'forwards_updated':
      case 'artifact_updated':
        return;
      default:
        return;
    }
  }

  private applySnapshot(message: ChatMessage): void {
    const turn = this.activeTurn;
    if (!turn || turn.done) return;
    if (!turn.messageId) turn.messageId = message.id;
    if (message.modelDisplayName) this.renderer.setModelName(message.modelDisplayName);
    this.renderer.onAssistantStart(message);

    const nextThought = message.thought ?? '';
    if (nextThought !== turn.thought) {
      if (nextThought.startsWith(turn.thought)) {
        this.renderer.onDelta('thought', nextThought.slice(turn.thought.length));
      } else {
        this.renderer.onResync('thought', nextThought);
      }
      turn.thought = nextThought;
    }

    const nextContent = message.content ?? '';
    if (nextContent !== turn.content) {
      if (nextContent.startsWith(turn.content)) {
        this.renderer.onDelta('text', nextContent.slice(turn.content.length));
      } else {
        this.renderer.onResync('text', nextContent);
      }
      turn.content = nextContent;
    }

    if (message.toolCalls) {
      for (const toolCall of message.toolCalls) {
        const existing = turn.toolCalls.get(toolCall.toolCallId);
        if (!existing || existing.status !== toolCall.status || JSON.stringify(existing) !== JSON.stringify(toolCall)) {
          turn.toolCalls.set(toolCall.toolCallId, toolCall);
          this.renderer.onToolCall(toolCall);
        }
      }
    }
    if (message.plan) {
      turn.plan = message.plan;
      this.renderer.onPlan(message.plan);
    }
    if (message.permissions) {
      for (const permission of message.permissions) {
        this.upsertPermission(turn, permission);
        if (permission.status === 'pending') {
          this.queuePermission(permission, message.id);
        }
      }
    }
  }

  private upsertPermission(turn: ActiveTurn, permission: PermissionRequestItem): void {
    const idx = turn.permissions.findIndex((p) => p.requestId === permission.requestId);
    if (idx >= 0) turn.permissions[idx] = permission;
    else turn.permissions.push(permission);
  }

  private queuePermission(permission: PermissionRequestItem, messageId: string): void {
    if (permission.status !== 'pending') return;
    const conversationId = this.conversationId;
    if (!conversationId) return;
    const handledKey = `${conversationId}:${permission.requestId}`;
    if (this.handledPermissionIds.has(handledKey)) return;
    this.handledPermissionIds.add(handledKey);

    const run = async () => {
      if (this.disposed || this.conversationId !== conversationId) return;
      let decision: PermissionDecision;
      try {
        decision = await this.permissionHandler(permission, { conversationId, messageId });
      } catch (err) {
        this.renderer.onError(
          `Permission prompt failed: ${err instanceof Error ? err.message : String(err)}`
        );
        decision = { cancelled: true };
      }
      if (this.disposed) return;
      try {
        await this.ws.ensureOpen(15_000);
      } catch (err) {
        this.renderer.onError(
          `Could not reconnect to answer permission request: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return;
      }
      if (decision.cancelled || !decision.optionId) {
        this.ws.send({
          type: 'resolve_permission',
          conversationId,
          requestId: permission.requestId,
          cancelled: true,
        });
      } else {
        this.ws.send({
          type: 'resolve_permission',
          conversationId,
          requestId: permission.requestId,
          optionId: decision.optionId,
        });
      }
    };

    const turn = this.activeTurn;
    if (turn) {
      turn.permissionQueue = turn.permissionQueue.then(run).catch(() => {});
    } else {
      void run();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTurnTimers();
    this.ws.off('open', this.onWsOpen);
    this.ws.off('message', this.onWsMessage);
    this.ws.off('reconnecting', this.onWsReconnecting);
    this.ws.off('fatal', this.onWsFatal);
    if (this.activeTurn && !this.activeTurn.done) {
      this.failActiveTurn(new ConnectionError('Session closed.'));
    }
  }
}
