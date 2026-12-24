import {
  getStoredSession,
  loadConfig,
  loadCredentials,
  resolveColorMode,
  resolveCookieHeader,
  resolveServerUrl,
  updateStoredUser,
  type CliConfig,
  type ColorMode,
  type CredentialsFile,
  type ServerSource,
  type StoredSession,
} from './config.js';
import { EnsembleApi } from './api.js';
import { createTheme, defaultModelSelection, resolveModelRef, shouldUseColor, type Theme } from './format.js';
import { AuthError, UsageError } from './errors.js';
import type { ParsedFlags } from './args.js';
import type { TerminalIo } from './io.js';
import { defaultTerminalIo } from './io.js';
import type { PermissionPolicy, ThinkingLevel, UserModelOption } from './types.js';
import { isPermissionPolicy, isThinkingLevel, PERMISSION_POLICIES, THINKING_LEVELS } from './types.js';
import type { PermissionMode } from './permissions.js';

export interface CliContext {
  serverUrl: string;
  serverSource: ServerSource;
  config: CliConfig;
  credentials: CredentialsFile;
  storedSession: StoredSession | null;
  cookieHeader: string | null;
  api: EnsembleApi;
  theme: Theme;
  color: boolean;
  colorMode: ColorMode;
  json: boolean;
  quiet: boolean;
  verbose: boolean;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  stdinIsTTY: boolean;
}

export function createContext(
  flags: ParsedFlags,
  io: TerminalIo = defaultTerminalIo(),
  options: { fetchImpl?: typeof fetch; argvRaw?: string[] } = {}
): CliContext {
  const config = loadConfig();
  const credentials = loadCredentials();
  const serverFlag = typeof flags.server === 'string' ? flags.server : undefined;
  const { url: serverUrl, source: serverSource } = resolveServerUrl(serverFlag, config);
  const cookieHeader = resolveCookieHeader(serverUrl);
  const colorMode = resolveColorMode({
    noColor: Boolean(flags['no-color']),
    color: Boolean(flags.color),
    config,
  });
  const color = shouldUseColor(
    colorMode,
    Boolean(io.stdout.isTTY || io.stderr.isTTY)
  );
  const api = new EnsembleApi({
    serverUrl,
    cookieHeader,
    fetchImpl: options.fetchImpl,
  });
  return {
    serverUrl,
    serverSource,
    config,
    credentials,
    storedSession: getStoredSession(serverUrl),
    cookieHeader,
    api,
    theme: createTheme(color),
    color,
    colorMode,
    json: Boolean(flags.json),
    quiet: Boolean(flags.quiet),
    verbose: Boolean(flags.verbose),
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    stdoutIsTTY: Boolean(io.stdout.isTTY),
    stderrIsTTY: Boolean(io.stderr.isTTY),
    stdinIsTTY: Boolean(io.stdin.isTTY),
  };
}

export function requireCookie(ctx: CliContext): string {
  const cookie = ctx.api.getCookieHeader();
  if (!cookie) {
    throw new AuthError(
      `Not signed in to ${ctx.serverUrl}. Run "ensemble login" or "ensemble register" first.`
    );
  }
  return cookie;
}

export async function fetchCurrentUser(ctx: CliContext): Promise<{
  user: NonNullable<Awaited<ReturnType<EnsembleApi['authStatus']>>['user']>;
  status: Awaited<ReturnType<EnsembleApi['authStatus']>>;
}> {
  requireCookie(ctx);
  const status = await ctx.api.authStatus();
  if (!status.user) {
    throw new AuthError(
      `Your saved session for ${ctx.serverUrl} is no longer valid. Run "ensemble login" to sign in again.`
    );
  }
  updateStoredUser(ctx.serverUrl, status.user);
  return { user: status.user, status };
}

export function validatePolicyFlag(value: string | undefined): PermissionPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isPermissionPolicy(value)) {
    throw new UsageError(
      `Invalid permission policy "${value}". Use one of: ${PERMISSION_POLICIES.join(', ')}.`
    );
  }
  return value;
}

export function validateThinkingFlag(value: string | undefined): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (!isThinkingLevel(value)) {
    throw new UsageError(
      `Invalid thinking level "${value}". Use one of: ${THINKING_LEVELS.join(', ')}.`
    );
  }
  return value;
}

export function resolvePolicy(
  flags: ParsedFlags,
  config: CliConfig,
  fallback?: PermissionPolicy
): PermissionPolicy {
  const flag = validatePolicyFlag(typeof flags.policy === 'string' ? flags.policy : undefined);
  return flag ?? fallback ?? config.defaultPermissionPolicy ?? 'ask';
}

export function resolveThinking(
  flags: ParsedFlags,
  config: CliConfig,
  options: { fallback?: ThinkingLevel | null; model?: UserModelOption | null } = {}
): ThinkingLevel | null {
  const flag = validateThinkingFlag(typeof flags.thinking === 'string' ? flags.thinking : undefined);
  if (flag) return flag;
  if (options.fallback !== undefined && options.fallback !== null) return options.fallback;
  if (config.defaultThinkingLevel) return config.defaultThinkingLevel;
  return options.model?.defaultThinkingLevel ?? null;
}

export function resolveOnPermission(
  flags: ParsedFlags,
  options: { json: boolean; stdinIsTTY: boolean }
): PermissionMode {
  const raw = typeof flags['on-permission'] === 'string' ? flags['on-permission'].trim().toLowerCase() : undefined;
  if (raw !== undefined) {
    if (raw !== 'prompt' && raw !== 'allow' && raw !== 'deny') {
      throw new UsageError(
        `Invalid --on-permission value "${raw}". Use prompt, allow, or deny.`
      );
    }
    if (raw === 'prompt' && !options.stdinIsTTY) {
      throw new UsageError('--on-permission prompt requires an interactive terminal (stdin is not a TTY).');
    }
    return raw;
  }
  if (options.json || !options.stdinIsTTY) return 'deny';
  return 'prompt';
}

export function selectNewModel(
  models: UserModelOption[],
  flags: ParsedFlags,
  config: CliConfig
): UserModelOption {
  const modelFlag = typeof flags.model === 'string' ? flags.model : undefined;
  const agentFlag = typeof flags.agent === 'string' ? flags.agent : undefined;
  if (modelFlag && agentFlag) {
    throw new UsageError('Use either --model or --agent, not both.');
  }
  if (agentFlag) return resolveModelRef(models, agentFlag, { agentOnly: true });
  if (modelFlag) return resolveModelRef(models, modelFlag);
  if (config.defaultModelId) {
    return resolveModelRef(models, config.defaultModelId);
  }
  return defaultModelSelection(models);
}

export function selectExistingModel(
  models: UserModelOption[],
  existingModelId: string,
  flags: ParsedFlags
): { model: UserModelOption | null; modelId: string; modelName: string; overridden: boolean } {
  const modelFlag = typeof flags.model === 'string' ? flags.model : undefined;
  const agentFlag = typeof flags.agent === 'string' ? flags.agent : undefined;
  if (modelFlag && agentFlag) {
    throw new UsageError('Use either --model or --agent, not both.');
  }
  if (agentFlag) {
    const model = resolveModelRef(models, agentFlag, { agentOnly: true });
    return { model, modelId: model.id, modelName: model.displayName, overridden: true };
  }
  if (modelFlag) {
    const model = resolveModelRef(models, modelFlag);
    return { model, modelId: model.id, modelName: model.displayName, overridden: true };
  }
  const found =
    models.find((m) => m.id === existingModelId || m.agentId === existingModelId) ?? null;
  return {
    model: found,
    modelId: found?.id ?? existingModelId,
    modelName: found?.displayName ?? existingModelId,
    overridden: false,
  };
}

export function findModelById(
  models: UserModelOption[],
  id: string
): UserModelOption | null {
  return models.find((m) => m.id === id || m.agentId === id) ?? null;
}

export function writeJson(stream: NodeJS.WriteStream, value: unknown): void {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function ensureNoArgs(args: string[], command: string): void {
  if (args.length > 0) {
    throw new UsageError(`Unexpected argument "${args[0]}" for "ensemble ${command}".`);
  }
}
