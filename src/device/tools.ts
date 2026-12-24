import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  accessSync,
  constants as fsConstants,
} from 'node:fs';
import { tmpdir, arch, hostname, platform as osPlatform, release, type as osType } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  DeviceCapability,
  DeviceErrorCode,
  DevicePlatform,
  DeviceToolDescriptor,
  DeviceToolOutputStream,
  DeviceToolResult,
  DeviceToolRisk,
} from './protocol.js';
import type { DeviceSettings } from './settings.js';
import { resolveScopedPath } from './policy.js';

export const MAX_TOOL_TEXT_BYTES = 256 * 1024;
const MAX_FS_READ_BYTES = 4 * 1024 * 1024;
const MAX_FS_LIST_ENTRIES = 2000;

export class ToolError extends Error {
  readonly code: DeviceErrorCode;

  constructor(code: DeviceErrorCode, message: string) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

export interface ScreenCaptureState {
  width: number;
  height: number;
  scale: number;
  display: number;
}

export interface DeviceToolContext {
  settings: DeviceSettings;
  platform: DevicePlatform;
  serverUrl: string;
  cookieHeader: string | null;
  workingDir: string;
  conversationId: string;
  requestId: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
  emitOutput: (stream: DeviceToolOutputStream, chunk: string) => void;
  getLastCapture: () => ScreenCaptureState | null;
  setLastCapture: (state: ScreenCaptureState) => void;
}

interface DescriptorSpec {
  name: string;
  description: string;
  capability: DeviceCapability;
  risk: DeviceToolRisk;
  inputSchema: Record<string, unknown>;
}

const BASE_TOOLS: DescriptorSpec[] = [
  {
    name: 'device_info',
    description: 'Return basic information about this device.',
    capability: 'info',
    risk: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'shell_exec',
    description: 'Run a shell command on this device and stream its output.',
    capability: 'shell',
    risk: 'dangerous',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Working directory (defaults to device working directory).' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.' },
        env: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['command'],
    },
  },
  {
    name: 'fs_list',
    description: 'List files and folders on this device.',
    capability: 'files',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        depth: { type: 'number', minimum: 1, maximum: 5 },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_read',
    description: 'Read a file from this device.',
    capability: 'files',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'number', minimum: 0 },
        length: { type: 'number', minimum: 1, maximum: MAX_FS_READ_BYTES },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_write',
    description: 'Write or append a file on this device.',
    capability: 'files',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
        append: { type: 'boolean' },
        mkdirs: { type: 'boolean' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'fs_delete',
    description: 'Delete a file or directory on this device.',
    capability: 'files',
    risk: 'dangerous',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        recursive: { type: 'boolean' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_download',
    description: 'Download an HTTP(S) URL to a file on this device.',
    capability: 'files',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['url', 'path'],
    },
  },
  {
    name: 'app_launch',
    description: 'Launch an application, command, file, or URL on this device.',
    capability: 'apps',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
  },
];

const SCREEN_TOOLS: DescriptorSpec[] = [
  {
    name: 'screen_capture',
    description: 'Capture a screenshot of the device display.',
    capability: 'screen',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        display: { type: 'number', minimum: 0 },
        maxWidth: { type: 'number', minimum: 100, maximum: 8000 },
      },
    },
  },
];

const INPUT_TOOLS: Record<string, DescriptorSpec> = {
  input_click: {
    name: 'input_click',
    description: 'Click at coordinates in the most recent screenshot space.',
    capability: 'input',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'number', minimum: 1, maximum: 3 },
      },
      required: ['x', 'y'],
    },
  },
  input_type: {
    name: 'input_type',
    description: 'Type text into the focused element.',
    capability: 'input',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  input_key: {
    name: 'input_key',
    description: 'Send a key or key combination such as ctrl+s or enter.',
    capability: 'input',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { keys: { type: 'string' } },
      required: ['keys'],
    },
  },
  input_scroll: {
    name: 'input_scroll',
    description: 'Scroll the mouse wheel at coordinates.',
    capability: 'input',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        dx: { type: 'number' },
        dy: { type: 'number' },
      },
      required: ['x', 'y', 'dx', 'dy'],
    },
  },
  input_drag: {
    name: 'input_drag',
    description: 'Drag from one point to another.',
    capability: 'input',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        x1: { type: 'number' },
        y1: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        durationMs: { type: 'number', minimum: 0, maximum: 10000 },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
};

export interface PlatformToolSupport {
  screen: boolean;
  input: boolean;
  inputTools: string[];
  backend: string;
}

function commandOnPath(command: string): boolean {
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':');
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, command + ext);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}

function hasCommand(command: string): boolean {
  if (process.platform !== 'win32' && command.startsWith('/')) {
    try {
      accessSync(command, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return commandOnPath(command);
}

export function detectPlatformToolSupport(platform: DevicePlatform): PlatformToolSupport {
  if (platform === 'windows') {
    return {
      screen: true,
      input: true,
      inputTools: ['input_click', 'input_type', 'input_key', 'input_scroll', 'input_drag'],
      backend: 'powershell',
    };
  }
  if (platform === 'macos') {
    const screen = hasCommand('/usr/sbin/screencapture') || hasCommand('screencapture');
    const cliclick = hasCommand('cliclick');
    const osascript = hasCommand('/usr/bin/osascript') || hasCommand('osascript');
    const input = cliclick || osascript;
    const inputTools = input
      ? cliclick
        ? ['input_click', 'input_type', 'input_key', 'input_drag']
        : ['input_click', 'input_type', 'input_key']
      : [];
    return { screen, input, inputTools, backend: cliclick ? 'cliclick' : 'osascript' };
  }
  if (platform === 'linux') {
    const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    const screenCommands = ['grim', 'gnome-screenshot', 'scrot', 'import', 'spectacle', 'xfce4-screenshooter'];
    const screenTool = process.env.WAYLAND_DISPLAY
      ? screenCommands.find((c) => hasCommand(c)) ?? null
      : screenCommands.find((c) => hasCommand(c)) ?? null;
    const xdotool = hasCommand('xdotool');
    const input = Boolean(process.env.DISPLAY) && xdotool;
    const inputTools = input
      ? ['input_click', 'input_type', 'input_key', 'input_scroll', 'input_drag']
      : [];
    return {
      screen: Boolean(hasDisplay && screenTool),
      input,
      inputTools,
      backend: screenTool ? `${screenTool}${xdotool ? '+xdotool' : ''}` : input ? 'xdotool' : 'none',
    };
  }
  return { screen: false, input: false, inputTools: [], backend: 'none' };
}

export function platformFromNode(): DevicePlatform {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

export function getSupportedTools(
  settings: DeviceSettings,
  platform: DevicePlatform,
  support: PlatformToolSupport = detectPlatformToolSupport(platform)
): DeviceToolDescriptor[] {
  const specs: DescriptorSpec[] = [];
  for (const spec of BASE_TOOLS) {
    if (settings.capabilities[spec.capability]) specs.push(spec);
  }
  if (settings.capabilities.screen && support.screen) specs.push(...SCREEN_TOOLS);
  if (settings.capabilities.input && support.input) {
    for (const name of support.inputTools) {
      const spec = INPUT_TOOLS[name];
      if (spec) specs.push(spec);
    }
  }
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    capability: spec.capability,
    risk: spec.risk,
  }));
}

export function getEffectiveCapabilities(
  settings: DeviceSettings,
  platform: DevicePlatform,
  support: PlatformToolSupport = detectPlatformToolSupport(platform)
): Partial<Record<DeviceCapability, boolean>> {
  const tools = getSupportedTools(settings, platform, support);
  const enabledCaps = new Set(tools.map((t) => t.capability));
  const result: Partial<Record<DeviceCapability, boolean>> = {};
  for (const cap of Object.keys(settings.capabilities) as DeviceCapability[]) {
    result[cap] = Boolean(settings.capabilities[cap] && enabledCaps.has(cap));
  }
  return result;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new ToolError('invalid_args', `Missing required string argument "${key}".`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ToolError('invalid_args', `Argument "${key}" must be a string.`);
  }
  return value;
}

function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  fallback?: number
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolError('invalid_args', `Argument "${key}" must be a number.`);
  }
  return value;
}

function optionalBoolean(
  args: Record<string, unknown>,
  key: string,
  fallback: boolean
): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') {
    throw new ToolError('invalid_args', `Argument "${key}" must be a boolean.`);
  }
  return value;
}


function killChildTree(child: ChildProcess, platform: DevicePlatform): void {
  const pid = child.pid;
  if (platform !== 'windows' && pid) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 400);
    timer.unref?.();
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 400);
  timer.unref?.();
}

function abortCode(signal: AbortSignal): DeviceErrorCode {
  return signal.reason === 'timeout' ? 'timeout' : 'cancelled';
}

function truncateTextBuffer(text: string, maxBytes = MAX_TOOL_TEXT_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, 'utf8');
  return {
    text: buf.subarray(buf.length - maxBytes).toString('utf8'),
    truncated: true,
  };
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxBuffer?: number;
  } = {}
): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer; error?: ToolError }> {
  return new Promise((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        error: new ToolError(abortCode(options.signal), 'Operation cancelled.'),
      });
      return;
    }
    const isWindows = process.platform === 'win32';
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !isWindows,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const maxBuffer = options.maxBuffer ?? 20 * 1024 * 1024;
    let total = 0;
    let done = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (result: { code: number | null; stdout: Buffer; stderr: Buffer; error?: ToolError }) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolvePromise(result);
    };
    const kill = () => {
      killChildTree(child, isWindows ? 'windows' : 'linux');
    };
    const onAbort = () => {
      kill();
      finish({
        code: null,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        error: new ToolError(abortCode(options.signal!), 'Operation cancelled.'),
      });
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        kill();
        finish({
          code: null,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err),
          error: new ToolError('timeout', 'Operation timed out.'),
        });
      }, options.timeoutMs);
      timer.unref?.();
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (total < maxBuffer) {
        out.push(chunk);
        total += chunk.length;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (total < maxBuffer) {
        err.push(chunk);
        total += chunk.length;
      }
    });
    child.on('error', (error) => {
      finish({
        code: null,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        error: new ToolError('execution_failed', error.message),
      });
    });
    child.on('close', (code) => {
      finish({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

function deviceInfo(ctx: DeviceToolContext): DeviceToolResult {
  const payload = {
    platform: ctx.platform,
    os: `${osType()} ${release()}`,
    nodePlatform: osPlatform(),
    arch: arch(),
    hostname: hostname(),
    workingDir: ctx.workingDir,
    shell: process.env.SHELL || (ctx.platform === 'windows' ? 'powershell' : '/bin/sh'),
    capabilities: ctx.settings.capabilities,
    approvalMode: ctx.settings.approvalMode,
    tools: getSupportedTools(ctx.settings, ctx.platform).map((t) => t.name),
    screen: detectPlatformToolSupport(ctx.platform),
  };
  return { ok: true, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

async function shellExec(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const command = requireString(ctx.args, 'command');
  const cwdRaw = optionalString(ctx.args, 'cwd');
  const cwd = cwdRaw ? resolveScopedPath(cwdRaw, ctx.workingDir) : ctx.workingDir;
  const timeoutMs = Math.max(
    1000,
    Math.min(
      900_000,
      optionalNumber(ctx.args, 'timeoutMs', ctx.timeoutMs) ?? ctx.timeoutMs
    )
  );
  const extraEnv: Record<string, string> = {};
  if (ctx.args.env && typeof ctx.args.env === 'object' && !Array.isArray(ctx.args.env)) {
    for (const [key, value] of Object.entries(ctx.args.env as Record<string, unknown>)) {
      if (typeof value === 'string') extraEnv[key] = value;
    }
  }
  if (ctx.signal.aborted) throw new ToolError(abortCode(ctx.signal), 'Command cancelled.');

  const shell =
    ctx.platform === 'windows'
      ? { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', command] }
      : { file: existsSync('/bin/sh') ? '/bin/sh' : process.env.SHELL || 'sh', args: ['-lc', command] };

  return await new Promise<DeviceToolResult>((resolvePromise) => {
    const isWindows = ctx.platform === 'windows';
    const child = spawn(shell.file, shell.args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWindows,
    });
    const decoderOut = new StringDecoder('utf8');
    const decoderErr = new StringDecoder('utf8');
    let output = '';
    let truncated = false;
    const append = (text: string) => {
      if (!text) return;
      output += text;
      if (Buffer.byteLength(output, 'utf8') > MAX_TOOL_TEXT_BYTES) {
        const capped = truncateTextBuffer(output);
        output = capped.text;
        truncated = true;
      }
    };
    let done = false;
    let timedOut = false;
    let cancelled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      append(decoderOut.end());
      append(decoderErr.end());
      if (cancelled || timedOut) {
        resolvePromise({
          ok: false,
          error: {
            code: timedOut ? 'timeout' : abortCode(ctx.signal),
            message: timedOut ? `Command timed out after ${timeoutMs}ms.` : 'Command cancelled.',
          },
        });
        return;
      }
      const text = `${truncated ? `[output truncated; showing last ${MAX_TOOL_TEXT_BYTES} bytes]\n` : ''}${output}`;
      resolvePromise({
        ok: true,
        content: [{ type: 'text', text }],
        meta: { exitCode: code, cwd, truncated },
      });
    };
    const kill = () => {
      killChildTree(child, ctx.platform);
    };
    const onAbort = () => {
      cancelled = true;
      kill();
      finish(null);
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      kill();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => {
      const text = decoderOut.write(chunk);
      if (text) {
        ctx.emitOutput('stdout', text);
        append(text);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = decoderErr.write(chunk);
      if (text) {
        ctx.emitOutput('stderr', text);
        append(text);
      }
    });
    child.on('error', (error) => {
      ctx.emitOutput('log', `spawn error: ${error.message}`);
      finish(127);
    });
    child.on('close', (code) => finish(code));
  });
}

function fsList(ctx: DeviceToolContext): DeviceToolResult {
  const rawPath = optionalString(ctx.args, 'path');
  if (rawPath === undefined) {
    throw new ToolError('invalid_args', 'Missing required string argument "path".');
  }
  const base = resolveScopedPath(rawPath.trim() || '.', ctx.workingDir);
  const depth = Math.max(1, Math.min(5, Math.floor(optionalNumber(ctx.args, 'depth', 1) ?? 1)));
  const lines: string[] = [];
  let count = 0;
  let truncated = false;
  const walk = (dir: string, level: number, prefix: string) => {
    if (count >= MAX_FS_LIST_ENTRIES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new ToolError(
        'execution_failed',
        `Could not list ${dir}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= MAX_FS_LIST_ENTRIES) {
        truncated = true;
        break;
      }
      const full = join(dir, entry.name);
      let size = 0;
      let mtime = 0;
      try {
        const st = statSync(full);
        size = st.size;
        mtime = st.mtimeMs;
      } catch {
        // ignore stat errors
      }
      count += 1;
      const kind = entry.isDirectory() ? 'dir ' : entry.isSymbolicLink() ? 'link' : 'file';
      const mtimeText = mtime ? new Date(mtime).toISOString() : '-';
      lines.push(
        `${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}\t${kind}\t${size}\t${mtimeText}`
      );
      if (entry.isDirectory() && level < depth) {
        walk(full, level + 1, `${prefix}  `);
      }
    }
  };
  if (!existsSync(base)) throw new ToolError('execution_failed', `Path does not exist: ${base}`);
  if (!statSync(base).isDirectory()) throw new ToolError('invalid_args', `Not a directory: ${base}`);
  walk(base, 1, '');
  const text = `Path: ${base}\n${lines.join('\n')}`;
  return {
    ok: true,
    content: [{ type: 'text', text: truncateTextBuffer(text).text }],
    meta: { path: base, entries: count, truncated: truncated || Buffer.byteLength(text) > MAX_TOOL_TEXT_BYTES },
  };
}

function fsRead(ctx: DeviceToolContext): DeviceToolResult {
  const rawPath = requireString(ctx.args, 'path');
  const filePath = resolveScopedPath(rawPath, ctx.workingDir);
  const offset = Math.max(0, Math.floor(optionalNumber(ctx.args, 'offset', 0) ?? 0));
  const length = Math.max(
    1,
    Math.min(
      MAX_FS_READ_BYTES,
      Math.floor(optionalNumber(ctx.args, 'length', MAX_FS_READ_BYTES) ?? MAX_FS_READ_BYTES)
    )
  );
  const encodingRaw = optionalString(ctx.args, 'encoding') ?? 'utf8';
  if (encodingRaw !== 'utf8' && encodingRaw !== 'base64') {
    throw new ToolError('invalid_args', 'encoding must be "utf8" or "base64".');
  }
  if (!existsSync(filePath)) throw new ToolError('execution_failed', `File not found: ${filePath}`);
  const st = statSync(filePath);
  if (st.isDirectory()) throw new ToolError('invalid_args', `Path is a directory: ${filePath}`);
  const data = readFileSync(filePath);
  const slice = data.subarray(offset, offset + length);
  const contentText =
    encodingRaw === 'base64' ? slice.toString('base64') : slice.toString('utf8');
  return {
    ok: true,
    content: [{ type: 'text', text: truncateTextBuffer(contentText).text }],
    meta: {
      path: filePath,
      bytes: slice.length,
      totalBytes: data.length,
      offset,
      encoding: encodingRaw,
      truncated: offset + slice.length < data.length || Buffer.byteLength(contentText) > MAX_TOOL_TEXT_BYTES,
    },
  };
}

function fsWrite(ctx: DeviceToolContext): DeviceToolResult {
  const rawPath = requireString(ctx.args, 'path');
  const filePath = resolveScopedPath(rawPath, ctx.workingDir);
  const content = requireStringOrEmpty(ctx.args, 'content');
  const encodingRaw = optionalString(ctx.args, 'encoding') ?? 'utf8';
  if (encodingRaw !== 'utf8' && encodingRaw !== 'base64') {
    throw new ToolError('invalid_args', 'encoding must be "utf8" or "base64".');
  }
  const append = optionalBoolean(ctx.args, 'append', false);
  const mkdirs = optionalBoolean(ctx.args, 'mkdirs', true);
  if (mkdirs) mkdirSync(dirname(filePath), { recursive: true });
  const data = Buffer.from(content, encodingRaw === 'base64' ? 'base64' : 'utf8');
  if (append) appendFileSync(filePath, data);
  else writeFileSync(filePath, data);
  return {
    ok: true,
    content: [{ type: 'text', text: `Wrote ${data.length} bytes to ${filePath}` }],
    meta: { path: filePath, bytesWritten: data.length, append },
  };
}

function requireStringOrEmpty(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') {
    throw new ToolError('invalid_args', `Missing required string argument "${key}".`);
  }
  return value;
}

function fsDelete(ctx: DeviceToolContext): DeviceToolResult {
  const rawPath = requireString(ctx.args, 'path');
  const target = resolveScopedPath(rawPath, ctx.workingDir);
  const recursive = optionalBoolean(ctx.args, 'recursive', false);
  if (resolve(target) === resolve(ctx.workingDir)) {
    throw new ToolError('invalid_args', 'Refusing to delete the configured working directory.');
  }
  if (!existsSync(target)) {
    throw new ToolError('execution_failed', `Path does not exist: ${target}`);
  }
  const st = statSync(target);
  if (st.isDirectory()) {
    if (!recursive) {
      const entries = readdirSync(target);
      if (entries.length > 0) {
        throw new ToolError('invalid_args', 'Directory is not empty; set recursive=true to delete it.');
      }
    }
    rmSync(target, { recursive, force: false });
  } else {
    rmSync(target, { recursive: false, force: false });
  }
  return {
    ok: true,
    content: [{ type: 'text', text: `Deleted ${target}` }],
    meta: { path: target, recursive },
  };
}

async function fsDownload(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const urlRaw = requireString(ctx.args, 'url');
  const rawPath = requireString(ctx.args, 'path');
  const target = resolveScopedPath(rawPath, ctx.workingDir);
  let url: URL;
  try {
    url = new URL(urlRaw);
  } catch {
    throw new ToolError('invalid_args', `Invalid URL: ${urlRaw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolError('invalid_args', 'Only http:// and https:// URLs are supported.');
  }
  const headers: Record<string, string> = {};
  try {
    const server = new URL(ctx.serverUrl);
    if (url.origin === server.origin && ctx.cookieHeader) {
      headers.Cookie = ctx.cookieHeader;
    }
  } catch {
    // ignore server URL parse issues
  }
  mkdirSync(dirname(target), { recursive: true });
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: ctx.signal });
  } catch (err) {
    if (ctx.signal.aborted) throw new ToolError(abortCode(ctx.signal), 'Download cancelled.');
    throw new ToolError(
      'execution_failed',
      `Download failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!response.ok) {
    throw new ToolError('execution_failed', `Download failed with HTTP ${response.status}.`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(target, buffer);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  ctx.emitOutput('log', `Downloaded ${buffer.length} bytes to ${target}`);
  return {
    ok: true,
    content: [{ type: 'text', text: `Downloaded ${buffer.length} bytes to ${target}` }],
    meta: { path: target, bytes: buffer.length, sha256, url: url.toString() },
  };
}

function parsePngSize(data: Buffer): { width: number; height: number } | null {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  return null;
}

function parseJpegSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = data[offset + 1];
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9) continue;
    if (offset + 2 > data.length) break;
    const length = data.readUInt16BE(offset);
    if (length < 2) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 8 <= data.length) {
        return {
          height: data.readUInt16BE(offset + 3),
          width: data.readUInt16BE(offset + 5),
        };
      }
      break;
    }
    offset += length;
  }
  return null;
}

async function screenCapture(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const display = Math.max(0, Math.floor(optionalNumber(ctx.args, 'display', 0) ?? 0));
  const maxWidth = optionalNumber(ctx.args, 'maxWidth');
  const support = detectPlatformToolSupport(ctx.platform);
  if (!support.screen) throw new ToolError('not_supported', 'Screen capture is not available on this device.');
  const tempBase = join(tmpdir(), `ensemble-screen-${randomUUID()}`);
  let tempPath = `${tempBase}.png`;
  let mime = 'image/png';
  let command: string | null = null;
  let args: string[] = [];
  let scriptFile: string | null = null;

  if (ctx.platform === 'macos') {
    tempPath = `${tempBase}.jpg`;
    mime = 'image/jpeg';
    command = '/usr/sbin/screencapture';
    args = ['-x', '-t', 'jpg', tempPath];
  } else if (ctx.platform === 'windows') {
    tempPath = `${tempBase}.jpg`;
    mime = 'image/jpeg';
    command = 'powershell.exe';
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen',
      '$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)',
      "$bmp.Save($env:ENSEMBLE_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Jpeg)",
      '$g.Dispose(); $bmp.Dispose()',
    ].join('; ');
    scriptFile = ps;
    args = ['-NoProfile', '-NonInteractive', '-Command', ps];
  } else {
    // Linux
    const candidates: Array<{ cmd: string; args: (p: string) => string[] }> = [];
    if (process.env.WAYLAND_DISPLAY) {
      candidates.push({ cmd: 'grim', args: (p) => ['-t', 'png', p] });
    }
    candidates.push(
      { cmd: 'gnome-screenshot', args: (p) => ['-f', p] },
      { cmd: 'scrot', args: (p) => [p] },
      { cmd: 'import', args: (p) => ['-window', 'root', p] },
      { cmd: 'spectacle', args: (p) => ['-b', '-n', '-o', p] },
      { cmd: 'xfce4-screenshooter', args: (p) => ['-f', '-s', p] }
    );
    const selected = candidates.find((c) => hasCommand(c.cmd));
    if (!selected) throw new ToolError('not_supported', 'No screenshot utility is installed.');
    command = selected.cmd;
    args = selected.args(tempPath);
  }

  try {
    const env = { ...process.env, ENSEMBLE_SCREENSHOT_PATH: tempPath };
    const result = await runProcess(command, args, {
      timeoutMs: Math.min(ctx.timeoutMs, 30_000),
      signal: ctx.signal,
      env,
    });
    if (result.error) throw result.error;
    if (result.code !== 0 || !existsSync(tempPath)) {
      throw new ToolError(
        'execution_failed',
        `Screen capture failed (${result.code ?? 'unknown'}): ${result.stderr.toString('utf8').slice(0, 300)}`
      );
    }
    if (display !== 0) {
      // Single-display capture is the portable baseline; report requested display.
    }
    let data = readFileSync(tempPath);
    let dims = parsePngSize(data) ?? parseJpegSize(data);
    let scale = 1;
    if (dims && maxWidth && dims.width > maxWidth) {
      const resized = `${tempBase}-resized${mime === 'image/png' ? '.png' : '.jpg'}`;
      let resizedAdded = false;
      const tools: Array<{ cmd: string; args: string[] }> = [];
      if (hasCommand('magick')) {
        tools.push({ cmd: 'magick', args: [tempPath, '-resize', `${maxWidth}x>`, resized] });
      }
      if (hasCommand('convert')) {
        tools.push({ cmd: 'convert', args: [tempPath, '-resize', `${maxWidth}x>`, resized] });
      }
      if (ctx.platform === 'macos' && hasCommand('/usr/bin/sips')) {
        tools.push({ cmd: '/usr/bin/sips', args: ['-Z', String(maxWidth), tempPath, '--out', resized] });
      }
      for (const tool of tools) {
        const r = await runProcess(tool.cmd, tool.args, {
          timeoutMs: 15_000,
          signal: ctx.signal,
        });
        if (!r.error && r.code === 0 && existsSync(resized)) {
          const resizedData = readFileSync(resized);
          const resizedDims = parsePngSize(resizedData) ?? parseJpegSize(resizedData);
          if (resizedDims) {
            data = resizedData;
            scale = dims.width / resizedDims.width;
            dims = resizedDims;
            resizedAdded = true;
          }
          try {
            rmSync(resized, { force: true });
          } catch {
            // ignore
          }
          if (resizedAdded) break;
        }
      }
    }
    if (!dims) {
      // Unknown dimensions: report a conservative fallback.
      dims = { width: maxWidth ?? 1280, height: 720 };
    }
    const captureState: ScreenCaptureState = {
      width: dims.width,
      height: dims.height,
      scale,
      display,
    };
    ctx.setLastCapture(captureState);
    return {
      ok: true,
      content: [{ type: 'image', mimeType: mime, data: data.toString('base64') }],
      meta: {
        width: dims.width,
        height: dims.height,
        scale,
        display,
        mimeType: mime,
      },
    };
  } finally {
    void scriptFile;
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // ignore
    }
  }
}

function mapCoordinates(
  ctx: DeviceToolContext,
  x: number,
  y: number
): { x: number; y: number } {
  const last = ctx.getLastCapture();
  const scale = last?.scale && last.scale > 0 ? last.scale : 1;
  return { x: Math.round(x * scale), y: Math.round(y * scale) };
}

function requireNumber(args: Record<string, unknown>, key: string): number {
  const value = optionalNumber(args, key);
  if (value === undefined) throw new ToolError('invalid_args', `Missing required number argument "${key}".`);
  return value;
}

function platformSheetKey(keys: string): string {
  const parts = keys
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const map: Record<string, string> = {
    ctrl: '^',
    control: '^',
    alt: '%',
    option: '%',
    shift: '+',
    win: '^',
    meta: '^',
    cmd: '^',
    enter: '{ENTER}',
    return: '{ENTER}',
    tab: '{TAB}',
    esc: '{ESC}',
    escape: '{ESC}',
    backspace: '{BACKSPACE}',
    delete: '{DELETE}',
    del: '{DELETE}',
    up: '{UP}',
    down: '{DOWN}',
    left: '{LEFT}',
    right: '{RIGHT}',
    home: '{HOME}',
    end: '{END}',
    space: ' ',
    pageup: '{PGUP}',
    pagedown: '{PGDN}',
  };
  const key = parts.pop()?.toLowerCase() ?? '';
  const mods = parts.map((p) => map[p.toLowerCase()] ?? '').join('');
  const keyToken = map[key] ?? (key.length === 1 ? key : `{${key.toUpperCase()}}`);
  return `${mods}${keyToken}`;
}

async function inputClick(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const x = requireNumber(ctx.args, 'x');
  const y = requireNumber(ctx.args, 'y');
  const button = optionalString(ctx.args, 'button') ?? 'left';
  const count = Math.max(1, Math.min(3, Math.floor(optionalNumber(ctx.args, 'count', 1) ?? 1)));
  const mapped = mapCoordinates(ctx, x, y);
  const support = detectPlatformToolSupport(ctx.platform);
  if (!support.input) throw new ToolError('not_supported', 'Input control is not available on this device.');
  if (ctx.platform === 'linux') {
    const buttonNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    const res = await runProcess(
      'xdotool',
      ['mousemove', '--sync', String(mapped.x), String(mapped.y), 'click', '--repeat', String(count), buttonNum],
      { timeoutMs: Math.min(ctx.timeoutMs, 10_000), signal: ctx.signal }
    );
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Clicked ${mapped.x},${mapped.y} (${button} ×${count})` }] };
  }
  if (ctx.platform === 'macos') {
    if (support.backend === 'cliclick') {
      const res = await runProcess(
        'cliclick',
        [`c:${mapped.x},${mapped.y}`],
        { timeoutMs: Math.min(ctx.timeoutMs, 10_000), signal: ctx.signal }
      );
      if (res.error) throw res.error;
      if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
      return { ok: true, content: [{ type: 'text', text: `Clicked ${mapped.x},${mapped.y}` }] };
    }
    const script = `tell application "System Events" to click at {${mapped.x}, ${mapped.y}}`;
    const res = await runProcess('osascript', ['-e', script], {
      timeoutMs: Math.min(ctx.timeoutMs, 10_000),
      signal: ctx.signal,
    });
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Clicked ${mapped.x},${mapped.y}` }] };
  }
  // Windows
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${mapped.x}, ${mapped.y})`,
    ...Array.from({ length: count }, () => {
      if (button === 'right') {
        return 'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);\' -Name Mouse -Namespace Win32; [Win32.Mouse]::mouse_event(8,0,0,0,[UIntPtr]::Zero); [Win32.Mouse]::mouse_event(16,0,0,0,[UIntPtr]::Zero)';
      }
      if (button === 'middle') {
        return 'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);\' -Name Mouse -Namespace Win32; [Win32.Mouse]::mouse_event(32,0,0,0,[UIntPtr]::Zero); [Win32.Mouse]::mouse_event(64,0,0,0,[UIntPtr]::Zero)';
      }
      return 'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);\' -Name Mouse -Namespace Win32; [Win32.Mouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [Win32.Mouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)';
    }),
  ].join('; ');
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    timeoutMs: Math.min(ctx.timeoutMs, 10_000),
    signal: ctx.signal,
  });
  if (res.error) throw res.error;
  if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
  return { ok: true, content: [{ type: 'text', text: `Clicked ${mapped.x},${mapped.y} (${button} ×${count})` }] };
}

async function inputType(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const text = requireStringOrEmpty(ctx.args, 'text');
  if (!text) throw new ToolError('invalid_args', 'text cannot be empty.');
  const support = detectPlatformToolSupport(ctx.platform);
  if (!support.input) throw new ToolError('not_supported', 'Input control is not available on this device.');
  if (ctx.platform === 'linux') {
    const res = await runProcess('xdotool', ['type', '--delay', '5', '--', text], {
      timeoutMs: Math.min(ctx.timeoutMs, 60_000),
      signal: ctx.signal,
    });
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Typed ${text.length} characters` }] };
  }
  if (ctx.platform === 'macos') {
    if (support.backend === 'cliclick') {
      const res = await runProcess('cliclick', [`t:${text}`], {
        timeoutMs: Math.min(ctx.timeoutMs, 60_000),
        signal: ctx.signal,
      });
      if (res.error) throw res.error;
      if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
      return { ok: true, content: [{ type: 'text', text: `Typed ${text.length} characters` }] };
    }
    const res = await runProcess(
      'osascript',
      [
        '-e',
        'on run argv',
        '-e',
        'tell application "System Events" to keystroke (item 1 of argv)',
        '-e',
        'end run',
        '--',
        text,
      ],
      { timeoutMs: Math.min(ctx.timeoutMs, 60_000), signal: ctx.signal }
    );
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Typed ${text.length} characters` }] };
  }
  const escaped = text.replace(/([+^%~(){}[\]])/g, '{$1}');
  const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${JSON.stringify(escaped)})`;
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    timeoutMs: Math.min(ctx.timeoutMs, 60_000),
    signal: ctx.signal,
  });
  if (res.error) throw res.error;
  if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
  return { ok: true, content: [{ type: 'text', text: `Typed ${text.length} characters` }] };
}

async function inputKey(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const keys = requireString(ctx.args, 'keys');
  const support = detectPlatformToolSupport(ctx.platform);
  if (!support.input) throw new ToolError('not_supported', 'Input control is not available on this device.');
  if (ctx.platform === 'linux') {
    const res = await runProcess('xdotool', ['key', '--clearmodifiers', keys], {
      timeoutMs: Math.min(ctx.timeoutMs, 10_000),
      signal: ctx.signal,
    });
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Sent key ${keys}` }] };
  }
  if (ctx.platform === 'macos') {
    const parts = keys.toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
    const key = parts.pop() ?? 'return';
    const modifiers: string[] = [];
    for (const part of parts) {
      if (part === 'ctrl' || part === 'control') modifiers.push('control down');
      else if (part === 'alt' || part === 'option') modifiers.push('option down');
      else if (part === 'shift') modifiers.push('shift down');
      else if (part === 'cmd' || part === 'command' || part === 'meta') modifiers.push('command down');
    }
    const keyCodeMap: Record<string, number> = {
      enter: 36,
      return: 36,
      tab: 48,
      space: 49,
      escape: 53,
      esc: 53,
      backspace: 51,
      delete: 117,
      up: 126,
      down: 125,
      left: 123,
      right: 124,
      home: 115,
      end: 119,
      pageup: 116,
      pagedown: 121,
    };
    const script =
      modifiers.length > 0
        ? `tell application "System Events" to key code ${keyCodeMap[key] ?? key.charCodeAt(0)} using {${modifiers.join(', ')}}`
        : keyCodeMap[key] !== undefined
          ? `tell application "System Events" to key code ${keyCodeMap[key]}`
          : `tell application "System Events" to keystroke ${JSON.stringify(key)}`;
    const res = await runProcess('osascript', ['-e', script], {
      timeoutMs: Math.min(ctx.timeoutMs, 10_000),
      signal: ctx.signal,
    });
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Sent key ${keys}` }] };
  }
  const sheet = platformSheetKey(keys);
  const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${JSON.stringify(sheet)})`;
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    timeoutMs: Math.min(ctx.timeoutMs, 10_000),
    signal: ctx.signal,
  });
  if (res.error) throw res.error;
  if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
  return { ok: true, content: [{ type: 'text', text: `Sent key ${keys}` }] };
}

async function inputScroll(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const x = requireNumber(ctx.args, 'x');
  const y = requireNumber(ctx.args, 'y');
  const dx = requireNumber(ctx.args, 'dx');
  const dy = requireNumber(ctx.args, 'dy');
  const mapped = mapCoordinates(ctx, x, y);
  const support = detectPlatformToolSupport(ctx.platform);
  if (!support.inputTools.includes('input_scroll')) {
    throw new ToolError('not_supported', 'Mouse scroll is not supported on this device.');
  }
  if (ctx.platform === 'linux') {
    const clicks: string[] = ['mousemove', '--sync', String(mapped.x), String(mapped.y)];
    const vertical = Math.round(dy / 100);
    const horizontal = Math.round(dx / 100);
    const appendButton = (button: string, count: number) => {
      const n = Math.abs(count);
      if (n > 0) clicks.push('click', '--repeat', String(Math.min(n, 30)), button);
    };
    if (vertical > 0) appendButton('4', vertical);
    if (vertical < 0) appendButton('5', vertical);
    if (horizontal > 0) appendButton('6', horizontal);
    if (horizontal < 0) appendButton('7', horizontal);
    const res = await runProcess('xdotool', clicks, {
      timeoutMs: Math.min(ctx.timeoutMs, 10_000),
      signal: ctx.signal,
    });
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Scrolled at ${mapped.x},${mapped.y}` }] };
  }
  // Windows
  const delta = -Math.round(dy);
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${mapped.x}, ${mapped.y})`,
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);\' -Name Mouse2 -Namespace Win32',
    `[Win32.Mouse2]::mouse_event(0x0800,0,0,${delta},[UIntPtr]::Zero)`,
  ].join('; ');
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    timeoutMs: Math.min(ctx.timeoutMs, 10_000),
    signal: ctx.signal,
  });
  if (res.error) throw res.error;
  if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
  return { ok: true, content: [{ type: 'text', text: `Scrolled at ${mapped.x},${mapped.y}` }] };
}

async function inputDrag(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const x1 = requireNumber(ctx.args, 'x1');
  const y1 = requireNumber(ctx.args, 'y1');
  const x2 = requireNumber(ctx.args, 'x2');
  const y2 = requireNumber(ctx.args, 'y2');
  const durationMs = Math.max(0, Math.min(10_000, optionalNumber(ctx.args, 'durationMs', 300) ?? 300));
  const from = mapCoordinates(ctx, x1, y1);
  const to = mapCoordinates(ctx, x2, y2);
  const support = detectPlatformToolSupport(ctx.platform);
  if (!support.inputTools.includes('input_drag')) {
    throw new ToolError('not_supported', 'Mouse drag is not supported on this device.');
  }
  if (ctx.platform === 'linux') {
    const res = await runProcess(
      'xdotool',
      [
        'mousemove',
        '--sync',
        String(from.x),
        String(from.y),
        'mousedown',
        '1',
        'mousemove',
        '--sync',
        String(to.x),
        String(to.y),
        'sleep',
        '0.05',
        'mouseup',
        '1',
      ],
      { timeoutMs: Math.min(ctx.timeoutMs, durationMs + 10_000), signal: ctx.signal }
    );
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Dragged ${from.x},${from.y} → ${to.x},${to.y}` }] };
  }
  if (ctx.platform === 'macos') {
    const res = await runProcess(
      'cliclick',
      [`m:${from.x},${from.y}`, 'dd:', `m:${to.x},${to.y}`, 'du:'],
      { timeoutMs: Math.min(ctx.timeoutMs, durationMs + 10_000), signal: ctx.signal }
    );
    if (res.error) throw res.error;
    if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
    return { ok: true, content: [{ type: 'text', text: `Dragged ${from.x},${from.y} → ${to.x},${to.y}` }] };
  }
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${from.x}, ${from.y})`,
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);\' -Name Mouse3 -Namespace Win32',
    '[Win32.Mouse3]::mouse_event(2,0,0,0,[UIntPtr]::Zero)',
    `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${to.x}, ${to.y})`,
    '[Win32.Mouse3]::mouse_event(4,0,0,0,[UIntPtr]::Zero)',
  ].join('; ');
  const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    timeoutMs: Math.min(ctx.timeoutMs, durationMs + 10_000),
    signal: ctx.signal,
  });
  if (res.error) throw res.error;
  if (res.code !== 0) throw new ToolError('execution_failed', res.stderr.toString('utf8').slice(0, 300));
  return { ok: true, content: [{ type: 'text', text: `Dragged ${from.x},${from.y} → ${to.x},${to.y}` }] };
}

async function appLaunch(ctx: DeviceToolContext): Promise<DeviceToolResult> {
  const target = requireString(ctx.args, 'target');
  const isUrl = /^https?:\/\//i.test(target);
  let command: string;
  let args: string[];
  if (ctx.platform === 'windows') {
    if (isUrl) {
      command = 'cmd.exe';
      args = ['/c', 'start', '', target];
    } else {
      command = 'cmd.exe';
      args = ['/c', 'start', '', target];
    }
  } else if (ctx.platform === 'macos') {
    command = isUrl || existsSync(target) ? 'open' : 'sh';
    args = command === 'open' ? [target] : ['-lc', target];
  } else {
    if (isUrl || existsSync(target)) {
      command = 'xdg-open';
      args = [target];
    } else {
      command = '/bin/sh';
      args = ['-lc', target];
    }
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return {
      ok: true,
      content: [{ type: 'text', text: `Launched ${target}` }],
      meta: { target },
    };
  } catch (err) {
    throw new ToolError(
      'execution_failed',
      `Could not launch ${target}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function executeDeviceTool(
  tool: string,
  ctx: DeviceToolContext
): Promise<DeviceToolResult> {
  try {
    const support = detectPlatformToolSupport(ctx.platform);
    const descriptors = getSupportedTools(ctx.settings, ctx.platform, support);
    if (!descriptors.some((d) => d.name === tool)) {
      const knownCapability: Record<string, DeviceCapability> = {
        device_info: 'info',
        shell_exec: 'shell',
        fs_list: 'files',
        fs_read: 'files',
        fs_write: 'files',
        fs_delete: 'files',
        fs_download: 'files',
        screen_capture: 'screen',
        input_click: 'input',
        input_type: 'input',
        input_key: 'input',
        input_scroll: 'input',
        input_drag: 'input',
        app_launch: 'apps',
      };
      const cap = knownCapability[tool];
      if (cap && ctx.settings.capabilities[cap] === false) {
        return {
          ok: false,
          error: { code: 'capability_disabled', message: `Capability "${cap}" is disabled on this device.` },
        };
      }
      return { ok: false, error: { code: 'not_supported', message: `Tool "${tool}" is not supported on this device.` } };
    }
    switch (tool) {
      case 'device_info':
        return deviceInfo(ctx);
      case 'shell_exec':
        return await shellExec(ctx);
      case 'fs_list':
        return fsList(ctx);
      case 'fs_read':
        return fsRead(ctx);
      case 'fs_write':
        return fsWrite(ctx);
      case 'fs_delete':
        return fsDelete(ctx);
      case 'fs_download':
        return await fsDownload(ctx);
      case 'screen_capture':
        return await screenCapture(ctx);
      case 'input_click':
        return await inputClick(ctx);
      case 'input_type':
        return await inputType(ctx);
      case 'input_key':
        return await inputKey(ctx);
      case 'input_scroll':
        return await inputScroll(ctx);
      case 'input_drag':
        return await inputDrag(ctx);
      case 'app_launch':
        return await appLaunch(ctx);
      default:
        return { ok: false, error: { code: 'not_supported', message: `Tool "${tool}" is not supported.` } };
    }
  } catch (err) {
    if (err instanceof ToolError) {
      return { ok: false, error: { code: err.code, message: err.message } };
    }
    return {
      ok: false,
      error: {
        code: 'execution_failed',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export function deviceInfoSnapshot(
  settings: DeviceSettings,
  platform: DevicePlatform,
  workingDir: string
): DeviceToolResult {
  return deviceInfo({
    settings,
    platform,
    workingDir,
    serverUrl: '',
    cookieHeader: null,
    conversationId: '',
    requestId: '',
    args: {},
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    emitOutput: () => {},
    getLastCapture: () => null,
    setLastCapture: () => {},
  });
}

export function summarizeToolArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args).replace(/\s+/g, ' ').slice(0, 240);
  } catch {
    return '[unserializable]';
  }
}

export function previewToolResult(result: DeviceToolResult): string {
  if (!result.ok) return `${result.error?.code ?? 'error'}: ${result.error?.message ?? 'failed'}`;
  const text = result.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text');
  if (text) return truncatePreview(text.text);
  const image = result.content?.find((c): c is { type: 'image'; mimeType: string; data: string } => c.type === 'image');
  if (image) return `[image ${image.mimeType} ${Math.round((image.data.length * 3) / 4 / 1024)} KB]`;
  return 'ok';
}

function truncatePreview(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 160)}…` : cleaned;
}
