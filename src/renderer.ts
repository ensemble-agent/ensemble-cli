import type {
  AcpTraceEntry,
  ContainerProgress,
  PlanEntryItem,
  SessionRuntimeState,
  ToolCallItem,
} from './types.js';
import type { Theme } from './format.js';
import { formatDuration, statusGlyph, truncateText } from './format.js';

export interface WritableLike {
  write(chunk: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

export interface StreamRendererOptions {
  bodyStream: WritableLike;
  metaStream: WritableLike;
  theme: Theme;
  /** True for the REPL: renders a role header and status footer. */
  interactive?: boolean;
  quiet?: boolean;
  silent?: boolean;
  showThoughts?: boolean;
  showToolCalls?: boolean;
  showPlan?: boolean;
  showStatus?: boolean;
  showRoleHeader?: boolean;
  verbose?: boolean;
}

export interface TurnSummary {
  error?: string | null;
  stopReason?: string | null;
  modelName?: string | null;
}

export class StreamRenderer {
  private readonly body: WritableLike;
  private readonly meta: WritableLike;
  private readonly theme: Theme;
  private readonly interactive: boolean;
  private readonly quiet: boolean;
  private readonly silent: boolean;
  private readonly showThoughts: boolean;
  private readonly showToolCalls: boolean;
  private readonly showPlan: boolean;
  private readonly showStatus: boolean;
  private readonly showRoleHeader: boolean;
  private readonly verbose: boolean;
  private readonly sameDisplay: boolean;

  private currentBlock: 'thought' | 'text' | null = null;
  private metaLineOpen = false;
  private bodyLineOpen = false;
  private assistantHeaderShown = false;
  private turnStart = Date.now();
  private modelName: string | null = null;
  private readonly toolStatuses = new Map<string, string>();
  private lastPlanKey = '';
  private lastProgressKey = '';
  private lastSessionNotice = '';

  constructor(options: StreamRendererOptions) {
    this.body = options.bodyStream;
    this.meta = options.metaStream;
    this.theme = options.theme;
    this.interactive = options.interactive ?? false;
    this.quiet = options.quiet ?? false;
    this.silent = options.silent ?? false;
    this.showThoughts = options.showThoughts ?? true;
    this.showToolCalls = options.showToolCalls ?? true;
    this.showPlan = options.showPlan ?? true;
    this.showStatus = options.showStatus ?? true;
    this.showRoleHeader = options.showRoleHeader ?? this.interactive;
    this.verbose = options.verbose ?? false;
    this.sameDisplay =
      options.bodyStream === options.metaStream ||
      Boolean(options.bodyStream.isTTY && options.metaStream.isTTY);
  }

  get isSilent(): boolean {
    return this.silent;
  }

  resetTurn(modelName?: string | null): void {
    this.currentBlock = null;
    this.metaLineOpen = false;
    this.bodyLineOpen = false;
    this.assistantHeaderShown = false;
    this.turnStart = Date.now();
    this.modelName = modelName ?? null;
    this.toolStatuses.clear();
    this.lastPlanKey = '';
    this.lastProgressKey = '';
    this.lastSessionNotice = '';
  }

  setModelName(name: string | null | undefined): void {
    if (name) this.modelName = name;
  }

  private writeMetaText(text: string): void {
    if (this.silent || !text) return;
    this.meta.write(text);
    const last = text[text.length - 1];
    this.metaLineOpen = last !== '\n';
  }

  private writeBodyText(text: string): void {
    if (this.silent || !text) return;
    this.body.write(text);
    const last = text[text.length - 1];
    this.bodyLineOpen = last !== '\n';
  }

  private ensureMetaNewline(): void {
    if (this.metaLineOpen) {
      this.meta.write?.('\n');
      this.metaLineOpen = false;
    }
  }

  private ensureBodyNewline(): void {
    if (this.bodyLineOpen) {
      this.body.write?.('\n');
      this.bodyLineOpen = false;
    }
  }

  /**
   * Ends the current streamed block before a meta line. When body and meta share a
   * terminal (or the same stream), the body line is closed too so output never mixes;
   * when stdout and stderr are separate (scripting), answer text stays continuous.
   */
  endBlocks(): void {
    this.ensureMetaNewline();
    if (this.sameDisplay) this.ensureBodyNewline();
    this.currentBlock = null;
  }

  prepareForInput(): void {
    this.endBlocks();
  }

  private ensureAssistantHeader(): void {
    if (this.assistantHeaderShown || !this.showRoleHeader) return;
    this.endBlocks();
    const label = this.theme.mint(this.theme.bold('Ensemble'));
    const model = this.modelName ? ` ${this.theme.muted(`· ${this.modelName}`)}` : '';
    this.writeBodyText(`${label}${model}\n`);
    this.assistantHeaderShown = true;
  }

  onAssistantStart(message: { modelDisplayName?: string }): void {
    if (message.modelDisplayName) this.modelName = message.modelDisplayName;
    this.ensureAssistantHeader();
  }

  onDelta(deltaType: 'text' | 'thought', delta: string): void {
    if (this.silent || !delta) return;
    if (deltaType === 'thought') {
      if (!this.showThoughts) return;
      if (this.currentBlock !== 'thought') {
        if (this.currentBlock === 'text' && this.sameDisplay) this.ensureBodyNewline();
        this.ensureMetaNewline();
        const header = this.theme.enabled ? this.theme.muted('◆ thinking') : '[thinking]';
        this.writeMetaText(`${header}\n`);
        this.currentBlock = 'thought';
      }
      this.writeMetaText(this.theme.dim(delta));
      return;
    }

    this.ensureAssistantHeader();
    if (this.currentBlock === 'thought') this.ensureMetaNewline();
    if (this.currentBlock !== 'text') this.currentBlock = 'text';
    this.writeBodyText(delta);
  }

  private formatToolDetail(toolCall: ToolCallItem): string {
    const location = toolCall.locations?.[0]?.path;
    if (location) return location;
    if (toolCall.rawInput && typeof toolCall.rawInput === 'object') {
      const input = toolCall.rawInput as Record<string, unknown>;
      for (const key of ['path', 'command', 'url', 'query', 'pattern']) {
        if (typeof input[key] === 'string' && input[key]) return input[key] as string;
      }
    }
    return '';
  }

  onToolCall(toolCall: ToolCallItem): void {
    if (this.silent || this.quiet || !this.showToolCalls) return;
    const previous = this.toolStatuses.get(toolCall.toolCallId);
    if (previous === toolCall.status) return;
    this.toolStatuses.set(toolCall.toolCallId, toolCall.status);
    this.endBlocks();
    const title = toolCall.title || toolCall.name || toolCall.toolCallId;
    const namePart =
      toolCall.name && toolCall.name !== title ? ` ${this.theme.muted(`(${toolCall.name})`)}` : '';
    const detail = this.formatToolDetail(toolCall);
    const detailPart = detail ? ` ${this.theme.muted(`· ${truncateText(detail, 64)}`)}` : '';
    const statusColor =
      toolCall.status === 'completed'
        ? (text: string) => this.theme.success(text)
        : toolCall.status === 'failed'
          ? (text: string) => this.theme.danger(text)
          : toolCall.status === 'in_progress'
            ? (text: string) => this.theme.cyan(text)
            : (text: string) => this.theme.muted(text);
    const statusLabel = toolCall.status.replace(/_/g, ' ');
    const glyph = statusGlyph(toolCall.status, this.theme);
    this.writeMetaText(
      `  ${glyph} ${title}${namePart}${detailPart} ${this.theme.muted('—')} ${statusColor(statusLabel)}\n`
    );
  }

  onPlan(plan: PlanEntryItem[]): void {
    if (this.silent || this.quiet || !this.showPlan) return;
    if (!plan || plan.length === 0) return;
    const key = JSON.stringify(plan);
    if (key === this.lastPlanKey) return;
    this.lastPlanKey = key;
    this.endBlocks();
    this.writeMetaText(`${this.theme.indigo(this.theme.bold('  Plan'))}\n`);
    for (const entry of plan) {
      const status = entry.status;
      const glyph = statusGlyph(status, this.theme);
      const color =
        status === 'completed'
          ? (text: string) => this.theme.success(text)
          : status === 'failed'
            ? (text: string) => this.theme.danger(text)
            : status === 'in_progress'
              ? (text: string) => this.theme.cyan(text)
              : (text: string) => this.theme.muted(text);
      const extra = entry.status === 'in_progress' && entry.activeForm ? ` ${this.theme.muted(`(${entry.activeForm})`)}` : '';
      this.writeMetaText(`  ${glyph} ${color(entry.content)}${extra}\n`);
    }
  }

  onPermissionResolved(status: 'resolved' | 'cancelled', optionId?: string): void {
    if (this.silent || this.quiet || !this.showStatus) return;
    this.endBlocks();
    const text =
      status === 'resolved'
        ? `permission resolved${optionId ? ` (${optionId})` : ''}`
        : 'permission cancelled';
    const styled = status === 'resolved' ? this.theme.success(text) : this.theme.warning(text);
    this.writeMetaText(`  ${this.theme.muted('◆')} ${styled}\n`);
  }

  onProgress(progress: ContainerProgress): void {
    if (this.silent || this.quiet || !this.showStatus) return;
    const key = `${progress.step}:${progress.label}`;
    if (key === this.lastProgressKey) return;
    this.lastProgressKey = key;
    this.endBlocks();
    const percent = Number.isFinite(progress.progress) ? ` ${progress.progress}%` : '';
    const glyph = progress.step === 'error' ? this.theme.danger('✗') : progress.step === 'ready' ? this.theme.success('✓') : this.theme.cyan('→');
    const label =
      progress.step === 'ready'
        ? this.theme.success(progress.label)
        : progress.step === 'error'
          ? this.theme.danger(progress.label)
          : this.theme.muted(progress.label);
    this.writeMetaText(`  ${glyph} ${label}${this.theme.muted(percent)}\n`);
  }

  onSessionState(state: SessionRuntimeState): void {
    if (this.silent) return;
    if (state.error) {
      const notice = `error:${state.error}`;
      if (notice !== this.lastSessionNotice) {
        this.lastSessionNotice = notice;
        this.endBlocks();
        this.writeMetaText(`  ${this.theme.danger('Session error:')} ${state.error}\n`);
      }
      return;
    }
    if (state.notice) {
      const notice = `notice:${state.notice}`;
      if (notice !== this.lastSessionNotice) {
        this.lastSessionNotice = notice;
        this.endBlocks();
        this.writeMetaText(`  ${this.theme.muted(state.notice)}\n`);
      }
    }
  }

  onReconnectScheduled(attempt: number, delayMs: number): void {
    if (this.silent) return;
    this.endBlocks();
    const wait = delayMs >= 1000 ? `${(delayMs / 1000).toFixed(1)}s` : `${delayMs}ms`;
    this.writeMetaText(
      `  ${this.theme.warning(`Connection lost — reconnecting (attempt ${attempt} in ${wait})…`)}\n`
    );
  }

  onReconnected(): void {
    if (this.silent) return;
    this.endBlocks();
    this.writeMetaText(`  ${this.theme.success('Reconnected.')}\n`);
  }

  onResync(kind: 'text' | 'thought', fullText: string): void {
    if (this.silent) return;
    this.endBlocks();
    this.ensureBodyNewline();
    this.writeMetaText(
      `  ${this.theme.muted(`Response resynchronized (${kind}).`)}\n`
    );
    if (kind === 'thought') {
      if (this.showThoughts && fullText) {
        this.writeMetaText(`${this.theme.dim(fullText)}\n`);
      }
    } else if (fullText) {
      this.ensureAssistantHeader();
      this.writeBodyText(fullText.endsWith('\n') ? fullText : `${fullText}\n`);
    }
  }

  onTrace(entry: AcpTraceEntry): void {
    if (!this.verbose || this.silent || this.quiet) return;
    this.endBlocks();
    const summary = truncateText((entry.summary ?? '').replace(/\s+/g, ' ').trim(), 120);
    this.writeMetaText(
      `  ${this.theme.muted('·')} ${this.theme.muted(entry.direction)} ${this.theme.cyan(entry.method)}${
        summary ? ` ${this.theme.muted('—')} ${summary}` : ''
      }\n`
    );
  }

  onNotice(text: string): void {
    if (this.silent) return;
    this.endBlocks();
    this.writeMetaText(`  ${this.theme.muted(text)}\n`);
  }

  onError(error: string): void {
    if (this.silent) return;
    this.endBlocks();
    this.writeMetaText(`  ${this.theme.danger('Error:')} ${error}\n`);
  }

  onTurnComplete(summary: TurnSummary): void {
    if (this.silent) return;
    this.endBlocks();
    this.ensureBodyNewline();
    if (summary.modelName) this.modelName = summary.modelName;
    if (summary.error) {
      const text = `  ${this.theme.danger('Error:')} ${summary.error}\n`;
      this.writeMetaText(text);
      return;
    }
    if (summary.stopReason === 'cancelled') {
      this.writeMetaText(`  ${this.theme.warning('Turn cancelled.')}\n`);
    } else if (
      summary.stopReason &&
      summary.stopReason !== 'end_turn' &&
      summary.stopReason !== 'completed'
    ) {
      this.writeMetaText(`  ${this.theme.muted(`Stopped: ${summary.stopReason}`)}\n`);
    }
    if (
      this.showStatus &&
      !this.quiet &&
      this.meta.isTTY &&
      summary.stopReason !== 'cancelled'
    ) {
      const duration = formatDuration(Date.now() - this.turnStart);
      const modelPart = this.modelName ? `${this.modelName} · ` : '';
      this.writeMetaText(
        `  ${this.theme.muted(`✓ ${modelPart}${duration}`)}\n`
      );
    }
  }

  onCancelling(): void {
    if (this.silent) return;
    this.endBlocks();
    this.writeMetaText(`  ${this.theme.muted('Cancelling…')}\n`);
  }
}
