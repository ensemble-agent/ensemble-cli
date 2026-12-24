import type { CliContext } from '../context.js';
import {
  requireCookie,
  resolvePolicy,
  resolveThinking,
  selectNewModel,
  validatePolicyFlag,
  validateThinkingFlag,
  writeJson,
} from '../context.js';
import type { ParsedFlags } from '../args.js';
import type { Conversation, UserModelOption } from '../types.js';
import {
  formatDateTime,
  formatKeyValues,
  formatRelativeTime,
  formatTable,
  resolveModelRef,
  truncateText,
} from '../format.js';
import { resolveModelOptionName } from '../api.js';
import { EnsembleWs } from '../ws.js';
import { EXIT, UsageError } from '../errors.js';
import { promptLine } from '../io.js';
import { renderConversationHistory } from '../history.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function conversationStateLabel(conv: Conversation): string {
  if (conv.isRunning) return 'running';
  if (conv.endedAt) return 'ended';
  if (conv.containerStatus && conv.containerStatus !== 'none') return conv.containerStatus;
  return 'idle';
}

function printConversationSummary(
  ctx: CliContext,
  heading: string,
  conv: Conversation,
  modelLabel?: string
): void {
  ctx.stdout.write(`${ctx.theme.mint(ctx.theme.bold(heading))}\n`);
  const model = modelLabel ? `${modelLabel} (${conv.modelEntryId})` : conv.modelEntryId;
  ctx.stdout.write(
    formatKeyValues(
      [
        ['ID', conv.id],
        ['Title', conv.title || '(untitled)'],
        ['Model', model],
        ['Policy', conv.permissionPolicy],
        ['Thinking', conv.thinkingLevel ?? ctx.theme.muted('(model default)')],
        ['Status', conversationStateLabel(conv)],
        ['Updated', formatRelativeTime(conv.updatedAt)],
      ],
      ctx.theme
    ) + '\n'
  );
}

export async function runConversationsList(
  ctx: CliContext,
  args: string[]
): Promise<number> {
  if (args.length > 0) {
    throw new UsageError(
      `Unexpected argument "${args[0]}" for "ensemble conversations list". Use "ensemble conversations show ${args[0]}" to inspect a conversation.`
    );
  }
  requireCookie(ctx);
  const [conversations, models] = await Promise.all([
    ctx.api.conversations(),
    ctx.api.models(false).then((r) => r.models).catch(() => [] as UserModelOption[]),
  ]);
  if (ctx.json) {
    writeJson(ctx.stdout, conversations);
    return EXIT.OK;
  }
  if (conversations.length === 0) {
    ctx.stdout.write(
      ctx.theme.muted('No conversations yet. Start one with "ensemble chat" or "ensemble prompt".\n')
    );
    return EXIT.OK;
  }
  const rows = conversations.map((conv) => {
    const modelName = resolveModelOptionName(models, conv.modelEntryId) ?? conv.modelEntryId;
    const state = conversationStateLabel(conv);
    const stateColored =
      state === 'running'
        ? ctx.theme.cyan(state)
        : state === 'error'
          ? ctx.theme.danger(state)
          : state === 'ready'
            ? ctx.theme.success(state)
            : ctx.theme.muted(state);
    const title = `${conv.pinned ? ctx.theme.warning('★ ') : ''}${truncateText(conv.title || '(untitled)', 38)}`;
    return [
      conv.id,
      title,
      truncateText(modelName, 26),
      stateColored,
      String(conv.messageCount ?? 0),
      formatRelativeTime(conv.updatedAt),
    ];
  });
  ctx.stdout.write(
    formatTable(['ID', 'Title', 'Model', 'State', 'Msgs', 'Updated'], rows, {
      indent: '  ',
      compact: true,
    }) + '\n'
  );
  return EXIT.OK;
}

export async function runConversationsShow(
  ctx: CliContext,
  args: string[]
): Promise<number> {
  if (args.length !== 1) throw new UsageError('Usage: ensemble conversations show <id>');
  const id = args[0];
  requireCookie(ctx);
  const [detail, models] = await Promise.all([
    ctx.api.conversation(id),
    ctx.api.models(false).then((r) => r.models).catch(() => [] as UserModelOption[]),
  ]);
  if (ctx.json) {
    writeJson(ctx.stdout, detail);
    return EXIT.OK;
  }
  const conv = detail.conversation;
  const modelName = resolveModelOptionName(models, conv.modelEntryId) ?? conv.modelEntryId;
  const runtime = detail.runtimeState;
  const entries: Array<[string, string]> = [
    ['ID', conv.id],
    ['Title', conv.title || '(untitled)'],
    ['Model', `${modelName} (${conv.modelEntryId})`],
    ['Policy', conv.permissionPolicy],
    ['Thinking', conv.thinkingLevel ?? ctx.theme.muted('(model default)')],
    [
      'Status',
      conv.isRunning
        ? ctx.theme.cyan('running')
        : conversationStateLabel(conv),
    ],
    ['Created', formatDateTime(conv.createdAt)],
    ['Updated', `${formatDateTime(conv.updatedAt)} ${ctx.theme.muted(`(${formatRelativeTime(conv.updatedAt)})`)}`],
    ['Messages', String(detail.messages.length)],
  ];
  if (conv.containerName) entries.push(['Container', conv.containerName]);
  if (runtime?.acpSessionId) entries.push(['ACP session', runtime.acpSessionId]);
  if (runtime?.modes) {
    entries.push([
      'Mode',
      `${runtime.modes.currentModeId} ${ctx.theme.muted(`(${runtime.modes.availableModes.map((m) => m.id).join(', ')})`)}`,
    ]);
  }
  const usage = detail.contextUsage ?? runtime?.contextUsage;
  if (usage) {
    entries.push([
      'Context',
      `${usage.usedTokens.toLocaleString()} / ${usage.contextWindowTokens.toLocaleString()} tokens (${usage.usedPercent.toFixed(1)}%)`,
    ]);
  }
  ctx.stdout.write(`${ctx.theme.bold(conv.title || '(untitled)')}\n`);
  ctx.stdout.write(formatKeyValues(entries, ctx.theme) + '\n');
  ctx.stdout.write(`\n${ctx.theme.cyan(ctx.theme.bold('Messages'))}\n`);
  renderConversationHistory(detail.messages, ctx.theme, (text) => ctx.stdout.write(text));
  ctx.stdout.write(
    `\n${ctx.theme.muted(`Resume with: ensemble chat ${conv.id}`)}\n`
  );
  return EXIT.OK;
}

export async function runConversationsNew(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (args.length > 0) throw new UsageError('Usage: ensemble conversations new [options]');
  requireCookie(ctx);
  const response = await ctx.api.models(false);
  const model = selectNewModel(response.models, flags, ctx.config);
  const permissionPolicy = resolvePolicy(flags, ctx.config);
  const thinkingLevel = resolveThinking(flags, ctx.config, { model });
  const title = typeof flags.title === 'string' ? flags.title.trim() : undefined;
  const conv = await ctx.api.createConversation({
    ...(title ? { title } : {}),
    modelEntryId: model.id,
    permissionPolicy,
    thinkingLevel: thinkingLevel ?? null,
  });
  if (ctx.json) {
    writeJson(ctx.stdout, conv);
    return EXIT.OK;
  }
  printConversationSummary(ctx, 'Created conversation', conv, model.displayName);
  return EXIT.OK;
}

export async function runConversationsUpdate(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (args.length !== 1) {
    throw new UsageError(
      'Usage: ensemble conversations update <id> [--title <title>] [--model <model>] [--policy <policy>] [--thinking <level>] [--pin|--unpin]'
    );
  }
  const id = args[0];
  requireCookie(ctx);
  const modelFlag = typeof flags.model === 'string' ? flags.model : undefined;
  const agentFlag = typeof flags.agent === 'string' ? flags.agent : undefined;
  if (modelFlag && agentFlag) throw new UsageError('Use either --model or --agent, not both.');
  if (flags.pin && flags.unpin) throw new UsageError('Use either --pin or --unpin, not both.');

  const patch: {
    title?: string;
    modelEntryId?: string;
    permissionPolicy?: Conversation['permissionPolicy'];
    thinkingLevel?: Conversation['thinkingLevel'];
    pinned?: boolean;
  } = {};
  let resolvedModel: UserModelOption | null = null;

  if (typeof flags.title === 'string') {
    const title = flags.title.trim();
    if (!title) throw new UsageError('--title cannot be empty.');
    patch.title = title;
  }
  if (modelFlag || agentFlag) {
    const response = await ctx.api.models(false);
    resolvedModel = agentFlag
      ? resolveModelRef(response.models, agentFlag, { agentOnly: true })
      : resolveModelRef(response.models, modelFlag ?? '');
    patch.modelEntryId = resolvedModel.id;
  }
  if (typeof flags.policy === 'string') {
    const policy = validatePolicyFlag(flags.policy);
    if (policy) patch.permissionPolicy = policy;
  }
  if (typeof flags.thinking === 'string') {
    const level = validateThinkingFlag(flags.thinking);
    if (level) patch.thinkingLevel = level;
  }
  if (flags.pin) patch.pinned = true;
  if (flags.unpin) patch.pinned = false;

  if (Object.keys(patch).length === 0) {
    throw new UsageError(
      'No changes specified. Use --title, --model, --agent, --policy, --thinking, --pin, or --unpin.'
    );
  }
  const conv = await ctx.api.patchConversation(id, patch);
  if (ctx.json) {
    writeJson(ctx.stdout, conv);
    return EXIT.OK;
  }
  printConversationSummary(ctx, 'Updated conversation', conv, resolvedModel?.displayName);
  return EXIT.OK;
}

export async function runConversationsRename(
  ctx: CliContext,
  args: string[]
): Promise<number> {
  if (args.length < 2) throw new UsageError('Usage: ensemble conversations rename <id> <title>');
  const [id, ...rest] = args;
  const title = rest.join(' ').trim();
  if (!title) throw new UsageError('Title cannot be empty.');
  requireCookie(ctx);
  const conv = await ctx.api.patchConversation(id, { title });
  if (ctx.json) {
    writeJson(ctx.stdout, conv);
    return EXIT.OK;
  }
  printConversationSummary(ctx, 'Renamed conversation', conv);
  return EXIT.OK;
}

export async function runConversationsDelete(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (args.length !== 1) {
    throw new UsageError('Usage: ensemble conversations delete <id> [--yes]');
  }
  const id = args[0];
  requireCookie(ctx);
  const detail = await ctx.api.conversation(id);
  const title = detail.conversation.title || '(untitled)';
  if (!flags.yes) {
    if (!ctx.stdinIsTTY) {
      throw new UsageError('Refusing to delete without --yes in non-interactive mode.');
    }
    const answer = await promptLine(
      `Delete conversation "${title}" (${id}) and its container? [y/N] `,
      ctx.stdin,
      ctx.stdout
    );
    if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
      if (ctx.json) writeJson(ctx.stdout, { deleted: false, id });
      else ctx.stdout.write('Cancelled.\n');
      return EXIT.OK;
    }
  }
  await ctx.api.deleteConversation(id);
  if (ctx.json) {
    writeJson(ctx.stdout, { ok: true, id, title });
    return EXIT.OK;
  }
  ctx.stdout.write(`Deleted conversation ${id} ("${title}").\n`);
  return EXIT.OK;
}

export async function runConversationsEnd(
  ctx: CliContext,
  args: string[]
): Promise<number> {
  if (args.length !== 1) throw new UsageError('Usage: ensemble conversations end <id>');
  requireCookie(ctx);
  const conv = await ctx.api.endConversation(args[0]);
  if (ctx.json) {
    writeJson(ctx.stdout, conv);
    return EXIT.OK;
  }
  ctx.stdout.write(
    `Ended chat session for ${conv.id} (container: ${conv.containerStatus}). History is preserved.\n`
  );
  return EXIT.OK;
}

export async function runConversationsCancel(
  ctx: CliContext,
  args: string[]
): Promise<number> {
  if (args.length !== 1) throw new UsageError('Usage: ensemble conversations cancel <id>');
  const id = args[0];
  const cookie = requireCookie(ctx);
  const detail = await ctx.api.conversation(id);
  if (!detail.conversation.isRunning) {
    if (ctx.json) writeJson(ctx.stdout, { id, requested: false, running: false });
    else ctx.stdout.write(`Conversation ${id} is not currently running.\n`);
    return EXIT.OK;
  }
  const ws = new EnsembleWs({
    serverUrl: ctx.serverUrl,
    cookieHeader: cookie,
    reconnect: false,
    maxReconnectAttempts: 0,
  });
  try {
    await ws.start();
    const sent = ws.send({ type: 'cancel_turn', conversationId: id });
    if (!sent) throw new Error('WebSocket closed before cancel request could be sent.');
    let stopped = false;
    for (let i = 0; i < 15; i += 1) {
      await sleep(200);
      try {
        const next = await ctx.api.conversation(id);
        if (!next.conversation.isRunning) {
          stopped = true;
          break;
        }
      } catch {
        break;
      }
    }
    if (ctx.json) {
      writeJson(ctx.stdout, { id, requested: true, running: !stopped, stopped });
      return EXIT.OK;
    }
    ctx.stdout.write(
      stopped
        ? `Cancelled active turn for ${id}.\n`
        : `Cancellation requested for ${id} (turn is still stopping).\n`
    );
    return EXIT.OK;
  } finally {
    await ws.close();
  }
}

