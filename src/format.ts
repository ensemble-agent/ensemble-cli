import type { PermissionPolicy, ThinkingLevel, UserModelOption } from './types.js';
import { PERMISSION_POLICIES } from './types.js';
import { UsageError } from './errors.js';
import type { ColorMode } from './config.js';

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_RE, '');
}

export function visibleLength(input: string): number {
  return stripAnsi(input).length;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  const num = Number.parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbCode(hex: string, background = false): string {
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[${background ? 48 : 38};2;${r};${g};${b}m`;
}

function lerpHex(a: string, b: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const mix = (x: number, y: number) => Math.round(x + (y - x) * t);
  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(mix(r1, r2))}${toHex(mix(g1, g2))}${toHex(mix(b1, b2))}`;
}

export const BRAND = {
  ink: '#090D16',
  night: '#111827',
  slate: '#CBD5E1',
  muted: '#7C8BA1',
  mint: '#10B981',
  cyan: '#06B6D4',
  indigo: '#6366F1',
  success: '#10B981',
  warning: '#F59E0B',
  danger: '#F87171',
} as const;

export class Theme {
  constructor(readonly enabled: boolean) {}

  private wrap(code: string, text: string): string {
    if (!this.enabled) return text;
    return `${code}${text}\x1b[0m`;
  }

  private fg(hex: string, text: string): string {
    if (!this.enabled) return text;
    return `${rgbCode(hex)}${text}\x1b[0m`;
  }

  bold(text: string): string {
    return this.wrap('\x1b[1m', text);
  }

  dim(text: string): string {
    return this.wrap('\x1b[2m', text);
  }

  italic(text: string): string {
    return this.wrap('\x1b[3m', text);
  }

  underline(text: string): string {
    return this.wrap('\x1b[4m', text);
  }

  mint(text: string): string {
    return this.fg(BRAND.mint, text);
  }

  cyan(text: string): string {
    return this.fg(BRAND.cyan, text);
  }

  indigo(text: string): string {
    return this.fg(BRAND.indigo, text);
  }

  slate(text: string): string {
    return this.fg(BRAND.slate, text);
  }

  muted(text: string): string {
    return this.fg(BRAND.muted, text);
  }

  success(text: string): string {
    return this.fg(BRAND.success, text);
  }

  warning(text: string): string {
    return this.fg(BRAND.warning, text);
  }

  danger(text: string): string {
    return this.wrap('\x1b[31m', text);
  }

  gradient(text: string): string {
    if (!this.enabled) return text;
    const chars = [...text];
    if (chars.length === 0) return text;
    let out = '';
    for (let i = 0; i < chars.length; i += 1) {
      const t = chars.length === 1 ? 0 : i / (chars.length - 1);
      const color =
        t <= 0.5
          ? lerpHex(BRAND.mint, BRAND.cyan, t * 2)
          : lerpHex(BRAND.cyan, BRAND.indigo, (t - 0.5) * 2);
      out += `${rgbCode(color)}${chars[i]}`;
    }
    return `${out}\x1b[0m`;
  }

  code(text: string): string {
    return this.enabled ? this.fg(BRAND.slate, text) : `\`${text}\``;
  }
}

export function shouldUseColor(mode: ColorMode, streamIsTTY: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  if (env.TERM === 'dumb') return false;
  return streamIsTTY;
}

export function createTheme(enabled: boolean): Theme {
  return new Theme(enabled);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const mins = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${mins}m ${rest}s`;
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '-';
  const diff = Math.max(0, now - timestamp);
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  const date = new Date(timestamp);
  const y = date.getFullYear();
  const m = `${date.getMonth() + 1}`.padStart(2, '0');
  const d = `${date.getDate()}`.padStart(2, '0');
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return sameYear ? `${m}-${d}` : `${y}-${m}-${d}`;
}

export function formatDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '-';
  const date = new Date(timestamp);
  const y = date.getFullYear();
  const mo = `${date.getMonth() + 1}`.padStart(2, '0');
  const d = `${date.getDate()}`.padStart(2, '0');
  const h = `${date.getHours()}`.padStart(2, '0');
  const mi = `${date.getMinutes()}`.padStart(2, '0');
  return `${y}-${mo}-${d} ${h}:${mi}`;
}

export function truncateText(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  const plain = stripAnsi(text);
  if (plain.length <= maxWidth) return text;
  if (maxWidth <= 1) return '…';
  const cut = plain.slice(0, maxWidth - 1);
  return `${cut}…`;
}

export function wrapText(text: string, width: number): string[] {
  const safeWidth = Math.max(10, width);
  const result: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.length <= safeWidth) {
      result.push(rawLine);
      continue;
    }
    let remaining = rawLine;
    while (remaining.length > safeWidth) {
      let idx = remaining.lastIndexOf(' ', safeWidth);
      if (idx < safeWidth * 0.4) idx = safeWidth;
      result.push(remaining.slice(0, idx));
      remaining = remaining.slice(idx).replace(/^\s+/, '');
    }
    result.push(remaining);
  }
  return result;
}

export interface TableOptions {
  indent?: string;
  compact?: boolean;
}

export function formatTable(
  headers: string[],
  rows: string[][],
  options: TableOptions = {}
): string {
  const indent = options.indent ?? '';
  const allRows = [headers, ...rows];
  const widths = headers.map((_, col) => {
    let width = 0;
    for (const row of allRows) {
      width = Math.max(width, visibleLength(row[col] ?? ''));
    }
    return width;
  });
  const formatRow = (row: string[]): string => {
    const cells = headers.map((_, col) => {
      const cell = row[col] ?? '';
      const pad = ' '.repeat(Math.max(0, widths[col] - visibleLength(cell)));
      return `${cell}${pad}`;
    });
    return `${indent}${cells.join('  ').replace(/\s+$/, '')}`;
  };
  const lines: string[] = [formatRow(headers)];
  if (!options.compact) {
    lines.push(`${indent}${widths.map((w) => '─'.repeat(Math.max(1, w))).join('  ')}`);
  }
  for (const row of rows) lines.push(formatRow(row));
  return lines.join('\n');
}

export function formatKeyValues(
  entries: Array<[string, string]>,
  theme: Theme,
  indent = '  '
): string {
  const width = entries.reduce((max, [key]) => Math.max(max, key.length), 0);
  return entries
    .map(([key, value]) => `${indent}${theme.muted(key.padEnd(width))}  ${value}`)
    .join('\n');
}

export function policyDescription(policy: PermissionPolicy): string {
  switch (policy) {
    case 'ask':
      return 'Ask before running tools';
    case 'auto-read':
      return 'Auto-approve reads, ask for writes/commands';
    case 'auto-all':
      return 'Auto-approve all tool calls';
  }
}

export function formatPolicyList(): string {
  return PERMISSION_POLICIES.join(' | ');
}

export function modelLabel(model: UserModelOption): string {
  return `${model.displayName} (${model.id})`;
}

export function modelKindLabel(model: UserModelOption): string {
  return model.kind === 'agent' ? 'agent' : 'model';
}

const ICON_PROVIDER_LABELS: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'GPT / OpenAI',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  glm: 'GLM',
  codex: 'Codex',
  grok: 'Grok',
  kimi: 'Kimi',
  llama: 'Llama',
  mistral: 'Mistral',
  opencode: 'OpenCode',
  minimax: 'MiniMax',
  nvidia: 'NVIDIA',
  phi: 'Phi',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
  nova: 'Nova',
  agent: 'Agents',
  ensemble: 'Ensemble',
  sandbox: 'Ensemble',
  spark: 'Other',
};

export function modelProviderLabel(model: {
  providerGroup?: string | null;
  iconKey?: string;
  kind?: 'model' | 'agent';
}): string {
  const custom = model.providerGroup?.trim();
  if (custom) return custom;
  if (model.kind === 'agent') return 'Agents';
  if (model.iconKey && ICON_PROVIDER_LABELS[model.iconKey]) {
    return ICON_PROVIDER_LABELS[model.iconKey];
  }
  return 'Other';
}

export interface ModelRefOptions {
  agentOnly?: boolean;
  provider?: string;
}

export function filterModels(
  models: UserModelOption[],
  options: { agentsOnly?: boolean; modelsOnly?: boolean; provider?: string } = {}
): UserModelOption[] {
  let result = models;
  if (options.agentsOnly) result = result.filter((m) => m.kind === 'agent');
  if (options.modelsOnly) result = result.filter((m) => m.kind !== 'agent');
  if (options.provider?.trim()) {
    const needle = options.provider.trim().toLowerCase();
    result = result.filter((m) =>
      modelProviderLabel(m).toLowerCase().includes(needle)
    );
  }
  return result;
}

export function resolveModelRef(
  models: UserModelOption[],
  query: string,
  options: ModelRefOptions = {}
): UserModelOption {
  const trimmed = query.trim();
  if (!trimmed) throw new UsageError('Model name or id is required.');
  const pool = filterModels(models, { agentsOnly: options.agentOnly, provider: options.provider });
  if (options.agentOnly && pool.length === 0) {
    throw new UsageError('No agents are available for this account.');
  }
  const q = trimmed.toLowerCase();

  const exactId = pool.find(
    (m) => m.id.toLowerCase() === q || (m.agentId && m.agentId.toLowerCase() === q)
  );
  if (exactId) return exactId;

  const exactName = pool.filter((m) => m.displayName.toLowerCase() === q);
  if (exactName.length === 1) return exactName[0];
  if (exactName.length > 1) {
    throw ambiguousModelError(trimmed, exactName);
  }

  const matches = pool.filter((m) => {
    const id = m.id.toLowerCase();
    const name = m.displayName.toLowerCase();
    const agentId = m.agentId?.toLowerCase() ?? '';
    return id.includes(q) || name.includes(q) || (agentId && agentId.includes(q));
  });
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    const hint = options.agentOnly ? 'ensemble models --agents' : 'ensemble models';
    throw new UsageError(
      `No matching ${options.agentOnly ? 'agent' : 'model'} "${trimmed}". Run "${hint}" to list available entries.`
    );
  }
  throw ambiguousModelError(trimmed, matches);
}

function ambiguousModelError(query: string, matches: UserModelOption[]): UsageError {
  const lines = matches.slice(0, 8).map((m) => `  ${m.id} — ${m.displayName}`);
  const more = matches.length > 8 ? `\n  …and ${matches.length - 8} more` : '';
  return new UsageError(
    `Ambiguous model "${query}". Matches:\n${lines.join('\n')}${more}\nUse a model id or a more specific name.`
  );
}

export function defaultModelSelection(models: UserModelOption[]): UserModelOption {
  if (models.length === 0) {
    throw new UsageError(
      'No models are available for your account. Ask an administrator to enable a model or agent.'
    );
  }
  return models[0];
}

export function formatThinkingLevels(levels?: ThinkingLevel[] | null): string {
  if (!levels || levels.length === 0) return '-';
  return levels.join(',');
}

export function renderWordmark(theme: Theme): string {
  return theme.gradient('Ensemble');
}

export function renderMiniMark(theme: Theme): string {
  // Compact stacked-chevron mark echoing the Ensemble icon.
  const lines = ['  ╱╲  ', ' ╱╲╱╲ ', '╱╲╱╲╱╲'];
  if (!theme.enabled) {
    return lines.map((l) => l.trimEnd()).join('\n');
  }
  return [
    theme.mint(lines[0]),
    theme.cyan(lines[1]),
    theme.indigo(lines[2]),
  ].join('\n');
}

export function statusGlyph(status: string, theme: Theme): string {
  switch (status) {
    case 'completed':
    case 'ready':
      return theme.success('✓');
    case 'failed':
    case 'error':
      return theme.danger('✗');
    case 'in_progress':
    case 'streaming':
    case 'connecting':
      return theme.cyan('◐');
    case 'cancelled':
      return theme.muted('⊘');
    case 'pending':
      return theme.muted('○');
    default:
      return theme.muted('•');
  }
}

export function renderError(theme: Theme, message: string): string {
  return `${theme.danger('Error:')} ${message}`;
}
