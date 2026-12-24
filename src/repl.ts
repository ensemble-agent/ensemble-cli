import readline from 'node:readline';
import type { CliContext } from './context.js';
import {
  fetchCurrentUser,
  findModelById,
  requireCookie,
  resolvePolicy,
  resolveThinking,
  selectNewModel,
  validatePolicyFlag,
  validateThinkingFlag,
} from './context.js';
import type { ParsedFlags } from './args.js';
import type {
  AuthStatus,
  Conversation,
  ConversationContextUsage,
  ConversationDetail,
  PermissionPolicy,
  SessionRuntimeState,
  ThinkingLevel,
  UserModelOption,
  UserPublic,
} from './types.js';
import { PERMISSION_POLICIES, THINKING_LEVELS } from './types.js';
import {
  formatKeyValues,
  formatPolicyList,
  formatRelativeTime,
  formatTable,
  formatThinkingLevels,
  modelKindLabel,
  modelProviderLabel,
  policyDescription,
  renderWordmark,
  resolveModelRef,
  truncateText,
} from './format.js';
import { resolveModelOptionName } from './api.js';
import { EnsembleWs } from './ws.js';
import { StreamRenderer } from './renderer.js';
import { ChatSession, type PermissionHandler } from './chat.js';
import { handlePermissionRequest } from './permissions.js';
import { renderConversationHistory } from './history.js';
import { renderMarkLines } from './brand.js';
import { CliError, EXIT, UsageError } from './errors.js';

interface ReplState {
  models: UserModelOption[];
  selectedModel: UserModelOption;
  selectedModelId: string;
  modelName: string;
  policy: PermissionPolicy;
  thinking: ThinkingLevel | null;
  conversationId: string | null;
  title: string;
  contextUsage: ConversationContextUsage | null;
  runtimeState: SessionRuntimeState | null;
  lastConversations: Conversation[] | null;
  lastModels: UserModelOption[] | null;
  user: UserPublic;
  authStatus: AuthStatus;
  chat: ChatSession;
}

interface SlashResult {
  handled: boolean;
  quit?: boolean;
}

function syntheticModel(id: string): UserModelOption {
  return {
    id,
    displayName: id,
    iconKey: 'ensemble',
    kind: 'model',
    providerGroup: 'Unavailable',
  };
}

function renderModelList(
  ctx: CliContext,
  models: UserModelOption[],
  currentId: string,
  out: (text: string) => void = (t) => ctx.stdout.write(t)
): void {
  if (models.length === 0) {
    out(ctx.theme.muted('  No models matched.\n'));
    return;
  }
  const rows = models.map((model, idx) => {
    const marker = model.id === currentId ? ctx.theme.mint('●') : ' ';
    const hidden = model.isHidden ? ` ${ctx.theme.warning('(hidden)')}` : '';
    return [
      `${marker} ${idx + 1}`,
      model.id,
      `${truncateText(model.displayName, 28)}${hidden}`,
      modelKindLabel(model),
      modelProviderLabel(model),
      formatThinkingLevels(model.thinkingLevels),
    ];
  });
  out(
    formatTable(['#', 'ID', 'Name', 'Type', 'Provider', 'Thinking'], rows, {
      indent: '  ',
      compact: true,
    }) + '\n'
  );
}

function renderConversationList(
  ctx: CliContext,
  conversations: Conversation[],
  models: UserModelOption[],
  currentId: string | null,
  out: (text: string) => void = (t) => ctx.stdout.write(t)
): void {
  if (conversations.length === 0) {
    out(ctx.theme.muted('  No conversations yet.\n'));
    return;
  }
  const rows = conversations.map((conv, idx) => {
    const marker = conv.id === currentId ? ctx.theme.mint('●') : ' ';
    const modelName = resolveModelOptionName(models, conv.modelEntryId) ?? conv.modelEntryId;
    const state = conv.isRunning ? 'running' : conv.endedAt ? 'ended' : conv.containerStatus;
    const title = `${conv.pinned ? ctx.theme.warning('★ ') : ''}${truncateText(conv.title || '(untitled)', 36)}`;
    return [
      `${marker} ${idx + 1}`,
      conv.id,
      title,
      truncateText(modelName, 24),
      state,
      String(conv.messageCount ?? 0),
      formatRelativeTime(conv.updatedAt),
    ];
  });
  out(
    formatTable(['#', 'ID', 'Title', 'Model', 'State', 'Msgs', 'Updated'], rows, {
      indent: '  ',
      compact: true,
    }) + '\n'
  );
}

function printRecentHistory(
  ctx: CliContext,
  messages: ConversationDetail['messages'],
  limit = 10
): void {
  if (messages.length === 0) {
    ctx.stdout.write(ctx.theme.muted('  No messages yet.\n'));
    return;
  }
  const slice = messages.length > limit ? messages.slice(-limit) : messages;
  if (messages.length > limit) {
    ctx.stdout.write(
      ctx.theme.muted(`  (showing last ${limit} of ${messages.length} messages)\n`)
    );
  }
  renderConversationHistory(slice, ctx.theme, (text) => ctx.stdout.write(text));
}

function repHelp(ctx: CliContext): string {
  const rows: Array<[string, string]> = [
    ['/help', 'Show REPL commands'],
    ['/new [model]', 'Start a new chat, optionally switching model'],
    ['/list', 'List conversations'],
    ['/open <#|id>', 'Resume a conversation'],
    ['/history [n]', 'Show recent messages (default 10, "all" for everything)'],
    ['/model [query|#]', 'List or select a model/agent'],
    ['/agents', 'List available agents'],
    ['/models [all]', 'List models (include hidden with "all")'],
    ['/policy [policy]', 'Show or set permission policy'],
    ['/thinking [level]', 'Show or set thinking level'],
    ['/title [text]', 'Show or rename the current conversation'],
    ['/info', 'Show server, user, model, and context details'],
    ['/compact', 'Compact the current conversation context'],
    ['/end', 'Stop the chat container, keeping history'],
    ['/delete', 'Delete the current conversation'],
    ['/clear', 'Clear the screen'],
    ['/quit, /exit', 'Exit the REPL'],
  ];
  const lines = [
    '',
    ctx.theme.cyan(ctx.theme.bold('  REPL commands')),
    formatTable(['Command', 'Description'], rows.map(([c, d]) => [c, d]), {
      indent: '  ',
      compact: true,
    }),
    '',
    `  ${ctx.theme.muted('Ctrl+C cancels an active reply; Ctrl+C while idle exits.')}`,
    `  ${ctx.theme.muted('Unknown /commands are sent to the model as ACP or custom prompts.')}`,
    '',
  ];
  return lines.join('\n');
}

export async function runChat(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (ctx.json) {
    throw new UsageError('--json is not supported for interactive chat. Use "ensemble prompt --json".');
  }
  if (!ctx.stdinIsTTY) {
    throw new UsageError(
      'Interactive chat requires a TTY on stdin. Use "ensemble prompt" for piping and scripting.'
    );
  }
  if (args.length > 1) {
    throw new UsageError('Usage: ensemble chat [conversationId] [options]');
  }
  const positionalId = args[0];
  const flagId = typeof flags.conversation === 'string' ? flags.conversation.trim() : undefined;
  if (positionalId && flagId && positionalId !== flagId) {
    throw new UsageError('Conversation id was provided twice (positional and --conversation).');
  }
  const explicitId = positionalId || flagId;
  if (flags.new && (explicitId || flags.continue)) {
    throw new UsageError('--new cannot be combined with a conversation id or --continue.');
  }
  if (flags.continue && explicitId) {
    throw new UsageError('Use either --continue or a conversation id, not both.');
  }

  const cookie = requireCookie(ctx);
  const { user, status: authStatus } = await fetchCurrentUser(ctx);
  const modelsResponse = await ctx.api.models(false);
  let models = modelsResponse.models;

  let resumeId = explicitId ?? null;
  if (flags.continue) {
    const conversations = await ctx.api.conversations();
    if (conversations.length === 0) {
      throw new UsageError('No conversations to resume yet. Start a new chat with "ensemble chat".');
    }
    conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    resumeId = conversations[0].id;
  }

  let detail: ConversationDetail | null = null;
  if (resumeId) {
    detail = await ctx.api.conversation(resumeId);
  }

  let selectedModel: UserModelOption;
  let selectedPolicy: PermissionPolicy;
  let thinking: ThinkingLevel | null;
  let title = 'New chat';
  let conversationId: string | null = null;

  if (detail) {
    const conv = detail.conversation;
    conversationId = conv.id;
    title = conv.title;
    const modelFlag = typeof flags.model === 'string' ? flags.model : undefined;
    const agentFlag = typeof flags.agent === 'string' ? flags.agent : undefined;
    if (modelFlag && agentFlag) throw new UsageError('Use either --model or --agent, not both.');
    if (agentFlag) {
      selectedModel = resolveModelRef(models, agentFlag, { agentOnly: true });
    } else if (modelFlag) {
      selectedModel = resolveModelRef(models, modelFlag);
    } else {
      const found = findModelById(models, conv.modelEntryId);
      selectedModel = found ?? syntheticModel(conv.modelEntryId);
      if (!found) {
        ctx.stderr.write(
          ctx.theme.warning(
            `Warning: model ${conv.modelEntryId} is not in your available models list.\n`
          )
        );
      }
    }
    selectedPolicy =
      validatePolicyFlag(typeof flags.policy === 'string' ? flags.policy : undefined) ??
      conv.permissionPolicy;
    const thinkingFlag = validateThinkingFlag(
      typeof flags.thinking === 'string' ? flags.thinking : undefined
    );
    thinking = thinkingFlag !== undefined ? thinkingFlag : conv.thinkingLevel ?? null;
  } else {
    selectedModel = selectNewModel(models, flags, ctx.config);
    selectedPolicy = resolvePolicy(flags, ctx.config);
    thinking = resolveThinking(flags, ctx.config, { model: selectedModel });
  }

  const state = {} as ReplState;
  state.models = models;
  state.selectedModel = selectedModel;
  state.selectedModelId = selectedModel.id;
  state.modelName = selectedModel.displayName;
  state.policy = selectedPolicy;
  state.thinking = thinking;
  state.conversationId = conversationId;
  state.title = title;
  state.contextUsage = detail?.contextUsage ?? detail?.runtimeState?.contextUsage ?? null;
  state.runtimeState = detail?.runtimeState ?? null;
  state.lastConversations = null;
  state.lastModels = null;
  state.user = user;
  state.authStatus = authStatus;

  const renderer = new StreamRenderer({
    bodyStream: ctx.stdout,
    metaStream: ctx.stdout,
    theme: ctx.theme,
    interactive: true,
    quiet: ctx.quiet,
    showThoughts: !ctx.quiet && !flags['no-thoughts'],
    showToolCalls: !ctx.quiet && !flags['no-tools'],
    showPlan: !ctx.quiet && !flags['no-tools'],
    showStatus: !ctx.quiet,
    showRoleHeader: true,
    verbose: ctx.verbose,
  });

  let pendingPermission = false;
  let rl = readline.createInterface({
    input: ctx.stdin,
    output: ctx.stdout,
    terminal: true,
    historySize: 200,
    removeHistoryDuplicates: true,
  });

  const askLine = (promptText: string): Promise<string | null> =>
    new Promise((resolve) => {
      const current = rl;
      let settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        current.removeListener('close', onClose);
        resolve(value);
      };
      const onClose = () => finish(null);
      current.once('close', onClose);
      current.question(promptText, (answer) => finish(answer));
    });

  const recreateRl = () => {
    const history = [...((rl as unknown as { history?: string[] }).history ?? [])];
    try {
      rl.close();
    } catch {
      // ignore
    }
    rl = readline.createInterface({
      input: ctx.stdin,
      output: ctx.stdout,
      terminal: true,
      historySize: 200,
      removeHistoryDuplicates: true,
      history,
    });
    rl.on('SIGINT', onSigint);
  };

  let turnActive = false;
  let shuttingDown = false;

  const onSigint = () => {
    if (turnActive) {
      ctx.stdout.write('\n');
      if (pendingPermission) {
        recreateRl();
      }
      state.chat.cancel();
      return;
    }
    shuttingDown = true;
    try {
      rl.close();
    } catch {
      // ignore
    }
  };
  rl.on('SIGINT', onSigint);

  const permissionHandler: PermissionHandler = async (permission) => {
    renderer.prepareForInput();
    pendingPermission = true;
    try {
      return await handlePermissionRequest({
        permission,
        theme: ctx.theme,
        write: (text) => ctx.stdout.write(text),
        askLine,
        mode: 'prompt',
      });
    } finally {
      pendingPermission = false;
    }
  };

  const ws = new EnsembleWs({ serverUrl: ctx.serverUrl, cookieHeader: cookie });
  const chat = new ChatSession({
    api: ctx.api,
    ws,
    renderer,
    permissionHandler,
    conversationId: state.conversationId,
    modelEntryId: state.selectedModelId,
    permissionPolicy: state.policy,
    thinkingLevel: state.thinking,
    onConversationUpdated: (conv) => {
      if (conv.id === state.conversationId) {
        state.title = conv.title;
      }
    },
    onSessionState: (sessionState) => {
      if (sessionState.conversationId === state.conversationId) {
        state.runtimeState = sessionState;
      }
    },
    onContextUsage: (usage) => {
      state.contextUsage = usage;
    },
  });
  state.chat = chat;

  const printBanner = () => {
    const mark = renderMarkLines(ctx.theme, 8);
    const markWidth = 8;
    const chatInfo = state.conversationId
      ? `${state.conversationId} · "${state.title || 'Untitled'}"`
      : 'new chat (created on first prompt)';
    const right = [
      `${renderWordmark(ctx.theme)} ${ctx.theme.muted('· CLI')}`,
      ctx.theme.muted('Many agents. One workspace.'),
      '',
      `${ctx.theme.muted('server')} ${ctx.serverUrl}`,
      `${ctx.theme.muted('user')}   ${state.user.username} (${state.user.role})`,
      `${ctx.theme.muted('chat')}   ${chatInfo}`,
      `${ctx.theme.muted('model')}  ${state.modelName} (${state.selectedModelId})`,
      `${ctx.theme.muted('policy')} ${state.policy} · thinking ${state.thinking ?? 'model default'}`,
    ];
    ctx.stdout.write('\n');
    const rows = Math.max(mark.length, right.length);
    for (let i = 0; i < rows; i += 1) {
      const left = (mark[i] ?? '').padEnd(markWidth);
      // ANSI codes do not count toward visible width; padMark already contains
      // fixed-width block glyphs so plain padEnd is safe here.
      ctx.stdout.write(`  ${left}  ${right[i] ?? ''}\n`);
    }
    ctx.stdout.write(
      `  ${ctx.theme.muted('Type /help for commands. Ctrl+C cancels a reply; /quit exits.')}\n\n`
    );
  };

  const syncSelection = () => {
    chat.setSelection({
      modelEntryId: state.selectedModelId,
      permissionPolicy: state.policy,
      thinkingLevel: state.thinking,
    });
  };

  const refreshModels = async (includeHidden = false): Promise<UserModelOption[]> => {
    const res = await ctx.api.models(includeHidden);
    const hidden = new Set(res.hiddenIds ?? []);
    state.models = res.models.map((m) => ({
      ...m,
      isHidden: m.isHidden ?? hidden.has(m.id),
    }));
    return state.models;
  };

  const selectModel = async (query: string): Promise<void> => {
    let model: UserModelOption | undefined;
    if (/^\d+$/.test(query)) {
      const list = state.lastModels ?? state.models;
      const idx = Number.parseInt(query, 10) - 1;
      if (idx < 0 || idx >= list.length) {
        ctx.stdout.write(
          ctx.theme.warning(`  No model #${query}. Run /model to list models first.\n`)
        );
        return;
      }
      model = list[idx];
    } else {
      model = resolveModelRef(state.models, query);
    }
    if (!model) return;
    const previousThinking = state.thinking;
    let resetThinking = false;
    if (
      previousThinking &&
      model.thinkingLevels &&
      model.thinkingLevels.length > 0 &&
      !model.thinkingLevels.includes(previousThinking)
    ) {
      state.thinking = model.defaultThinkingLevel ?? null;
      resetThinking = true;
    }
    state.selectedModel = model;
    state.selectedModelId = model.id;
    state.modelName = model.displayName;
    if (state.conversationId) {
      await ctx.api.patchConversation(state.conversationId, {
        modelEntryId: model.id,
        ...(resetThinking ? { thinkingLevel: state.thinking } : {}),
      });
    }
    syncSelection();
    if (resetThinking) chat.setThinkingLevelLive(state.thinking as ThinkingLevel);
    ctx.stdout.write(
      `  Model set to ${ctx.theme.bold(model.displayName)} (${model.id}).\n`
    );
    if (resetThinking) {
      ctx.stdout.write(
        ctx.theme.muted(
          `  Thinking level reset to ${state.thinking ?? 'model default'} for this model.\n`
        )
      );
    }
  };

  const openConversation = async (target: string): Promise<void> => {
    let id = target;
    if (/^\d+$/.test(target)) {
      if (!state.lastConversations) {
        state.lastConversations = await ctx.api.conversations();
      }
      const idx = Number.parseInt(target, 10) - 1;
      if (idx < 0 || idx >= state.lastConversations.length) {
        ctx.stdout.write(
          ctx.theme.warning(`  No conversation #${target}. Run /list to refresh.\n`)
        );
        return;
      }
      id = state.lastConversations[idx].id;
    }
    const detail = await ctx.api.conversation(id);
    const conv = detail.conversation;
    state.conversationId = conv.id;
    state.title = conv.title;
    state.policy = conv.permissionPolicy;
    state.thinking = conv.thinkingLevel ?? null;
    state.contextUsage = detail.contextUsage ?? detail.runtimeState?.contextUsage ?? null;
    state.runtimeState = detail.runtimeState ?? null;
    const found = findModelById(state.models, conv.modelEntryId);
    if (found) {
      state.selectedModel = found;
      state.modelName = found.displayName;
    } else {
      state.selectedModel = syntheticModel(conv.modelEntryId);
      state.modelName = conv.modelEntryId;
      ctx.stdout.write(
        ctx.theme.warning(`  Warning: model ${conv.modelEntryId} is not in your available models.\n`)
      );
    }
    state.selectedModelId = conv.modelEntryId;
    chat.setConversation(conv.id, {
      modelEntryId: state.selectedModelId,
      permissionPolicy: state.policy,
      thinkingLevel: state.thinking,
    });
    ctx.stdout.write(
      `\n${ctx.theme.mint(ctx.theme.bold('Resumed'))} ${conv.id} · "${conv.title || 'Untitled'}" · ${state.modelName} · policy ${state.policy} · thinking ${state.thinking ?? 'model default'}\n`
    );
    if (conv.isRunning) {
      ctx.stdout.write(ctx.theme.cyan('  This conversation is currently running.\n'));
    }
    ctx.stdout.write('\n');
    printRecentHistory(ctx, detail.messages, 10);
    ctx.stdout.write('\n');
  };

  const deleteConversation = async (targetId?: string): Promise<void> => {
    const id = targetId || state.conversationId;
    if (!id) {
      ctx.stdout.write(ctx.theme.muted('  No active conversation to delete.\n'));
      return;
    }
    const detail = await ctx.api.conversation(id);
    const title = detail.conversation.title || '(untitled)';
    const answer = await askLine(
      `Delete conversation "${title}" (${id}) and its container? [y/N] `
    );
    if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
      ctx.stdout.write('  Cancelled.\n');
      return;
    }
    await ctx.api.deleteConversation(id);
    ctx.stdout.write(`  Deleted conversation ${id}.\n`);
    if (id === state.conversationId) {
      chat.clearConversation();
      state.conversationId = null;
      state.title = 'New chat';
      state.contextUsage = null;
      state.runtimeState = null;
      ctx.stdout.write(
        ctx.theme.muted(`  New chat ready with ${state.modelName} (${state.selectedModelId}).\n`)
      );
    }
  };

  const handleSlash = async (input: string): Promise<SlashResult> => {
    const match = input.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };
    const cmd = match[1].toLowerCase();
    const rawArg = (match[2] ?? '').trim();
    const known = new Set([
      'help',
      '?',
      'quit',
      'exit',
      'q',
      'new',
      'list',
      'ls',
      'conversations',
      'open',
      'resume',
      'history',
      'model',
      'models',
      'agents',
      'policy',
      'thinking',
      'title',
      'info',
      'compact',
      'end',
      'delete',
      'clear',
      'whoami',
      'cancel',
      'stop',
    ]);
    if (!known.has(cmd)) return { handled: false };

    switch (cmd) {
      case 'help':
      case '?':
        ctx.stdout.write(repHelp(ctx));
        return { handled: true };
      case 'quit':
      case 'exit':
      case 'q':
        return { handled: true, quit: true };
      case 'clear': {
        if (ctx.stdoutIsTTY) ctx.stdout.write('\x1b[2J\x1b[H');
        ctx.stdout.write(
          `  ${renderWordmark(ctx.theme)} ${ctx.theme.muted(
            `· ${state.conversationId ? `${state.conversationId} · "${state.title}"` : 'new chat'} · ${state.modelName}`
          )}\n\n`
        );
        return { handled: true };
      }
      case 'whoami': {
        ctx.stdout.write(
          `  ${state.user.username} ${ctx.theme.muted(`(${state.user.role})`)} · ${state.user.email} · ${ctx.serverUrl}\n`
        );
        return { handled: true };
      }
      case 'new': {
        let newModel = state.selectedModel;
        if (rawArg) {
          const found = findModelById(state.models, rawArg);
          newModel = found ?? resolveModelRef(state.models, rawArg);
        }
        const modelChanged = newModel.id !== state.selectedModelId;
        state.selectedModel = newModel;
        state.selectedModelId = newModel.id;
        state.modelName = newModel.displayName;
        if (
          modelChanged &&
          state.thinking &&
          newModel.thinkingLevels &&
          newModel.thinkingLevels.length > 0 &&
          !newModel.thinkingLevels.includes(state.thinking)
        ) {
          state.thinking = newModel.defaultThinkingLevel ?? null;
        }
        chat.clearConversation();
        state.conversationId = null;
        state.title = 'New chat';
        state.contextUsage = null;
        state.runtimeState = null;
        syncSelection();
        ctx.stdout.write(
          ctx.theme.muted(
            `  New chat ready · ${state.modelName} (${state.selectedModelId}) · policy ${state.policy} · thinking ${state.thinking ?? 'model default'}\n`
          )
        );
        return { handled: true };
      }
      case 'list':
      case 'ls':
      case 'conversations': {
        state.lastConversations = await ctx.api.conversations();
        renderConversationList(ctx, state.lastConversations, state.models, state.conversationId);
        ctx.stdout.write(
          ctx.theme.muted('  Resume with /open <#|id>.\n')
        );
        return { handled: true };
      }
      case 'open':
      case 'resume': {
        if (!rawArg) {
          ctx.stdout.write(ctx.theme.warning('  Usage: /open <#|id>\n'));
          return { handled: true };
        }
        await openConversation(rawArg);
        return { handled: true };
      }
      case 'history': {
        if (!state.conversationId) {
          ctx.stdout.write(ctx.theme.muted('  No active conversation.\n'));
          return { handled: true };
        }
        const detail = await ctx.api.conversation(state.conversationId);
        let limit = 10;
        if (rawArg) {
          if (rawArg.toLowerCase() === 'all') limit = detail.messages.length || 1;
          else {
            const parsed = Number.parseInt(rawArg, 10);
            if (!Number.isFinite(parsed) || parsed <= 0) {
              ctx.stdout.write(ctx.theme.warning('  Usage: /history [n|all]\n'));
              return { handled: true };
            }
            limit = Math.min(parsed, 200);
          }
        }
        ctx.stdout.write('\n');
        printRecentHistory(ctx, detail.messages, limit);
        ctx.stdout.write('\n');
        return { handled: true };
      }
      case 'models': {
        const includeHidden = rawArg.toLowerCase() === 'all' || rawArg === '--all';
        models = await refreshModels(includeHidden);
        state.lastModels = models.filter((m) => includeHidden || !m.isHidden);
        renderModelList(ctx, state.lastModels, state.selectedModelId);
        ctx.stdout.write(
          ctx.theme.muted('  Select with /model <#|id|name>.\n')
        );
        return { handled: true };
      }
      case 'agents': {
        const all = state.models.filter((m) => m.kind === 'agent' && !m.isHidden);
        state.lastModels = all;
        if (all.length === 0) {
          ctx.stdout.write(ctx.theme.muted('  No custom agents are available.\n'));
          return { handled: true };
        }
        renderModelList(ctx, all, state.selectedModelId);
        ctx.stdout.write(ctx.theme.muted('  Select with /model <#|id|name>.\n'));
        return { handled: true };
      }
      case 'model': {
        if (!rawArg) {
          state.lastModels = state.models.filter((m) => !m.isHidden);
          renderModelList(ctx, state.lastModels, state.selectedModelId);
          ctx.stdout.write(
            ctx.theme.muted('  Select with /model <#|id|name>. /models all includes hidden models.\n')
          );
          return { handled: true };
        }
        await selectModel(rawArg);
        return { handled: true };
      }
      case 'policy': {
        if (!rawArg) {
          ctx.stdout.write(
            `  Current policy: ${ctx.theme.mint(state.policy)} ${ctx.theme.muted(
              `— ${policyDescription(state.policy)}`
            )}\n`
          );
          for (const policy of PERMISSION_POLICIES) {
            const marker = policy === state.policy ? ctx.theme.mint('●') : ' ';
            ctx.stdout.write(
              `  ${marker} ${policy} ${ctx.theme.muted(`— ${policyDescription(policy)}`)}\n`
            );
          }
          ctx.stdout.write(ctx.theme.muted(`  Set with /policy <${formatPolicyList()}>.\n`));
          return { handled: true };
        }
        const policy = validatePolicyFlag(rawArg);
        if (!policy) return { handled: true };
        state.policy = policy;
        if (state.conversationId) {
          await ctx.api.patchConversation(state.conversationId, { permissionPolicy: policy });
        }
        syncSelection();
        ctx.stdout.write(
          `  Permission policy set to ${ctx.theme.mint(policy)} ${ctx.theme.muted(
            `— ${policyDescription(policy)}`
          )}.\n`
        );
        return { handled: true };
      }
      case 'thinking': {
        if (!rawArg) {
          const supported = state.selectedModel.thinkingLevels;
          ctx.stdout.write(
            `  Current thinking: ${ctx.theme.mint(state.thinking ?? 'model default')}\n`
          );
          ctx.stdout.write(
            `  Supported by ${state.selectedModel.displayName}: ${supported?.length ? supported.join(', ') : 'all / not advertised'}\n`
          );
          ctx.stdout.write(
            `  Available levels: ${THINKING_LEVELS.join(', ')}\n`
          );
          ctx.stdout.write(ctx.theme.muted('  Set with /thinking <level>.\n'));
          return { handled: true };
        }
        const level = validateThinkingFlag(rawArg);
        if (!level) return { handled: true };
        const supported = state.selectedModel.thinkingLevels;
        state.thinking = level;
        if (state.conversationId) {
          await ctx.api.patchConversation(state.conversationId, { thinkingLevel: level });
        }
        syncSelection();
        chat.setThinkingLevelLive(level);
        ctx.stdout.write(`  Thinking level set to ${ctx.theme.mint(level)}.\n`);
        if (supported?.length && !supported.includes(level)) {
          ctx.stdout.write(
            ctx.theme.warning(
              `  Note: ${state.selectedModel.displayName} advertises: ${supported.join(', ')}.\n`
            )
          );
        }
        return { handled: true };
      }
      case 'title': {
        if (!rawArg) {
          ctx.stdout.write(`  Title: ${state.title || '(untitled)'}\n`);
          return { handled: true };
        }
        if (state.conversationId) {
          const updated = await ctx.api.patchConversation(state.conversationId, { title: rawArg });
          state.title = updated.title;
        } else {
          state.title = rawArg;
        }
        ctx.stdout.write(`  Title set to "${state.title}".\n`);
        return { handled: true };
      }
      case 'info': {
        const runtime = state.chat.currentRuntimeState ?? state.runtimeState;
        const usage = state.chat.currentContextUsage ?? state.contextUsage;
        const entries: Array<[string, string]> = [
          ['Server', ctx.serverUrl],
          ['User', `${state.user.username} (${state.user.role}) · ${state.user.email}`],
          [
            'Conversation',
            state.conversationId
              ? `${state.conversationId} · "${state.title}"`
              : 'new chat (not created yet)',
          ],
          ['Model', `${state.modelName} (${state.selectedModelId})`],
          ['Policy', state.policy],
          ['Thinking', state.thinking ?? 'model default'],
        ];
        if (runtime) {
          entries.push(['Runtime', `${runtime.status} · container ${runtime.containerStatus}`]);
          if (runtime.modes) {
            entries.push([
              'Mode',
              `${runtime.modes.currentModeId} ${ctx.theme.muted(
                `(${runtime.modes.availableModes.map((m) => m.id).join(', ')})`
              )}`,
            ]);
          }
          if (runtime.availableCommands?.length) {
            entries.push([
              'Commands',
              runtime.availableCommands.map((c) => `/${c.name}`).join(', '),
            ]);
          }
        }
        if (usage) {
          entries.push([
            'Context',
            `${usage.usedTokens.toLocaleString()} / ${usage.contextWindowTokens.toLocaleString()} tokens (${usage.usedPercent.toFixed(1)}%) · ${usage.source}`,
          ]);
        }
        ctx.stdout.write(formatKeyValues(entries, ctx.theme) + '\n');
        return { handled: true };
      }
      case 'compact': {
        if (!state.conversationId) {
          ctx.stdout.write(ctx.theme.muted('  No active conversation to compact.\n'));
          return { handled: true };
        }
        const result = await ctx.api.compactConversation(state.conversationId);
        state.contextUsage = result.usage;
        ctx.stdout.write(
          `  Compacted context: ${result.usage.usedTokens.toLocaleString()} / ${result.usage.contextWindowTokens.toLocaleString()} tokens (${result.usage.usedPercent.toFixed(1)}%).\n`
        );
        return { handled: true };
      }
      case 'end': {
        if (!state.conversationId) {
          ctx.stdout.write(ctx.theme.muted('  No active conversation.\n'));
          return { handled: true };
        }
        const conv = await ctx.api.endConversation(state.conversationId);
        ctx.stdout.write(
          `  Ended chat session for ${conv.id} (container: ${conv.containerStatus}). History is preserved.\n`
        );
        return { handled: true };
      }
      case 'delete': {
        await deleteConversation(rawArg || undefined);
        return { handled: true };
      }
      case 'cancel':
      case 'stop': {
        if (!turnActive) {
          ctx.stdout.write(ctx.theme.muted('  No reply is streaming.\n'));
        } else if (!chat.cancel()) {
          ctx.stdout.write(ctx.theme.muted('  No reply is streaming.\n'));
        }
        return { handled: true };
      }
    }
    return { handled: false };
  };

  const sendUserInput = async (input: string): Promise<void> => {
    try {
      if (!state.conversationId) {
        const created = await ctx.api.createConversation({
          ...(state.title && state.title !== 'New chat' ? { title: state.title } : {}),
          modelEntryId: state.selectedModelId,
          permissionPolicy: state.policy,
          thinkingLevel: state.thinking,
        });
        state.conversationId = created.id;
        state.title = created.title;
        state.contextUsage = null;
        state.runtimeState = null;
        chat.setConversation(created.id, {
          modelEntryId: state.selectedModelId,
          permissionPolicy: state.policy,
          thinkingLevel: state.thinking,
        });
        ctx.stdout.write(
          ctx.theme.muted(`  conversation ${created.id} · "${created.title}"\n`)
        );
      }
      turnActive = true;
      await chat.sendPrompt(input, {
        modelEntryId: state.selectedModelId,
        permissionPolicy: state.policy,
        thinkingLevel: state.thinking,
        modelName: state.modelName,
      });
    } catch (err) {
      if (err instanceof CliError) {
        ctx.stdout.write(`  ${ctx.theme.danger('Error:')} ${err.message}\n`);
      } else {
        ctx.stdout.write(
          `  ${ctx.theme.danger('Error:')} ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    } finally {
      turnActive = false;
    }
  };

  try {
    await chat.start();
    printBanner();
    if (detail) {
      ctx.stdout.write(ctx.theme.muted('  Recent messages:\n'));
      printRecentHistory(ctx, detail.messages, 10);
      ctx.stdout.write('\n');
    }

    while (!shuttingDown) {
      const line = await askLine('you › ');
      if (line === null) break;
      const input = line.trim();
      if (!input) continue;
      if (input.startsWith('/')) {
        const result = await handleSlash(input);
        if (result.quit) break;
        if (result.handled) continue;
      }
      await sendUserInput(input);
    }

    if (state.conversationId) {
      ctx.stdout.write(
        ctx.theme.muted(`\nResume anytime with: ensemble chat ${state.conversationId}\n`)
      );
    }
    return EXIT.OK;
  } finally {
    try {
      rl.close();
    } catch {
      // ignore
    }
    chat.dispose();
    await ws.close();
  }
}
