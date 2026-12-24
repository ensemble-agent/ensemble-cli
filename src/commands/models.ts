import type { CliContext } from '../context.js';
import { requireCookie, writeJson } from '../context.js';
import type { ParsedFlags } from '../args.js';
import type { UserModelOption } from '../types.js';
import {
  filterModels,
  formatTable,
  formatThinkingLevels,
  formatKeyValues,
  modelKindLabel,
  modelProviderLabel,
  resolveModelRef,
  truncateText,
} from '../format.js';
import { saveConfig } from '../config.js';
import { EXIT, UsageError } from '../errors.js';

async function loadModels(ctx: CliContext, includeHidden: boolean): Promise<{
  models: UserModelOption[];
  hiddenIds: string[];
}> {
  requireCookie(ctx);
  const response = await ctx.api.models(includeHidden);
  const hiddenIds = new Set(response.hiddenIds ?? []);
  const models = (response.models ?? []).map((model) => ({
    ...model,
    isHidden: model.isHidden ?? hiddenIds.has(model.id),
  }));
  return { models, hiddenIds: Array.from(hiddenIds) };
}

export async function runModelsList(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (args.length > 0) {
    throw new UsageError(
      `Unexpected argument "${args[0]}" for "ensemble models". Use "ensemble models show ${args[0]}" to inspect a model.`
    );
  }
  if (flags.agents && flags.models) {
    throw new UsageError('Use either --agents or --models, not both.');
  }
  const includeHidden = Boolean(flags.all);
  const { models, hiddenIds } = await loadModels(ctx, includeHidden);
  let filtered = filterModels(models, {
    agentsOnly: Boolean(flags.agents),
    modelsOnly: Boolean(flags.models),
    provider: typeof flags.provider === 'string' ? flags.provider : undefined,
  });
  if (!includeHidden) filtered = filtered.filter((m) => !m.isHidden);

  if (ctx.json) {
    writeJson(ctx.stdout, filtered);
    return EXIT.OK;
  }
  if (filtered.length === 0) {
    const noun = flags.agents ? 'agents' : flags.models ? 'models' : 'models or agents';
    const hint =
      !includeHidden && hiddenIds.length > 0
        ? ' (some hidden entries exist; use --all to include them)'
        : '';
    ctx.stdout.write(ctx.theme.muted(`No ${noun} matched${hint}.\n`));
    return EXIT.OK;
  }

  const groups = new Map<string, UserModelOption[]>();
  for (const model of filtered) {
    const group = modelProviderLabel(model);
    const list = groups.get(group) ?? [];
    list.push(model);
    groups.set(group, list);
  }

  for (const [group, list] of groups) {
    ctx.stdout.write(`${ctx.theme.cyan(ctx.theme.bold(group))}\n`);
    const rows = list.map((model) => {
      const hidden = model.isHidden ? ` ${ctx.theme.warning('(hidden)')}` : '';
      const description = truncateText(model.description ?? '', 64) || ctx.theme.muted('-');
      return [
        model.id,
        `${model.displayName}${hidden}`,
        modelKindLabel(model),
        formatThinkingLevels(model.thinkingLevels),
        description,
      ];
    });
    ctx.stdout.write(
      formatTable(['ID', 'Name', 'Type', 'Thinking', 'Description'], rows, {
        indent: '  ',
        compact: true,
      }) + '\n'
    );
  }
  if (hiddenIds.length > 0 && !includeHidden) {
    ctx.stdout.write(
      ctx.theme.muted(`  ${hiddenIds.length} hidden model(s) omitted. Use --all to include them.\n`)
    );
  }
  return EXIT.OK;
}

export async function runModelsUse(ctx: CliContext, args: string[]): Promise<number> {
  if (args.length === 0) throw new UsageError('Usage: ensemble models use <id|name>');
  const query = args.join(' ').trim();
  const { models } = await loadModels(ctx, false);
  const model = resolveModelRef(models, query);
  saveConfig({ ...ctx.config, defaultModelId: model.id });
  if (ctx.json) {
    writeJson(ctx.stdout, model);
    return EXIT.OK;
  }
  ctx.stdout.write(
    `Default model set to ${ctx.theme.bold(model.displayName)} (${model.id}).\n`
  );
  return EXIT.OK;
}

export async function runModelsShow(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (args.length === 0) throw new UsageError('Usage: ensemble models show <id|name>');
  const query = args.join(' ').trim();
  const { models } = await loadModels(ctx, Boolean(flags.all));
  const model = resolveModelRef(models, query);
  if (ctx.json) {
    writeJson(ctx.stdout, model);
    return EXIT.OK;
  }
  const entries: Array<[string, string]> = [
    ['ID', model.id],
    ['Name', model.displayName],
    ['Type', modelKindLabel(model)],
    ['Provider', modelProviderLabel(model)],
    ['Description', model.description || '-'],
    [
      'Thinking',
      model.thinkingLevels?.length
        ? `${model.thinkingLevels.join(', ')}${model.defaultThinkingLevel ? ` ${ctx.theme.muted(`(default: ${model.defaultThinkingLevel})`)}` : ''}`
        : '-',
    ],
  ];
  if (model.contextWindowTokens) {
    entries.push(['Context', `${model.contextWindowTokens.toLocaleString()} tokens`]);
  }
  if (model.accessScope) entries.push(['Access', model.accessScope]);
  if (model.kind === 'agent') {
    if (model.agentId) entries.push(['Agent ID', model.agentId]);
    if (model.baseModelId) entries.push(['Base model', model.baseModelId]);
    entries.push(['Agent scope', model.isGlobalAgent ? 'global' : 'personal']);
  }
  if (model.isHidden) entries.push(['Hidden', 'yes']);
  if (model.availableCommands?.length) {
    entries.push(['Commands', model.availableCommands.map((c) => `/${c.name}`).join(', ')]);
  }
  ctx.stdout.write(formatKeyValues(entries, ctx.theme) + '\n');
  return EXIT.OK;
}

export async function runModelsCommands(ctx: CliContext, args: string[]): Promise<number> {
  if (args.length === 0) throw new UsageError('Usage: ensemble models commands <id|name>');
  const query = args.join(' ').trim();
  const { models } = await loadModels(ctx, false);
  const model = resolveModelRef(models, query);
  const commands = await ctx.api.modelCommands(model.id);
  if (ctx.json) {
    writeJson(ctx.stdout, commands);
    return EXIT.OK;
  }
  if (commands.length === 0) {
    ctx.stdout.write(ctx.theme.muted(`No slash commands advertised by ${model.displayName}.\n`));
    return EXIT.OK;
  }
  const rows = commands.map((cmd) => [
    `/${cmd.name}`,
    cmd.description || '-',
    cmd.inputHint || '',
  ]);
  ctx.stdout.write(
    formatTable(['Command', 'Description', 'Input'], rows, { indent: '  ', compact: true }) + '\n'
  );
  return EXIT.OK;
}
