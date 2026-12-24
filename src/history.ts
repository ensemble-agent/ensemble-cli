import type { ChatMessage, PermissionRequestItem, PlanEntryItem, ToolCallItem } from './types.js';
import type { Theme } from './format.js';
import { statusGlyph, truncateText } from './format.js';

export interface HistoryRenderOptions {
  showThoughts?: boolean;
  showTools?: boolean;
  showPlan?: boolean;
  showPermissions?: boolean;
}

function toolLine(toolCall: ToolCallItem, theme: Theme): string {
  const title = toolCall.title || toolCall.name || toolCall.toolCallId;
  const name = toolCall.name && toolCall.name !== title ? ` ${theme.muted(`(${toolCall.name})`)}` : '';
  const statusColor =
    toolCall.status === 'completed'
      ? (text: string) => theme.success(text)
      : toolCall.status === 'failed'
        ? (text: string) => theme.danger(text)
        : toolCall.status === 'in_progress'
          ? (text: string) => theme.cyan(text)
          : (text: string) => theme.muted(text);
  return `  ${statusGlyph(toolCall.status, theme)} ${title}${name} ${theme.muted('—')} ${statusColor(
    toolCall.status.replace(/_/g, ' ')
  )}`;
}

function planLines(plan: PlanEntryItem[], theme: Theme): string[] {
  if (plan.length === 0) return [];
  const lines = [`  ${theme.indigo(theme.bold('Plan'))}`];
  for (const entry of plan) {
    const color =
      entry.status === 'completed'
        ? (text: string) => theme.success(text)
        : entry.status === 'failed'
          ? (text: string) => theme.danger(text)
          : entry.status === 'in_progress'
            ? (text: string) => theme.cyan(text)
            : (text: string) => theme.muted(text);
    lines.push(`  ${statusGlyph(entry.status, theme)} ${color(entry.content)}`);
  }
  return lines;
}

function permissionLine(permission: PermissionRequestItem, theme: Theme): string {
  const title = permission.toolCall.title || permission.toolCall.name || 'Tool call';
  const status =
    permission.status === 'pending'
      ? theme.warning('pending')
      : permission.status === 'resolved'
        ? theme.success(permission.selectedOptionId ? `resolved (${permission.selectedOptionId})` : 'resolved')
        : theme.muted('cancelled');
  return `  ${theme.muted('◆')} Permission ${status}: ${title}`;
}

function renderAssistantMessage(
  message: ChatMessage,
  theme: Theme,
  write: (line: string) => void,
  options: HistoryRenderOptions
): void {
  const showThoughts = options.showThoughts ?? true;
  const showTools = options.showTools ?? true;
  const showPlan = options.showPlan ?? true;
  const showPermissions = options.showPermissions ?? true;

  const header = `${theme.mint(theme.bold('Ensemble'))}${
    message.modelDisplayName ? ` ${theme.muted(`· ${message.modelDisplayName}`)}` : ''
  }`;
  write(header);

  const toolById = new Map((message.toolCalls ?? []).map((t) => [t.toolCallId, t]));

  if (message.blocks && message.blocks.length > 0) {
    for (const block of message.blocks) {
      if (block.type === 'thought') {
        if (!showThoughts || !block.text.trim()) continue;
        write(`  ${theme.enabled ? theme.muted('◆ Thinking') : '[thinking]'}`);
        write(theme.dim(block.text.replace(/\s+$/, '')));
      } else if (block.type === 'text') {
        if (block.text.trim()) write(block.text.replace(/\s+$/, ''));
      } else if (block.type === 'tool_call') {
        if (!showTools) continue;
        const tool = toolById.get(block.toolCallId);
        if (tool) write(toolLine(tool, theme));
      } else if (block.type === 'artifact') {
        write(theme.muted(`  [artifact ${block.artifactId}]`));
      }
    }
  } else {
    if (showThoughts && message.thought?.trim()) {
      write(`  ${theme.enabled ? theme.muted('◆ Thinking') : '[thinking]'}`);
      write(theme.dim(message.thought.replace(/\s+$/, '')));
    }
    if (showTools) {
      for (const tool of message.toolCalls ?? []) write(toolLine(tool, theme));
    }
    if (showPlan) {
      for (const line of planLines(message.plan ?? [], theme)) write(line);
    }
    if (showPermissions) {
      for (const permission of message.permissions ?? []) write(permissionLine(permission, theme));
    }
    if (message.content?.trim()) write(message.content.replace(/\s+$/, ''));
  }

  if (message.error) {
    write(`  ${theme.danger('Error:')} ${message.error}`);
  }
  if (message.stopReason === 'cancelled') {
    write(`  ${theme.muted('(cancelled)')}`);
  }
  if (message.isStreaming) {
    write(`  ${theme.warning('(still streaming)')}`);
  }
}

export function renderConversationHistory(
  messages: ChatMessage[],
  theme: Theme,
  write: (text: string) => void,
  options: HistoryRenderOptions = {}
): void {
  if (messages.length === 0) {
    write(theme.muted('No messages yet.\n'));
    return;
  }
  let first = true;
  for (const message of messages) {
    if (!first) write('\n');
    first = false;
    if (message.role === 'user') {
      const attach =
        message.attachments && message.attachments.length > 0
          ? ` ${theme.muted(`· ${message.attachments.map((a) => a.name).join(', ')}`)}`
          : '';
      write(`${theme.mint(theme.bold('You'))}${attach}\n${message.content.replace(/\s+$/, '')}\n`);
      continue;
    }
    const lines: string[] = [];
    renderAssistantMessage(message, theme, (line) => lines.push(line), options);
    write(`${lines.join('\n')}\n`);
  }
}

export function summarizeMessage(message: ChatMessage): string {
  if (message.role === 'user') return truncateText(message.content.replace(/\s+/g, ' '), 80);
  if (message.content.trim()) return truncateText(message.content.replace(/\s+/g, ' '), 80);
  if (message.error) return truncateText(message.error, 80);
  return message.isStreaming ? '(streaming)' : '(empty)';
}
