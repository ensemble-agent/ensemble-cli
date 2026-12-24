import type { CliContext } from '../context.js';
import {
  findModelById,
  requireCookie,
  resolveOnPermission,
  resolvePolicy,
  resolveThinking,
  selectNewModel,
  writeJson,
  validatePolicyFlag,
  validateThinkingFlag,
} from '../context.js';
import type { ParsedFlags } from '../args.js';
import type { PermissionPolicy, ThinkingLevel } from '../types.js';
import { EXIT, UsageError } from '../errors.js';
import { readStdinText, createAskLine } from '../io.js';
import { handlePermissionRequest, type PermissionMode } from '../permissions.js';
import { StreamRenderer } from '../renderer.js';
import { EnsembleWs } from '../ws.js';
import { ChatSession, type PermissionHandler } from '../chat.js';
import { resolveModelRef } from '../format.js';

async function resolvePromptText(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<string> {
  const dash = args.length === 1 && args[0] === '-';
  const forceStdin = Boolean(flags.stdin) || dash;
  const hasTextArgs = args.length > 0 && !dash;
  const shouldReadStdin = forceStdin || (args.length === 0 && !ctx.stdinIsTTY);

  if (args.length === 0 && ctx.stdinIsTTY && !forceStdin) {
    throw new UsageError(
      'Prompt text is required. Pass it as arguments or pipe text via stdin (e.g. echo "hi" | ensemble prompt).'
    );
  }

  let textArgs = hasTextArgs ? args.join(' ') : '';
  let stdinText = '';
  if (shouldReadStdin) {
    try {
      stdinText = await readStdinText(ctx.stdin);
    } catch (err) {
      throw new UsageError(
        `Could not read prompt from stdin: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  const parts = [textArgs, stdinText].map((p) => p.trimEnd()).filter((p) => p.trim().length > 0);
  textArgs = parts.join('\n');
  if (!textArgs.trim()) {
    throw new UsageError('Prompt text cannot be empty.');
  }
  return textArgs;
}

export async function runPrompt(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  const content = await resolvePromptText(ctx, args, flags);
  const cookie = requireCookie(ctx);
  const modelsResponse = await ctx.api.models(false);
  const models = modelsResponse.models;

  if (typeof flags.conversation === 'string' && flags.continue) {
    throw new UsageError('Use either --conversation or --continue, not both.');
  }

  let conversationId: string;
  let modelEntryId: string;
  let modelName: string;
  let permissionPolicy: PermissionPolicy;
  let thinkingLevel: ThinkingLevel | null;
  let reused = false;

  let resumeId = typeof flags.conversation === 'string' ? flags.conversation.trim() : '';
  if (flags.continue) {
    const conversations = await ctx.api.conversations();
    if (conversations.length === 0) {
      throw new UsageError('No conversations exist yet. Run "ensemble prompt <text>" without --continue.');
    }
    conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    resumeId = conversations[0].id;
  }

  if (resumeId) {
    if (typeof flags.title === 'string') {
      throw new UsageError('--title is only valid when creating a new conversation.');
    }
    const detail = await ctx.api.conversation(resumeId);
    reused = true;
    conversationId = detail.conversation.id;
    const modelFlag = typeof flags.model === 'string' ? flags.model : undefined;
    const agentFlag = typeof flags.agent === 'string' ? flags.agent : undefined;
    if (modelFlag && agentFlag) throw new UsageError('Use either --model or --agent, not both.');
    if (agentFlag) {
      const selected = resolveModelRef(models, agentFlag, { agentOnly: true });
      modelEntryId = selected.id;
      modelName = selected.displayName;
    } else if (modelFlag) {
      const selected = resolveModelRef(models, modelFlag);
      modelEntryId = selected.id;
      modelName = selected.displayName;
    } else {
      modelEntryId = detail.conversation.modelEntryId;
      modelName =
        findModelById(models, modelEntryId)?.displayName ?? modelEntryId;
    }
    permissionPolicy =
      validatePolicyFlag(typeof flags.policy === 'string' ? flags.policy : undefined) ??
      detail.conversation.permissionPolicy ??
      ctx.config.defaultPermissionPolicy ??
      'ask';
    const thinkingFlag = validateThinkingFlag(
      typeof flags.thinking === 'string' ? flags.thinking : undefined
    );
    thinkingLevel = thinkingFlag !== undefined ? thinkingFlag : detail.conversation.thinkingLevel ?? null;
  } else {
    const model = selectNewModel(models, flags, ctx.config);
    modelEntryId = model.id;
    modelName = model.displayName;
    permissionPolicy = resolvePolicy(flags, ctx.config);
    thinkingLevel = resolveThinking(flags, ctx.config, { model });
    const title = typeof flags.title === 'string' ? flags.title.trim() : 'New chat';
    const created = await ctx.api.createConversation({
      title,
      modelEntryId,
      permissionPolicy,
      thinkingLevel: thinkingLevel ?? null,
    });
    conversationId = created.id;
  }

  const permissionMode: PermissionMode = resolveOnPermission(flags, {
    json: ctx.json,
    stdinIsTTY: ctx.stdinIsTTY,
  });
  let onSigintHandler: (() => void) | null = null;
  const asker =
    permissionMode === 'prompt'
      ? createAskLine(ctx.stdin, ctx.stderr, {
          terminal: ctx.stdinIsTTY && ctx.stderrIsTTY,
          onSigint: () => onSigintHandler?.(),
        })
      : null;

  const renderer = new StreamRenderer({
    bodyStream: ctx.stdout,
    metaStream: ctx.stderr,
    theme: ctx.theme,
    interactive: false,
    quiet: ctx.quiet,
    silent: ctx.json,
    showThoughts: !ctx.quiet && !flags['no-thoughts'],
    showToolCalls: !ctx.quiet && !flags['no-tools'],
    showPlan: !ctx.quiet && !flags['no-tools'],
    showStatus: !ctx.quiet,
    showRoleHeader: false,
    verbose: ctx.verbose,
  });

  const permissionHandler: PermissionHandler = async (permission) =>
    handlePermissionRequest({
      permission,
      theme: ctx.theme,
      write: (text) => {
        if (ctx.quiet && permissionMode !== 'prompt') return;
        ctx.stderr.write(text);
      },
      askLine: asker?.askLine ?? (async () => null),
      mode: permissionMode,
    });

  if (!ctx.json && !ctx.quiet) {
    const verb = reused ? 'resuming' : 'new conversation';
    ctx.stderr.write(
      `${ctx.theme.muted(
        `${verb} ${conversationId} · ${modelName} · policy ${permissionPolicy}${
          thinkingLevel ? ` · thinking ${thinkingLevel}` : ''
        }`
      )}\n`
    );
  }

  const ws = new EnsembleWs({ serverUrl: ctx.serverUrl, cookieHeader: cookie });
  const chat = new ChatSession({
    api: ctx.api,
    ws,
    renderer,
    permissionHandler,
    conversationId,
    modelEntryId,
    permissionPolicy,
    thinkingLevel,
  });

  let interrupted = false;
  const onSigint = () => {
    if (!interrupted && chat.isTurnActive) {
      interrupted = true;
      asker?.close();
      chat.cancel();
      return;
    }
    chat.dispose();
    void ws.close().finally(() => process.exit(EXIT.INTERRUPTED));
  };
  onSigintHandler = onSigint;
  process.on('SIGINT', onSigint);

  try {
    await chat.start();
    const result = await chat.sendPrompt(content, {
      modelEntryId,
      permissionPolicy,
      thinkingLevel,
      modelName,
    });

    const cancelled = result.stopReason === 'cancelled' || interrupted || Boolean(result.cancelledByUser);
    const exitCode = interrupted
      ? EXIT.INTERRUPTED
      : result.error
        ? EXIT.ERROR
        : cancelled
          ? EXIT.CANCELLED
          : EXIT.OK;

    if (ctx.json) {
      writeJson(ctx.stdout, {
        conversationId,
        messageId: result.messageId,
        modelEntryId,
        modelDisplayName: modelName,
        permissionPolicy,
        thinkingLevel,
        content: result.content,
        thought: result.thought,
        toolCalls: result.toolCalls,
        plan: result.plan,
        permissions: result.permissions,
        stopReason: result.stopReason ?? null,
        error: result.error ?? null,
        cancelled,
      });
    }
    return exitCode;
  } finally {
    process.off('SIGINT', onSigint);
    chat.dispose();
    asker?.close();
    await ws.close();
  }
}
