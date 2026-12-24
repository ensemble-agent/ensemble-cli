import type { CliContext } from '../context.js';
import { writeJson } from '../context.js';
import type { ParsedFlags } from '../args.js';
import {
  CONFIG_KEYS,
  canonicalConfigKey,
  configFileMode,
  getConfigPath,
  getCredentialsPath,
  loadCredentials,
  saveConfig,
  validateConfigValue,
  type ConfigKey,
} from '../config.js';
import { EXIT, UsageError } from '../errors.js';
import { formatKeyValues } from '../format.js';

function effectiveConfigValue(ctx: CliContext, key: ConfigKey): string {
  switch (key) {
    case 'serverUrl':
      return ctx.serverUrl;
    case 'defaultModelId':
      return ctx.config.defaultModelId ?? '';
    case 'defaultPermissionPolicy':
      return ctx.config.defaultPermissionPolicy ?? 'ask';
    case 'defaultThinkingLevel':
      return ctx.config.defaultThinkingLevel ?? '';
    case 'color':
      return ctx.config.color ?? 'auto';
  }
}

export function runConfigShow(ctx: CliContext, args: string[]): number {
  if (args.length > 0) {
    throw new UsageError(
      `Unknown config action "${args[0]}". Try: ensemble config [get|set|unset|path].`
    );
  }
  const creds = loadCredentials();
  const stored = creds.sessions[ctx.serverUrl];
  let sessionLabel = 'not signed in';
  if (ctx.api.getCookieHeader()) {
    if (stored?.username) sessionLabel = `signed in as ${stored.username}${stored.role ? ` (${stored.role})` : ''}`;
    else if (process.env.ENSEMBLE_COOKIE || process.env.ENSEMBLE_SESSION) sessionLabel = 'provided via environment';
    else sessionLabel = 'signed in';
  }
  if (ctx.json) {
    writeJson(ctx.stdout, {
      configPath: getConfigPath(),
      credentialsPath: getCredentialsPath(),
      serverUrl: ctx.serverUrl,
      serverSource: ctx.serverSource,
      session: {
        signedIn: Boolean(ctx.api.getCookieHeader()),
        username: stored?.username ?? null,
        role: stored?.role ?? null,
      },
      defaultModelId: ctx.config.defaultModelId ?? null,
      defaultPermissionPolicy: ctx.config.defaultPermissionPolicy ?? null,
      defaultThinkingLevel: ctx.config.defaultThinkingLevel ?? null,
      color: ctx.config.color ?? null,
    });
    return EXIT.OK;
  }
  const credMode = configFileMode(getCredentialsPath());
  const credModeText =
    credMode === null ? '(not created yet)' : `mode ${credMode.toString(8).padStart(4, '0')}`;
  ctx.stdout.write(
    formatKeyValues(
      [
        ['Config file', getConfigPath()],
        ['Credentials', `${getCredentialsPath()} ${ctx.theme.muted(credModeText)}`],
        ['Server', `${ctx.serverUrl} ${ctx.theme.muted(`(${ctx.serverSource})`)}`],
        ['Session', sessionLabel],
        ['Default model', ctx.config.defaultModelId ?? ctx.theme.muted('(not set — first available)')],
        ['Permission', ctx.config.defaultPermissionPolicy ?? `${ctx.theme.muted('ask (default)')}`],
        ['Thinking', ctx.config.defaultThinkingLevel ?? ctx.theme.muted('(model default)')],
        ['Color', ctx.config.color ?? 'auto'],
      ],
      ctx.theme
    ) + '\n'
  );
  return EXIT.OK;
}

export function runConfigGet(ctx: CliContext, args: string[]): number {
  if (args.length !== 1) throw new UsageError('Usage: ensemble config get <key>');
  const key = canonicalConfigKey(args[0]);
  const value = effectiveConfigValue(ctx, key);
  if (ctx.json) writeJson(ctx.stdout, { key, value });
  else ctx.stdout.write(`${value}\n`);
  return EXIT.OK;
}

export function runConfigSet(ctx: CliContext, args: string[]): number {
  if (args.length !== 2) {
    throw new UsageError(
      `Usage: ensemble config set <key> <value>\nValid keys: ${CONFIG_KEYS.join(', ')}`
    );
  }
  const key = canonicalConfigKey(args[0]);
  const value = validateConfigValue(key, args[1]);
  const next = { ...ctx.config };
  switch (key) {
    case 'serverUrl':
      next.serverUrl = value;
      break;
    case 'defaultModelId':
      next.defaultModelId = value;
      break;
    case 'defaultPermissionPolicy':
      next.defaultPermissionPolicy = value as NonNullable<typeof next.defaultPermissionPolicy>;
      break;
    case 'defaultThinkingLevel':
      next.defaultThinkingLevel = value as NonNullable<typeof next.defaultThinkingLevel>;
      break;
    case 'color':
      next.color = value as NonNullable<typeof next.color>;
      break;
  }
  saveConfig(next);
  if (ctx.json) writeJson(ctx.stdout, { key, value });
  else ctx.stdout.write(`Set ${key} = ${value}.\n`);
  return EXIT.OK;
}

export function runConfigUnset(ctx: CliContext, args: string[]): number {
  if (args.length !== 1) throw new UsageError('Usage: ensemble config unset <key>');
  const key = canonicalConfigKey(args[0]);
  const next = { ...ctx.config };
  delete next[key];
  saveConfig(next);
  if (ctx.json) writeJson(ctx.stdout, { key, unset: true });
  else ctx.stdout.write(`Unset ${key}.\n`);
  return EXIT.OK;
}

export function runConfigPath(ctx: CliContext, args: string[], flags: ParsedFlags): number {
  if (args.length > 0) throw new UsageError('Usage: ensemble config path [--credentials]');
  if (flags.credentials) {
    if (ctx.json) writeJson(ctx.stdout, { credentialsPath: getCredentialsPath() });
    else ctx.stdout.write(`${getCredentialsPath()}\n`);
    return EXIT.OK;
  }
  if (ctx.json) {
    writeJson(ctx.stdout, {
      configPath: getConfigPath(),
      credentialsPath: getCredentialsPath(),
    });
  } else {
    ctx.stdout.write(`${getConfigPath()}\n${getCredentialsPath()}\n`);
  }
  return EXIT.OK;
}
