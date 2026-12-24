import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { getConfigDir } from '../config.js';
import type { DeviceApprovalMode, DeviceCapability } from './protocol.js';

export const DEFAULT_COMMAND_ALLOWLIST = [
  'ls',
  'cat',
  'pwd',
  'echo',
  'git',
  'flutter',
  'dart',
  'npm',
  'node',
  'python',
  'python3',
  'pip',
  'cargo',
  'go',
  'gradle',
  './gradlew',
  'adb',
  'make',
  'cmake',
  'dotnet',
];

export interface DeviceSettings {
  deviceId: string;
  name: string;
  enabled: boolean;
  capabilities: Record<DeviceCapability, boolean>;
  approvalMode: DeviceApprovalMode;
  workingDir: string;
  commandAllowlist: string[];
  updatedAt: number;
}

export interface DeviceActivityEntry {
  id: string;
  timestamp: number;
  deviceId: string;
  conversationId: string;
  tool: string;
  argsSummary: string;
  decision: 'auto' | 'allow_once' | 'allow_chat' | 'denied' | 'full_trust';
  status: 'running' | 'ok' | 'error' | 'denied' | 'cancelled';
  durationMs?: number;
  error?: string;
}

export function getDeviceSettingsPath(): string {
  return join(getConfigDir(), 'device.json');
}

export function getDeviceActivityPath(): string {
  return join(getConfigDir(), 'device-activity.json');
}

function ensureDir(): void {
  mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
  try {
    if ((statSync(getConfigDir()).mode & 0o777) !== 0o700) chmodSync(getConfigDir(), 0o700);
  } catch {
    // best effort
  }
}

function writePrivateJson(path: string, value: unknown): void {
  ensureDir();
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

export function createDefaultDeviceSettings(): DeviceSettings {
  return {
    deviceId: randomUUID(),
    name: hostname() || 'Ensemble device',
    enabled: false,
    capabilities: {
      shell: true,
      files: true,
      screen: true,
      input: true,
      uiTree: false,
      apps: true,
      info: true,
    },
    approvalMode: 'confirm_risky',
    workingDir: homedir(),
    commandAllowlist: [...DEFAULT_COMMAND_ALLOWLIST],
    updatedAt: Date.now(),
  };
}

export function loadDeviceSettings(): DeviceSettings {
  const path = getDeviceSettingsPath();
  if (!existsSync(path)) {
    const defaults = createDefaultDeviceSettings();
    saveDeviceSettings(defaults);
    return defaults;
  }
  try {
    if ((statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  } catch {
    // best effort
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DeviceSettings>;
    const defaults = createDefaultDeviceSettings();
    const caps = defaults.capabilities;
    const rawCaps = raw.capabilities && typeof raw.capabilities === 'object'
      ? (raw.capabilities as Partial<Record<DeviceCapability, unknown>>)
      : {};
    for (const key of Object.keys(caps) as DeviceCapability[]) {
      if (typeof rawCaps[key] === 'boolean') caps[key] = rawCaps[key] as boolean;
    }
    return {
      deviceId: typeof raw.deviceId === 'string' && raw.deviceId.trim() ? raw.deviceId.trim() : defaults.deviceId,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : defaults.name,
      enabled: Boolean(raw.enabled),
      capabilities: caps,
      approvalMode:
        raw.approvalMode === 'approve_all' || raw.approvalMode === 'full_trust' || raw.approvalMode === 'confirm_risky'
          ? raw.approvalMode
          : defaults.approvalMode,
      workingDir:
        typeof raw.workingDir === 'string' && raw.workingDir.trim()
          ? raw.workingDir
          : defaults.workingDir,
      commandAllowlist: Array.isArray(raw.commandAllowlist)
        ? raw.commandAllowlist.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : defaults.commandAllowlist,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  } catch {
    const defaults = createDefaultDeviceSettings();
    saveDeviceSettings(defaults);
    return defaults;
  }
}

export function saveDeviceSettings(settings: DeviceSettings): DeviceSettings {
  const next: DeviceSettings = { ...settings, updatedAt: Date.now() };
  writePrivateJson(getDeviceSettingsPath(), next);
  return next;
}

export function loadDeviceActivity(): DeviceActivityEntry[] {
  const path = getDeviceActivityPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is DeviceActivityEntry =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as DeviceActivityEntry).id === 'string' &&
        typeof (entry as DeviceActivityEntry).tool === 'string'
    );
  } catch {
    return [];
  }
}

export function saveDeviceActivity(entries: DeviceActivityEntry[]): void {
  writePrivateJson(getDeviceActivityPath(), entries.slice(0, 500));
}
