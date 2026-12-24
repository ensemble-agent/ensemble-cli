import { isAbsolute, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { DeviceApprovalMode, DeviceToolRisk } from './protocol.js';
import type { DeviceSettings } from './settings.js';

export const DANGEROUS_SHELL_PATTERNS: RegExp[] = [
  /\bsudo\b/i,
  /\bsu\s/i,
  /\bdoas\b/i,
  /\brm\s+-(?:rf|fr)\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /:\(\)\s*\{/,
  /\|\s*(?:sh|bash)\b/i,
  /\bcurl\b[^|]*\|\s*(?:sh|bash)\b/i,
  /\bwget\b[^|]*\|\s*(?:sh|bash)\b/i,
  /\bchmod\s+-R\s+777\b/i,
  /\bchown\s+-R\b/i,
  />\s*\/dev\/sd[a-z]/i,
  /\bRemove-Item\s+-Recurse\b/i,
  /\bFormat-Volume\b/i,
  /\breg\s+delete\b/i,
  /\bdel\s+\/s\b/i,
  /\brd\s+\/s\b/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
];

export function expandHomePath(raw: string): string {
  if (raw === '~') return resolve(homedir());
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return resolve(homedir(), raw.slice(2));
  }
  return raw;
}

export function resolveScopedPath(raw: string, workingDir: string): string {
  const expanded = expandHomePath(raw);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(workingDir, expanded);
}

export function pathWithinWorkingDir(target: string, workingDir: string): boolean {
  const root = resolve(workingDir);
  const abs = resolve(target);
  const rel = relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function firstCommandToken(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/^(?:[A-Za-z0-9_./\\:-]+|"[^"]+"|'[^']+')/);
  const token = (match?.[0] ?? trimmed.split(/\s+/)[0]).replace(/^["']|["']$/g, '');
  return token.toLowerCase();
}

export function isDangerousShellCommand(command: string): boolean {
  return DANGEROUS_SHELL_PATTERNS.some((pattern) => pattern.test(command));
}

export function isAllowlistedCommand(command: string, allowlist: string[]): boolean {
  const token = firstCommandToken(command);
  if (!token) return false;
  const base = token.split(/[\\/]/).pop() ?? token;
  return allowlist.some((entry) => {
    const normalized = entry.trim().toLowerCase();
    if (!normalized) return false;
    if (normalized === token || normalized === base) return true;
    return normalized === `./${base}` || normalized === base;
  });
}

export interface ApprovalEvaluation {
  required: boolean;
  reason: string;
  risk: DeviceToolRisk;
  summary: string;
  details: string;
  grantKey: string;
}

function stringArg(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === 'string' ? (args[key] as string) : '';
}

function summarizeArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args).slice(0, 500);
  } catch {
    return '[unserializable args]';
  }
}

export function evaluateApproval(params: {
  settings: DeviceSettings;
  tool: string;
  args: Record<string, unknown>;
  workingDir: string;
  approvalMode?: DeviceApprovalMode;
  cell?: string;
}): ApprovalEvaluation {
  const { settings, tool, args, workingDir } = params;
  const mode = params.approvalMode ?? settings.approvalMode;
  const risk: DeviceToolRisk =
    tool === 'device_info' || tool === 'fs_list' || tool === 'fs_read' || tool === 'screen_capture'
      ? 'read'
      : tool === 'shell_exec' || tool === 'fs_delete' || tool === 'app_install'
        ? 'dangerous'
        : 'write';

  let summary = tool;
  let reason = '';
  let grantKey = tool;
  let required = false;

  if (tool === 'device_info') {
    return {
      required: false,
      reason: 'Device information is read-only',
      risk,
      summary: 'device_info',
      details: summarizeArgs(args),
      grantKey,
    };
  }

  if (mode === 'full_trust') {
    return {
      required: false,
      reason: 'Full trust mode',
      risk,
      summary: tool,
      details: summarizeArgs(args),
      grantKey,
    };
  }

  if (mode === 'approve_all') {
    required = true;
    reason = 'Approval mode is set to approve every action';
  } else {
    // confirm_risky
    if (tool === 'shell_exec') {
      const command = stringArg(args, 'command');
      const cwdRaw = stringArg(args, 'cwd');
      const cwd = cwdRaw ? resolveScopedPath(cwdRaw, workingDir) : resolve(workingDir);
      const dangerous = isDangerousShellCommand(command);
      const allowlisted = isAllowlistedCommand(command, settings.commandAllowlist);
      const inScope = pathWithinWorkingDir(cwd, workingDir);
      const token = firstCommandToken(command);
      summary = `shell_exec: ${command.replace(/\s+/g, ' ').slice(0, 120)}`;
      grantKey = `shell_exec:${token}`;
      if (!inScope) {
        required = true;
        reason = 'Working directory is outside the configured device scope';
      } else if (dangerous) {
        required = true;
        reason = 'Command matches a dangerous pattern';
      } else if (!allowlisted) {
        required = true;
        reason = 'Command is not on the device allowlist';
      }
    } else if (tool === 'fs_delete') {
      required = true;
      reason = 'Deleting files always requires approval';
      const path = resolveScopedPath(stringArg(args, 'path'), workingDir);
      summary = `fs_delete: ${path}`;
      grantKey = `fs_delete:${path}`;
    } else if (tool === 'fs_write' || tool === 'fs_download') {
      const path = resolveScopedPath(
        stringArg(args, tool === 'fs_download' ? 'path' : 'path'),
        workingDir
      );
      summary = `${tool}: ${path}`;
      grantKey = `${tool}:${path}`;
      if (!pathWithinWorkingDir(path, workingDir)) {
        required = true;
        reason = 'Path is outside the configured working directory';
      }
    } else if (tool === 'app_install') {
      required = true;
      reason = 'Installing applications always requires approval';
      summary = `app_install: ${stringArg(args, 'path')}`;
    } else if (tool === 'app_launch') {
      const target = stringArg(args, 'target');
      summary = `app_launch: ${target.slice(0, 120)}`;
      if (target && !/^https?:\/\//i.test(target)) {
        required = true;
        reason = 'Launching local applications or commands requires approval';
      }
    }
  }

  return {
    required,
    reason,
    risk,
    summary,
    details: summarizeArgs(args),
    grantKey,
  };
}
