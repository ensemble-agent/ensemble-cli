import type { PermissionDecision } from './chat.js';
import type { PermissionOptionItem, PermissionRequestItem } from './types.js';
import type { Theme } from './format.js';
import { truncateText } from './format.js';

export type PermissionMode = 'prompt' | 'allow' | 'deny';

export interface HandlePermissionOptions {
  permission: PermissionRequestItem;
  theme: Theme;
  write: (text: string) => void;
  askLine: (prompt: string) => Promise<string | null>;
  mode: PermissionMode;
}

function describeInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return '';
  if (typeof rawInput === 'string') return truncateText(rawInput.replace(/\s+/g, ' '), 140);
  try {
    return truncateText(JSON.stringify(rawInput), 140);
  } catch {
    return '[unserializable input]';
  }
}

function findOption(options: PermissionOptionItem[], kind: PermissionOptionItem['kind']): PermissionOptionItem | undefined {
  return options.find((o) => o.kind === kind);
}

function findAllow(options: PermissionOptionItem[]): PermissionOptionItem | undefined {
  return (
    findOption(options, 'allow_once') ??
    findOption(options, 'allow_always') ??
    options.find((o) => o.kind.startsWith('allow'))
  );
}

function findReject(options: PermissionOptionItem[]): PermissionOptionItem | undefined {
  return (
    findOption(options, 'reject_once') ??
    findOption(options, 'reject_always') ??
    options.find((o) => o.kind.startsWith('reject'))
  );
}

function chooseAuto(
  permission: PermissionRequestItem,
  mode: 'allow' | 'deny'
): { decision: PermissionDecision; label?: string } {
  const options = permission.options ?? [];
  const option = mode === 'allow' ? findAllow(options) : findReject(options);
  if (option) return { decision: { optionId: option.optionId }, label: option.name };
  return { decision: { cancelled: true } };
}

function formatOptionLine(index: number, option: PermissionOptionItem, theme: Theme): string {
  const isAllow = option.kind.startsWith('allow');
  const label = isAllow ? theme.success(option.name) : theme.warning(option.name);
  return `  ${theme.muted(`${index + 1})`)} ${label} ${theme.muted(`(${option.kind})`)}`;
}

export async function handlePermissionRequest(
  options: HandlePermissionOptions
): Promise<PermissionDecision> {
  const { permission, theme, write, askLine, mode } = options;
  const toolCall = permission.toolCall;
  const title = toolCall.title || toolCall.name || 'Tool call';
  const metaParts: string[] = [];
  if (toolCall.name && toolCall.name !== title) metaParts.push(toolCall.name);
  if (toolCall.kind) metaParts.push(toolCall.kind);
  if (toolCall.toolCallId) metaParts.push(toolCall.toolCallId);

  if (mode === 'allow' || mode === 'deny') {
    const auto = chooseAuto(permission, mode);
    const verb = mode === 'allow' ? 'auto-approved' : 'auto-declined';
    const detail = auto.label ? ` (${auto.label})` : ' (cancelled: no matching option)';
    write(
      `  ${theme.muted('◆')} ${theme.muted(`Permission ${verb}:`)} ${title}${theme.muted(detail)}\n`
    );
    return auto.decision;
  }

  write(`${theme.bold('Permission required')}: ${title}\n`);
  const meta = metaParts.join(' · ');
  if (meta) write(`  ${theme.muted(meta)}\n`);
  const input = describeInput(toolCall.rawInput);
  if (input) write(`  ${theme.muted('Input:')} ${theme.code(input)}\n`);
  const list = permission.options ?? [];
  if (list.length === 0) {
    write(`  ${theme.warning('No permission options were provided; cancelling request.')}\n`);
    return { cancelled: true };
  }
  for (let i = 0; i < list.length; i += 1) {
    write(`${formatOptionLine(i, list[i], theme)}\n`);
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const prompt = theme.muted(
      `Choose 1-${list.length} (y=allow once, a=allow always, n=decline, default n): `
    );
    const raw = await askLine(prompt);
    if (raw === null) return { cancelled: true };
    const answer = raw.trim().toLowerCase();
    let selected: PermissionOptionItem | undefined;
    if (!answer || answer === 'n' || answer === 'no' || answer === 'decline' || answer === 'reject') {
      selected = findReject(list);
      if (!selected) return { cancelled: true };
    } else if (answer === 'y' || answer === 'yes' || answer === 'allow') {
      selected = findAllow(list);
      if (!selected) return { cancelled: true };
    } else if (answer === 'a' || answer === 'always' || answer === 'session') {
      selected = findOption(list, 'allow_always') ?? findAllow(list);
      if (!selected) return { cancelled: true };
    } else if (/^\d+$/.test(answer)) {
      const idx = Number.parseInt(answer, 10) - 1;
      if (idx >= 0 && idx < list.length) selected = list[idx];
    } else {
      selected =
        list.find((o) => o.optionId.toLowerCase() === answer) ??
        list.find((o) => o.kind.toLowerCase() === answer);
    }

    if (!selected) {
      write(theme.warning(`Please choose a number from 1 to ${list.length}, or y / a / n.`) + '\n');
      continue;
    }
    write(`  ${theme.muted('Selected:')} ${selected.name} ${theme.muted(`(${selected.optionId})`)}\n`);
    return { optionId: selected.optionId };
  }
  write(theme.warning('Too many invalid choices; cancelling permission request.') + '\n');
  return { cancelled: true };
}
