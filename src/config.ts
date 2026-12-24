import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PermissionPolicy, ThinkingLevel, UserPublic } from './types.js';
import { isPermissionPolicy, isThinkingLevel } from './types.js';
import { CliError, UsageError } from './errors.js';

export type ColorMode = 'auto' | 'always' | 'never';

export interface CliConfig {
  serverUrl?: string;
  defaultModelId?: string;
  defaultPermissionPolicy?: PermissionPolicy;
  defaultThinkingLevel?: ThinkingLevel;
  color?: ColorMode;
}

export interface StoredSession {
  cookie: string;
  username?: string;
  email?: string;
  userId?: string;
  role?: string;
  updatedAt: number;
}

export interface CredentialsFile {
  sessions: Record<string, StoredSession>;
}

export const DEFAULT_SERVER_URL = 'http://localhost:3001';

export function getConfigDir(): string {
  const override = process.env.ENSEMBLE_CONFIG_DIR?.trim();
  if (override) return resolve(override);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? resolve(xdg) : join(homedir(), '.config');
  return join(base, 'ensemble');
}

export function getConfigPath(): string {
  return join(getConfigDir(), 'config.json');
}

export function getCredentialsPath(): string {
  return join(getConfigDir(), 'credentials.json');
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const st = statSync(dir);
    if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  } catch {
    // best effort
  }
}

function writePrivateJson(path: string, value: unknown): void {
  ensurePrivateDir(getConfigDir());
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort
  }
}

function readJsonFile<T>(path: string, fallback: T, label: string): T {
  if (!existsSync(path)) return fallback;
  try {
    if ((statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  } catch {
    // best effort
  }
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new CliError(
      `Could not read ${label} at ${path}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new CliError(
      `Could not parse ${label} at ${path}. Fix or remove the file and try again.`
    );
  }
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new UsageError('Server URL cannot be empty.');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UsageError(`Invalid server URL: "${raw}". Expected something like http://localhost:3001.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError(`Unsupported server URL protocol "${url.protocol}". Use http:// or https://.`);
  }
  if (!url.hostname) {
    throw new UsageError(`Invalid server URL: "${raw}".`);
  }
  if (url.search || url.hash) {
    throw new UsageError('Server URL must not include a query string or hash.');
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname === '/') pathname = '';
  return `${url.protocol}//${url.host}${pathname}`;
}

function validateConfig(raw: unknown): CliConfig {
  if (!raw || typeof raw !== 'object') return {};
  const input = raw as Record<string, unknown>;
  const config: CliConfig = {};
  if (typeof input.serverUrl === 'string' && input.serverUrl.trim()) {
    try {
      config.serverUrl = normalizeServerUrl(input.serverUrl);
    } catch {
      // keep invalid value out of loaded config; command can overwrite it
    }
  }
  if (typeof input.defaultModelId === 'string' && input.defaultModelId.trim()) {
    config.defaultModelId = input.defaultModelId.trim();
  }
  if (isPermissionPolicy(input.defaultPermissionPolicy)) {
    config.defaultPermissionPolicy = input.defaultPermissionPolicy;
  }
  if (isThinkingLevel(input.defaultThinkingLevel)) {
    config.defaultThinkingLevel = input.defaultThinkingLevel;
  }
  if (input.color === 'auto' || input.color === 'always' || input.color === 'never') {
    config.color = input.color;
  }
  return config;
}

export function loadConfig(): CliConfig {
  const raw = readJsonFile<unknown>(getConfigPath(), {}, 'config file');
  return validateConfig(raw);
}

export function saveConfig(config: CliConfig): void {
  const clean: CliConfig = {};
  if (config.serverUrl) clean.serverUrl = normalizeServerUrl(config.serverUrl);
  if (config.defaultModelId) clean.defaultModelId = config.defaultModelId.trim();
  if (config.defaultPermissionPolicy) clean.defaultPermissionPolicy = config.defaultPermissionPolicy;
  if (config.defaultThinkingLevel) clean.defaultThinkingLevel = config.defaultThinkingLevel;
  if (config.color) clean.color = config.color;
  writePrivateJson(getConfigPath(), clean);
}

export function loadCredentials(): CredentialsFile {
  const raw = readJsonFile<unknown>(getCredentialsPath(), { sessions: {} }, 'credentials file');
  if (!raw || typeof raw !== 'object') return { sessions: {} };
  const sessionsRaw = (raw as { sessions?: unknown }).sessions;
  const sessions: Record<string, StoredSession> = {};
  if (sessionsRaw && typeof sessionsRaw === 'object') {
    for (const [server, value] of Object.entries(sessionsRaw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const item = value as Record<string, unknown>;
      if (typeof item.cookie !== 'string' || !item.cookie) continue;
      let normalized = server;
      try {
        normalized = normalizeServerUrl(server);
      } catch {
        // keep key as-is
      }
      sessions[normalized] = {
        cookie: item.cookie,
        username: typeof item.username === 'string' ? item.username : undefined,
        email: typeof item.email === 'string' ? item.email : undefined,
        userId: typeof item.userId === 'string' ? item.userId : undefined,
        role: typeof item.role === 'string' ? item.role : undefined,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
      };
    }
  }
  return { sessions };
}

export function saveCredentials(creds: CredentialsFile): void {
  writePrivateJson(getCredentialsPath(), creds);
}

export function storeSession(
  serverUrl: string,
  cookie: string,
  user?: UserPublic | null
): StoredSession {
  const server = normalizeServerUrl(serverUrl);
  const creds = loadCredentials();
  const session: StoredSession = {
    cookie: cookie.trim(),
    username: user?.username,
    email: user?.email,
    userId: user?.id,
    role: user?.role,
    updatedAt: Date.now(),
  };
  creds.sessions[server] = session;
  saveCredentials(creds);
  return session;
}

export function updateStoredUser(serverUrl: string, user: UserPublic): void {
  const server = normalizeServerUrl(serverUrl);
  const creds = loadCredentials();
  const existing = creds.sessions[server];
  if (!existing) return;
  creds.sessions[server] = {
    ...existing,
    username: user.username,
    email: user.email,
    userId: user.id,
    role: user.role,
    updatedAt: existing.updatedAt,
  };
  saveCredentials(creds);
}

export function removeSession(serverUrl: string): boolean {
  const server = normalizeServerUrl(serverUrl);
  const creds = loadCredentials();
  if (!creds.sessions[server]) return false;
  delete creds.sessions[server];
  saveCredentials(creds);
  return true;
}

export function getStoredSession(serverUrl: string): StoredSession | null {
  const server = normalizeServerUrl(serverUrl);
  const creds = loadCredentials();
  return creds.sessions[server] ?? null;
}

export function normalizeCookieInput(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (value.includes('=')) {
    // Already a cookie pair/header. Keep only the session cookie if a full header was supplied.
    const match = value.match(/(?:^|;\s*)(ensemble_session=[^;]+)/);
    return match ? match[1] : value;
  }
  return `ensemble_session=${value}`;
}

export type ServerSource = 'flag' | 'env' | 'config' | 'default';

export function resolveServerUrl(flagValue: string | undefined, config: CliConfig): {
  url: string;
  source: ServerSource;
} {
  if (flagValue && flagValue.trim()) {
    return { url: normalizeServerUrl(flagValue), source: 'flag' };
  }
  const env = process.env.ENSEMBLE_SERVER?.trim();
  if (env) return { url: normalizeServerUrl(env), source: 'env' };
  if (config.serverUrl) return { url: config.serverUrl, source: 'config' };
  return { url: DEFAULT_SERVER_URL, source: 'default' };
}

export function resolveCookieHeader(serverUrl: string): string | null {
  const envCookie = process.env.ENSEMBLE_COOKIE?.trim();
  if (envCookie) return envCookie;
  const envSession = process.env.ENSEMBLE_SESSION?.trim();
  if (envSession) return normalizeCookieInput(envSession);
  const session = getStoredSession(serverUrl);
  return session?.cookie ?? null;
}

export function persistServerUrl(config: CliConfig, serverUrl: string): void {
  config.serverUrl = normalizeServerUrl(serverUrl);
}

export function configFileMode(path: string): number | null {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return null;
  }
}

export function resolveColorMode(options: {
  noColor?: boolean;
  color?: boolean;
  config: CliConfig;
}): ColorMode {
  if (options.noColor) return 'never';
  if (options.color) return 'always';
  if (options.config.color) return options.config.color;
  return 'auto';
}

export const CONFIG_KEYS = [
  'serverUrl',
  'defaultModelId',
  'defaultPermissionPolicy',
  'defaultThinkingLevel',
  'color',
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const CONFIG_KEY_ALIASES: Record<string, ConfigKey> = {
  server: 'serverUrl',
  serverurl: 'serverUrl',
  url: 'serverUrl',
  model: 'defaultModelId',
  'default-model': 'defaultModelId',
  'default-model-id': 'defaultModelId',
  defaultmodelid: 'defaultModelId',
  policy: 'defaultPermissionPolicy',
  'permission-policy': 'defaultPermissionPolicy',
  'default-policy': 'defaultPermissionPolicy',
  defaultpermissionpolicy: 'defaultPermissionPolicy',
  thinking: 'defaultThinkingLevel',
  'thinking-level': 'defaultThinkingLevel',
  'default-thinking': 'defaultThinkingLevel',
  defaultthinkinglevel: 'defaultThinkingLevel',
  colour: 'color',
};

export function canonicalConfigKey(raw: string): ConfigKey {
  const key = raw.trim();
  if ((CONFIG_KEYS as readonly string[]).includes(key)) return key as ConfigKey;
  const alias = CONFIG_KEY_ALIASES[key.toLowerCase()];
  if (alias) return alias;
  throw new UsageError(
    `Unknown config key "${raw}". Valid keys: ${CONFIG_KEYS.join(', ')}.`
  );
}

export function validateConfigValue(key: ConfigKey, value: string): string {
  switch (key) {
    case 'serverUrl':
      return normalizeServerUrl(value);
    case 'defaultModelId': {
      const trimmed = value.trim();
      if (!trimmed) throw new UsageError('defaultModelId cannot be empty.');
      return trimmed;
    }
    case 'defaultPermissionPolicy':
      if (!isPermissionPolicy(value)) {
        throw new UsageError(
          `Invalid permission policy "${value}". Use one of: ask, auto-read, auto-all.`
        );
      }
      return value;
    case 'defaultThinkingLevel':
      if (!isThinkingLevel(value)) {
        throw new UsageError(
          `Invalid thinking level "${value}". Use one of: off, minimal, low, medium, high, xhigh, max.`
        );
      }
      return value;
    case 'color':
      if (value !== 'auto' && value !== 'always' && value !== 'never') {
        throw new UsageError(`Invalid color mode "${value}". Use one of: auto, always, never.`);
      }
      return value;
  }
}

export function extractSessionCookie(setCookieHeaders: string[]): string | null {
  for (const raw of setCookieHeaders) {
    const pair = raw.split(';')[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (name !== 'ensemble_session') continue;
    const value = pair.slice(eq + 1).trim();
    if (value) return `${name}=${value}`;
  }
  return null;
}

export function getSetCookieHeaders(headers: Headers): string[] {
  const maybe = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof maybe.getSetCookie === 'function') return maybe.getSetCookie();
  const single = headers.get('set-cookie');
  if (!single) return [];
  if (single.includes('ensemble_session=')) {
    return single.split(/,(?=\s*[A-Za-z0-9_-]+=)/).map((part) => part.trim());
  }
  return [single];
}
