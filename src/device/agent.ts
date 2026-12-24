import { randomUUID } from 'node:crypto';
import type {
  DeviceClientMessage,
  DevicePlatform,
  DeviceRegisterRejectReason,
  DeviceServerMessage,
  DeviceSummary,
  DeviceToolCallMessage,
  DeviceToolResult,
  DeviceToolRisk,
} from './protocol.js';
import { DEVICE_PROTOCOL_VERSION } from './protocol.js';
import {
  detectPlatformToolSupport,
  executeDeviceTool,
  getEffectiveCapabilities,
  getSupportedTools,
  platformFromNode,
  previewToolResult,
  summarizeToolArgs,
  type DeviceToolContext,
  type PlatformToolSupport,
  type ScreenCaptureState,
} from './tools.js';
import {
  evaluateApproval,
  type ApprovalEvaluation,
} from './policy.js';
import {
  loadDeviceActivity,
  loadDeviceSettings,
  saveDeviceActivity,
  saveDeviceSettings,
  type DeviceActivityEntry,
  type DeviceSettings,
} from './settings.js';

export type DeviceApprovalChoice = 'allow_once' | 'allow_chat' | 'deny';

export interface DeviceApprovalRequest {
  requestId: string;
  conversationId: string;
  tool: string;
  risk: DeviceToolRisk;
  summary: string;
  details: string;
  reason: string;
  grantKey: string;
  expiresAt: number;
  signal: AbortSignal;
}

export interface LocalDeviceAgentOptions {
  serverUrl: string;
  getCookieHeader: () => string | null;
  send: (message: DeviceClientMessage) => boolean;
  requestApproval: (request: DeviceApprovalRequest) => Promise<DeviceApprovalChoice>;
  onSettingsChanged?: (settings: DeviceSettings) => void;
  onActivityChanged?: (entries: DeviceActivityEntry[]) => void;
  onRegistrationChanged?: (registered: boolean, reason?: DeviceRegisterRejectReason | string) => void;
  onAttachmentsChanged?: (attachedConversationIds: string[]) => void;
  platform?: DevicePlatform;
  support?: PlatformToolSupport;
  settingsLoader?: () => DeviceSettings;
  settingsSaver?: (settings: DeviceSettings) => DeviceSettings;
  activityLoader?: () => DeviceActivityEntry[];
  activitySaver?: (entries: DeviceActivityEntry[]) => void;
}

interface ActiveDeviceCall {
  message: DeviceToolCallMessage;
  controller: AbortController;
  cancelReason: 'timeout' | 'cancelled' | null;
  timeoutTimer: NodeJS.Timeout | null;
  activityId: string;
  startedAt: number;
  approvalResolve?: (choice: DeviceApprovalChoice) => void;
}

export class LocalDeviceAgent {
  private readonly options: LocalDeviceAgentOptions;
  private readonly platform: DevicePlatform;
  private readonly support: PlatformToolSupport;
  private readonly saveSettingsFn: (settings: DeviceSettings) => DeviceSettings;
  private readonly loadActivityFn: () => DeviceActivityEntry[];
  private readonly saveActivityFn: (entries: DeviceActivityEntry[]) => void;

  private settings: DeviceSettings;
  private activity: DeviceActivityEntry[];
  private readonly attached = new Set<string>();
  private readonly chatGrants = new Set<string>();
  private readonly activeCalls = new Map<string, ActiveDeviceCall>();
  private registered = false;
  private lastRejectReason: string | null = null;
  private lastCapture: ScreenCaptureState | null = null;
  private disposed = false;
  private closed = false;

  constructor(options: LocalDeviceAgentOptions) {
    this.options = options;
    this.platform = options.platform ?? platformFromNode();
    this.support = options.support ?? detectPlatformToolSupport(this.platform);
    this.saveSettingsFn = options.settingsSaver ?? saveDeviceSettings;
    this.loadActivityFn = options.activityLoader ?? loadDeviceActivity;
    this.saveActivityFn = options.activitySaver ?? saveDeviceActivity;
    this.settings = options.settingsLoader ? options.settingsLoader() : loadDeviceSettings();
    this.activity = this.loadActivityFn().slice(0, 500);
  }

  getSettings(): DeviceSettings {
    return this.settings;
  }

  getActivity(): DeviceActivityEntry[] {
    return this.activity;
  }

  getAttachedConversationIds(): string[] {
    return Array.from(this.attached);
  }

  isAttached(conversationId: string): boolean {
    return this.attached.has(conversationId);
  }

  isRegistered(): boolean {
    return this.registered;
  }

  getLastRejectReason(): string | null {
    return this.lastRejectReason;
  }

  getActiveCallCount(): number {
    return this.activeCalls.size;
  }

  getPlatformSupport(): PlatformToolSupport {
    return this.support;
  }

  updateSettings(patch: Partial<DeviceSettings>): DeviceSettings {
    const prev = this.settings;
    const next: DeviceSettings = {
      ...prev,
      ...patch,
      capabilities: {
        ...prev.capabilities,
        ...(patch.capabilities ?? {}),
      },
      name:
        patch.name !== undefined
          ? patch.name.trim().slice(0, 64) || prev.name
          : prev.name,
      workingDir:
        patch.workingDir !== undefined
          ? patch.workingDir.trim() || prev.workingDir
          : prev.workingDir,
      commandAllowlist:
        patch.commandAllowlist !== undefined
          ? patch.commandAllowlist.map((v) => v.trim()).filter(Boolean)
          : prev.commandAllowlist,
      deviceId: prev.deviceId,
    };
    this.settings = this.saveSettingsFn(next);
    this.options.onSettingsChanged?.(this.settings);

    if (!this.settings.enabled && prev.enabled) {
      this.disableDevice();
    } else if (this.settings.enabled && !prev.enabled) {
      if (!this.closed) this.sendRegister();
    } else if (
      this.settings.enabled &&
      (prev.name !== this.settings.name ||
        prev.approvalMode !== this.settings.approvalMode ||
        JSON.stringify(prev.capabilities) !== JSON.stringify(this.settings.capabilities))
    ) {
      if (!this.closed) this.sendRegister();
    }
    return this.settings;
  }

  setEnabled(enabled: boolean): DeviceSettings {
    return this.updateSettings({ enabled });
  }

  private disableDevice(): void {
    this.cancelAllCalls('cancelled');
    if (this.registered || this.settings.enabled === false) {
      this.options.send({
        type: 'device_unregister',
        deviceId: this.settings.deviceId,
      });
    }
    this.registered = false;
    this.attached.clear();
    this.chatGrants.clear();
    this.options.onAttachmentsChanged?.([]);
    this.options.onRegistrationChanged?.(false);
  }

  handleSocketOpen(): void {
    this.closed = false;
    if (!this.settings.enabled) return;
    this.sendRegister();
    for (const conversationId of this.attached) {
      this.options.send({
        type: 'device_attach',
        deviceId: this.settings.deviceId,
        conversationId,
      });
    }
  }

  refreshRegistration(): void {
    if (!this.settings.enabled || this.closed) return;
    this.sendRegister();
    for (const conversationId of this.attached) {
      this.options.send({
        type: 'device_attach',
        deviceId: this.settings.deviceId,
        conversationId,
      });
    }
  }

  handleSocketClose(): void {
    this.closed = true;
    this.registered = false;
    this.cancelAllCalls('cancelled');
    this.options.onRegistrationChanged?.(false, 'socket_closed');
  }

  private sendRegister(): void {
    const tools = getSupportedTools(this.settings, this.platform, this.support);
    const capabilities = getEffectiveCapabilities(this.settings, this.platform, this.support);
    this.registered = false;
    this.lastRejectReason = null;
    this.options.send({
      type: 'device_register',
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      deviceId: this.settings.deviceId,
      name: this.settings.name,
      platform: this.platform,
      capabilities,
      tools,
      approvalMode: this.settings.approvalMode,
    });
  }

  handleServerMessage(message: DeviceServerMessage): boolean {
    switch (message.type) {
      case 'device_registered': {
        if (message.deviceId !== this.settings.deviceId) return true;
        this.registered = true;
        this.lastRejectReason = null;
        const serverAttached = new Set(message.attachedConversationIds ?? []);
        for (const id of serverAttached) this.attached.add(id);
        for (const id of this.attached) {
          if (!serverAttached.has(id)) {
            this.options.send({
              type: 'device_attach',
              deviceId: this.settings.deviceId,
              conversationId: id,
            });
          }
        }
        this.options.onRegistrationChanged?.(true);
        if (serverAttached.size > 0) {
          this.options.onAttachmentsChanged?.(Array.from(this.attached));
        }
        return true;
      }
      case 'device_register_rejected': {
        if (message.deviceId && message.deviceId !== this.settings.deviceId) return true;
        this.registered = false;
        this.lastRejectReason = message.reason;
        this.options.onRegistrationChanged?.(false, message.reason);
        return true;
      }
      case 'device_tool_call': {
        if (message.deviceId !== this.settings.deviceId) return true;
        void this.runCall(message);
        return true;
      }
      case 'device_tool_cancel': {
        this.cancelCall(message.requestId, message.reason === 'timeout' ? 'timeout' : 'cancelled');
        return true;
      }
      case 'device_state':
        return false;
      default:
        return false;
    }
  }

  attach(conversationId: string): boolean {
    if (!this.settings.enabled) return false;
    if (!this.registered) return false;
    if (!conversationId.trim()) return false;
    this.attached.add(conversationId);
    this.options.send({
      type: 'device_attach',
      deviceId: this.settings.deviceId,
      conversationId,
    });
    this.options.onAttachmentsChanged?.(Array.from(this.attached));
    return true;
  }

  detach(conversationId: string): boolean {
    const existed = this.attached.delete(conversationId);
    this.options.send({
      type: 'device_detach',
      deviceId: this.settings.deviceId,
      conversationId,
    });
    this.cancelCallsFor((call) => call.message.conversationId === conversationId, 'cancelled');
    const prefix = `${conversationId}:`;
    for (const key of Array.from(this.chatGrants)) {
      if (key.startsWith(prefix)) this.chatGrants.delete(key);
    }
    if (existed) this.options.onAttachmentsChanged?.(Array.from(this.attached));
    return existed;
  }

  toggleAttach(conversationId: string): boolean {
    if (this.attached.has(conversationId)) {
      this.detach(conversationId);
      return false;
    }
    return this.attach(conversationId);
  }

  /**
   * Reconciles local attachment state with the server's device_state broadcast so the
   * TUI never claims a chat is shared when the server did not accept the attach.
   */
  syncFromDeviceState(devices: DeviceSummary[]): void {
    const self = devices.find((d) => d.deviceId === this.settings.deviceId);
    if (!self) return;
    this.registered = self.online;
    const serverSet = new Set(self.attachedConversationIds ?? []);
    let changed = serverSet.size !== this.attached.size;
    for (const id of serverSet) {
      if (!this.attached.has(id)) {
        this.attached.add(id);
        changed = true;
      }
    }
    for (const id of Array.from(this.attached)) {
      if (!serverSet.has(id)) {
        this.attached.delete(id);
        changed = true;
      }
    }
    if (changed) this.options.onAttachmentsChanged?.(Array.from(this.attached));
  }

  stopAll(): void {
    this.cancelAllCalls('cancelled');
    for (const id of Array.from(this.attached)) {
      this.options.send({
        type: 'device_detach',
        deviceId: this.settings.deviceId,
        conversationId: id,
      });
    }
    this.attached.clear();
    this.chatGrants.clear();
    this.options.onAttachmentsChanged?.([]);
  }

  clearActivity(): void {
    this.activity = [];
    this.saveActivityFn(this.activity);
    this.options.onActivityChanged?.([]);
  }

  shutdown(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAllCalls('cancelled');
    if (this.settings.enabled) {
      this.options.send({ type: 'device_unregister', deviceId: this.settings.deviceId });
    }
    this.attached.clear();
    this.chatGrants.clear();
    this.registered = false;
  }

  private cancelCall(requestId: string, reason: 'timeout' | 'cancelled'): void {
    const call = this.activeCalls.get(requestId);
    if (!call) return;
    call.cancelReason = reason;
    if (call.timeoutTimer) {
      clearTimeout(call.timeoutTimer);
      call.timeoutTimer = null;
    }
    call.approvalResolve?.('deny');
    call.approvalResolve = undefined;
    if (!call.controller.signal.aborted) {
      call.controller.abort(reason);
    }
  }

  private cancelCallsFor(
    predicate: (call: ActiveDeviceCall) => boolean,
    reason: 'timeout' | 'cancelled'
  ): void {
    for (const call of this.activeCalls.values()) {
      if (predicate(call)) this.cancelCall(call.message.requestId, reason);
    }
  }

  private cancelAllCalls(reason: 'timeout' | 'cancelled'): void {
    for (const call of Array.from(this.activeCalls.values())) {
      this.cancelCall(call.message.requestId, reason);
    }
  }

  private recordActivity(entry: DeviceActivityEntry): void {
    this.activity = [entry, ...this.activity].slice(0, 500);
    this.saveActivityFn(this.activity);
    this.options.onActivityChanged?.(this.activity);
  }

  private updateActivity(id: string, patch: Partial<DeviceActivityEntry>): void {
    const idx = this.activity.findIndex((entry) => entry.id === id);
    if (idx < 0) return;
    this.activity = this.activity.map((entry, i) => (i === idx ? { ...entry, ...patch } : entry));
    this.saveActivityFn(this.activity);
    this.options.onActivityChanged?.(this.activity);
  }

  private finishActivity(
    call: ActiveDeviceCall,
    patch: { decision?: DeviceActivityEntry['decision']; status: DeviceActivityEntry['status']; error?: string }
  ): void {
    this.updateActivity(call.activityId, {
      ...patch,
      durationMs: Date.now() - call.startedAt,
    });
  }

  private async requestApprovalWithTimeout(
    call: ActiveDeviceCall,
    evalResult: ApprovalEvaluation
  ): Promise<DeviceApprovalChoice> {
    const expiresAt = Date.now() + 120_000;
    const signal = call.controller.signal;
    const request: DeviceApprovalRequest = {
      requestId: call.message.requestId,
      conversationId: call.message.conversationId,
      tool: call.message.tool,
      risk: evalResult.risk,
      summary: evalResult.summary,
      details: evalResult.details,
      reason: evalResult.reason,
      grantKey: evalResult.grantKey,
      expiresAt,
      signal,
    };
    const approvalPromise = this.options.requestApproval(request);
    return await new Promise<DeviceApprovalChoice>((resolvePromise) => {
      let settled = false;
      const done = (choice: DeviceApprovalChoice) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        call.approvalResolve = undefined;
        resolvePromise(choice);
      };
      const timeout = setTimeout(() => done('deny'), 120_000);
      timeout.unref?.();
      const onAbort = () => done('deny');
      signal.addEventListener('abort', onAbort, { once: true });
      call.approvalResolve = done;
      approvalPromise
        .then((choice) => done(choice))
        .catch(() => done('deny'));
    });
  }

  private async runCall(message: DeviceToolCallMessage): Promise<void> {
    if (this.disposed || !this.settings.enabled) {
      this.options.send({
        type: 'device_tool_result',
        requestId: message.requestId,
        ok: false,
        error: { code: 'capability_disabled', message: 'Remote control is disabled on this device.' },
      });
      return;
    }
    if (this.activeCalls.has(message.requestId)) return;
    const controller = new AbortController();
    const activityId = randomUUID();
    const call: ActiveDeviceCall = {
      message,
      controller,
      cancelReason: null,
      timeoutTimer: null,
      activityId,
      startedAt: Date.now(),
    };
    this.activeCalls.set(message.requestId, call);
    this.recordActivity({
      id: activityId,
      timestamp: Date.now(),
      deviceId: this.settings.deviceId,
      conversationId: message.conversationId,
      tool: message.tool,
      argsSummary: summarizeToolArgs(message.args ?? {}),
      decision: 'auto',
      status: 'running',
    });

    const timeoutMs = Math.max(1000, Math.min(900_000, Number(message.timeoutMs) || 120_000));
    call.timeoutTimer = setTimeout(() => {
      if (this.activeCalls.get(message.requestId) !== call) return;
      call.cancelReason = 'timeout';
      call.approvalResolve?.('deny');
      if (!controller.signal.aborted) controller.abort('timeout');
    }, timeoutMs);
    call.timeoutTimer.unref?.();

    const sendResult = (result: DeviceToolResult) => {
      if (!this.activeCalls.has(message.requestId)) return;
      this.activeCalls.delete(message.requestId);
      if (call.timeoutTimer) {
        clearTimeout(call.timeoutTimer);
        call.timeoutTimer = null;
      }
      this.options.send({
        type: 'device_tool_result',
        requestId: message.requestId,
        ...result,
      });
    };

    try {
      const tools = getSupportedTools(this.settings, this.platform, this.support);
      const descriptor = tools.find((tool) => tool.name === message.tool);
      if (!descriptor) {
        const error = {
          code: 'not_supported' as const,
          message: `Tool "${message.tool}" is not enabled or supported on this device.`,
        };
        this.finishActivity(call, { status: 'error', error: error.message });
        sendResult({ ok: false, error });
        return;
      }

      const args = message.args && typeof message.args === 'object' ? message.args : {};
      const workingDir = this.settings.workingDir;
      const evaluation = evaluateApproval({
        settings: this.settings,
        tool: message.tool,
        args,
        workingDir,
      });
      let decision: DeviceActivityEntry['decision'] = 'auto';
      let allowed = true;

      if (evaluation.required) {
        const grantKey = `${message.conversationId}:${evaluation.grantKey}`;
        if (this.chatGrants.has(grantKey)) {
          decision = 'allow_chat';
        } else {
          const choice = await this.requestApprovalWithTimeout(call, evaluation);
          if (call.cancelReason || controller.signal.aborted) {
            decision = 'denied';
            allowed = false;
          } else if (choice === 'deny') {
            decision = 'denied';
            allowed = false;
          } else if (choice === 'allow_chat') {
            decision = 'allow_chat';
            this.chatGrants.add(grantKey);
          } else {
            decision = 'allow_once';
          }
        }
      } else if (this.settings.approvalMode === 'full_trust') {
        decision = 'full_trust';
      }

      if (!allowed) {
        if (call.cancelReason || controller.signal.aborted) {
          const code = call.cancelReason === 'timeout' ? 'timeout' : 'cancelled';
          this.finishActivity(call, { decision, status: 'cancelled', error: code });
          sendResult({ ok: false, error: { code, message: 'Device call cancelled.' } });
          return;
        }
        const error = { code: 'denied_by_user' as const, message: 'The user denied this action.' };
        this.finishActivity(call, { decision, status: 'denied', error: error.message });
        sendResult({ ok: false, error });
        return;
      }

      const ctx: DeviceToolContext = {
        settings: this.settings,
        platform: this.platform,
        serverUrl: this.options.serverUrl,
        cookieHeader: this.options.getCookieHeader(),
        workingDir,
        conversationId: message.conversationId,
        requestId: message.requestId,
        args,
        timeoutMs,
        signal: controller.signal,
        emitOutput: (stream, chunk) => {
          if (!chunk || !this.activeCalls.has(message.requestId)) return;
          this.options.send({
            type: 'device_tool_output',
            requestId: message.requestId,
            stream,
            chunk: chunk.slice(0, 64 * 1024),
          });
        },
        getLastCapture: () => this.lastCapture,
        setLastCapture: (state) => {
          this.lastCapture = state;
        },
      };

      let result = await executeDeviceTool(message.tool, ctx);
      if (call.cancelReason || controller.signal.aborted) {
        const code = call.cancelReason === 'timeout' ? 'timeout' : 'cancelled';
        result = {
          ok: false,
          error: {
            code,
            message: code === 'timeout' ? 'Device tool call timed out.' : 'Device tool call cancelled.',
          },
        };
      }
      const status = result.ok ? 'ok' : result.error?.code === 'denied_by_user' ? 'denied' : result.error?.code === 'cancelled' || result.error?.code === 'timeout' ? 'cancelled' : 'error';
      this.finishActivity(call, {
        decision,
        status,
        error: result.ok ? undefined : `${result.error?.code}: ${result.error?.message ?? 'failed'}`,
      });
      sendResult(result);
    } catch (err) {
      const error = {
        code: 'execution_failed' as const,
        message: err instanceof Error ? err.message : String(err),
      };
      this.finishActivity(call, { status: 'error', error: error.message });
      sendResult({ ok: false, error });
    } finally {
      if (this.activeCalls.get(message.requestId) === call) {
        this.activeCalls.delete(message.requestId);
        if (call.timeoutTimer) {
          clearTimeout(call.timeoutTimer);
          call.timeoutTimer = null;
        }
      }
    }
  }
}

export function summarizeApproval(evaluation: ApprovalEvaluation): string {
  return `${evaluation.summary} (${evaluation.reason})`;
}

export function deviceToolPreview(result: DeviceToolResult): string {
  return previewToolResult(result);
}
