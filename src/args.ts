import { UsageError } from './errors.js';
import type { Theme } from './format.js';
import { formatTable, renderWordmark } from './format.js';
import { VERSION } from './version.js';

export interface OptionSpec {
  name: string;
  short?: string;
  type: 'boolean' | 'string';
  valueName?: string;
  description: string;
}

export interface CommandSpec {
  name: string;
  aliases?: string[];
  summary: string;
  usage: string;
  description?: string;
  options?: OptionSpec[];
  subcommands?: CommandSpec[];
  defaultSubcommand?: string;
  examples?: string[];
}

export const GLOBAL_OPTIONS: OptionSpec[] = [
  {
    name: 'server',
    short: 's',
    type: 'string',
    valueName: 'url',
    description: 'Ensemble server URL (overrides ENSEMBLE_SERVER and config)',
  },
  { name: 'json', type: 'boolean', description: 'Print machine-readable JSON where supported' },
  { name: 'color', type: 'boolean', description: 'Force ANSI colors' },
  { name: 'no-color', type: 'boolean', description: 'Disable ANSI colors' },
  { name: 'quiet', short: 'q', type: 'boolean', description: 'Suppress thoughts, tools, plans, and status output' },
  { name: 'verbose', type: 'boolean', description: 'Show additional diagnostic output' },
  { name: 'help', short: 'h', type: 'boolean', description: 'Show help for a command' },
  { name: 'version', short: 'V', type: 'boolean', description: 'Show version' },
];

const MODEL_OPTION: OptionSpec = {
  name: 'model',
  short: 'm',
  type: 'string',
  valueName: 'id|name',
  description: 'Model or agent id/name (see "ensemble models")',
};

const AGENT_OPTION: OptionSpec = {
  name: 'agent',
  type: 'string',
  valueName: 'id|name',
  description: 'Agent id/name (selects only agent entries)',
};

const POLICY_OPTION: OptionSpec = {
  name: 'policy',
  type: 'string',
  valueName: 'ask|auto-read|auto-all',
  description: 'Permission policy for tool calls',
};

const THINKING_OPTION: OptionSpec = {
  name: 'thinking',
  type: 'string',
  valueName: 'level',
  description: 'Thinking level (off, minimal, low, medium, high, xhigh, max)',
};

const STREAM_OPTIONS: OptionSpec[] = [
  { name: 'no-thoughts', type: 'boolean', description: 'Hide streamed thought blocks' },
  { name: 'no-tools', type: 'boolean', description: 'Hide tool call and plan updates' },
];

export const ROOT_COMMANDS: CommandSpec[] = [
  {
    name: 'login',
    summary: 'Sign in and store a session on this machine',
    usage: 'ensemble login [identifier] [--password <password>]',
    description:
      'Authenticates with a username or email and stores the Ensemble session cookie in a private credentials file (mode 0600).\nIf the identifier or password is omitted you will be prompted interactively. Prefer ENSEMBLE_PASSWORD for scripts.',
    options: [
      { name: 'identifier', type: 'string', valueName: 'username|email', description: 'Username or email to sign in with' },
      { name: 'password', type: 'string', valueName: 'password', description: 'Password (or set ENSEMBLE_PASSWORD)' },
    ],
    examples: ['ensemble login alice', 'ENSEMBLE_PASSWORD=secret ensemble login alice@example.com'],
  },
  {
    name: 'register',
    aliases: ['signup'],
    summary: 'Create an account and sign in',
    usage: 'ensemble register [--username <name>] [--email <email>] [--password <password>]',
    description:
      'Registers a new account on the configured Ensemble server. The first account on a fresh server becomes the administrator if registration is allowed.',
    options: [
      { name: 'username', short: 'u', type: 'string', valueName: 'name', description: 'Account username (minimum 2 characters)' },
      { name: 'email', short: 'e', type: 'string', valueName: 'email', description: 'Account email' },
      { name: 'password', type: 'string', valueName: 'password', description: 'Password (minimum 6 characters, or set ENSEMBLE_PASSWORD)' },
    ],
    examples: ['ensemble register --username alice --email alice@example.com'],
  },
  {
    name: 'logout',
    summary: 'Sign out and remove the stored session',
    usage: 'ensemble logout',
    description: 'Revokes the session on the server when reachable and always clears the locally stored session for this server.',
  },
  {
    name: 'whoami',
    aliases: ['status'],
    summary: 'Show the signed-in account',
    usage: 'ensemble whoami',
    description: 'Validates the current session against the server and prints account details.',
  },
  {
    name: 'health',
    summary: 'Check server connectivity and Docker availability',
    usage: 'ensemble health',
    description: 'Calls /api/health without requiring authentication.',
  },
  {
    name: 'config',
    summary: 'View or change CLI configuration',
    usage: 'ensemble config [get <key> | set <key> <value> | unset <key> | path]',
    description:
      'Non-secret settings live in config.json; session cookies live separately in credentials.json with 0600 permissions. Both respect ENSEMBLE_CONFIG_DIR.',
    subcommands: [
      {
        name: 'get',
        summary: 'Print a configuration value',
        usage: 'ensemble config get <key>',
        options: [],
      },
      {
        name: 'set',
        summary: 'Set a configuration value',
        usage: 'ensemble config set <key> <value>',
        description: 'Keys: serverUrl (server), defaultModelId (model), defaultPermissionPolicy (policy), defaultThinkingLevel (thinking), color.',
        examples: [
          'ensemble config set server https://ensemble.example.com',
          'ensemble config set model model-ensemble-sandbox-pro',
          'ensemble config set policy auto-read',
        ],
      },
      {
        name: 'unset',
        summary: 'Remove a configuration value',
        usage: 'ensemble config unset <key>',
      },
      {
        name: 'path',
        summary: 'Print config and credentials paths',
        usage: 'ensemble config path [--credentials]',
        options: [
          { name: 'credentials', type: 'boolean', description: 'Print only the credentials file path' },
        ],
      },
    ],
  },
  {
    name: 'models',
    aliases: ['model'],
    summary: 'List and select models, providers, and agents',
    usage: 'ensemble models [list] [options] | use <model> | show <model> | commands <model>',
    description:
      'Models and custom agents are returned by /api/models as selectable entries. Use --provider to filter by provider group and --agents to show only agents.',
    options: [],
    subcommands: [
      {
        name: 'list',
        aliases: ['ls'],
        summary: 'List available models and agents',
        usage: 'ensemble models [list] [--all] [--agents|--models] [--provider <group>]',
        options: [
          { name: 'all', type: 'boolean', description: 'Include hidden models' },
          { name: 'agents', type: 'boolean', description: 'Show only agents' },
          { name: 'models', type: 'boolean', description: 'Show only base models' },
          { name: 'provider', type: 'string', valueName: 'group', description: 'Filter by provider group (substring match)' },
        ],
        examples: ['ensemble models', 'ensemble models --agents', 'ensemble models --provider Ensemble --json'],
      },
      {
        name: 'use',
        aliases: ['select'],
        summary: 'Store the default model or agent',
        usage: 'ensemble models use <id|name>',
        description: 'Resolves the model against your account and saves it as defaultModelId.',
        examples: ['ensemble models use sandbox-pro'],
      },
      {
        name: 'show',
        summary: 'Show details for a model or agent',
        usage: 'ensemble models show <id|name>',
        options: [{ name: 'all', type: 'boolean', description: 'Include hidden entries when resolving' }],
      },
      {
        name: 'commands',
        summary: 'List ACP slash commands exposed by a model',
        usage: 'ensemble models commands <id|name>',
      },
    ],
    defaultSubcommand: 'list',
  },
  {
    name: 'conversations',
    aliases: ['chats', 'convs', 'conv'],
    summary: 'List and manage conversations',
    usage: 'ensemble conversations <list|show|new|update|rename|delete|end|cancel> ...',
    description: 'Every conversation is scoped to your account. Use "ensemble chat <id>" or "ensemble prompt -c <id>" to resume one.',
    subcommands: [
      {
        name: 'list',
        aliases: ['ls'],
        summary: 'List conversations',
        usage: 'ensemble conversations list',
        examples: ['ensemble conversations list', 'ensemble conversations ls --json'],
      },
      {
        name: 'show',
        summary: 'Show conversation details and message history',
        usage: 'ensemble conversations show <id>',
        examples: ['ensemble conversations show conv_abc123'],
      },
      {
        name: 'new',
        summary: 'Create a conversation',
        usage: 'ensemble conversations new [--model <model>] [--agent <agent>] [--title <title>] [--policy <policy>] [--thinking <level>]',
        options: [
          MODEL_OPTION,
          AGENT_OPTION,
          { name: 'title', type: 'string', valueName: 'title', description: 'Conversation title' },
          POLICY_OPTION,
          THINKING_OPTION,
        ],
      },
      {
        name: 'update',
        summary: 'Update conversation settings',
        usage: 'ensemble conversations update <id> [--title <title>] [--model <model>] [--agent <agent>] [--policy <policy>] [--thinking <level>] [--pin|--unpin]',
        options: [
          MODEL_OPTION,
          AGENT_OPTION,
          { name: 'title', type: 'string', valueName: 'title', description: 'New title' },
          POLICY_OPTION,
          THINKING_OPTION,
          { name: 'pin', type: 'boolean', description: 'Pin the conversation' },
          { name: 'unpin', type: 'boolean', description: 'Unpin the conversation' },
        ],
      },
      {
        name: 'rename',
        summary: 'Rename a conversation',
        usage: 'ensemble conversations rename <id> <title...>',
      },
      {
        name: 'delete',
        aliases: ['rm'],
        summary: 'Delete a conversation and its container',
        usage: 'ensemble conversations delete <id> [--yes]',
        options: [{ name: 'yes', short: 'y', type: 'boolean', description: 'Skip confirmation' }],
      },
      {
        name: 'end',
        summary: 'Stop the chat container while keeping history',
        usage: 'ensemble conversations end <id>',
      },
      {
        name: 'cancel',
        aliases: ['stop'],
        summary: 'Cancel the active turn in a conversation',
        usage: 'ensemble conversations cancel <id>',
      },
    ],
    defaultSubcommand: 'list',
  },
  {
    name: 'prompt',
    aliases: ['ask', 'send'],
    summary: 'Send one prompt and stream the reply (non-interactive)',
    usage: 'ensemble prompt [text...] [options]',
    description:
      'Creates a new conversation by default, or resumes one with -c. Reads the prompt from stdin when text is omitted or "-".\nAnswer text streams to stdout; thoughts, tool calls, plans, and progress stream to stderr so stdout can be piped cleanly. Use --json for the final structured result.',
    options: [
      { name: 'conversation', short: 'c', type: 'string', valueName: 'id', description: 'Resume an existing conversation' },
      { name: 'continue', type: 'boolean', description: 'Resume the most recently updated conversation' },
      MODEL_OPTION,
      AGENT_OPTION,
      POLICY_OPTION,
      THINKING_OPTION,
      { name: 'title', type: 'string', valueName: 'title', description: 'Title for a newly created conversation' },
      {
        name: 'on-permission',
        type: 'string',
        valueName: 'prompt|allow|deny',
        description: 'How to answer ACP permission requests (default: prompt on TTY, deny otherwise)',
      },
      ...STREAM_OPTIONS,
      { name: 'stdin', type: 'boolean', description: 'Read prompt text from stdin (can be combined with text arguments)' },
    ],
    examples: [
      'ensemble prompt "Summarize this repository"',
      'ensemble prompt -c conv_abc123 "Add tests" --model sandbox-pro',
      'echo "Explain server.ts" | ensemble prompt --json',
    ],
  },
  {
    name: 'tui',
    aliases: ['ui'],
    summary: 'Open the full-screen TUI with remote device control',
    usage: 'ensemble tui',
    description:
      'Launches the full-screen terminal workspace: conversations sidebar, streaming chat, model/agent picker, permissions, workspace files, artifacts, port forwards, settings, admin panel, and local device remote control.\nRunning "ensemble" with no arguments launches this TUI on a TTY.',
    examples: ['ensemble', 'ensemble tui'],
  },
  {
    name: 'chat',
    aliases: ['repl', 'interactive'],
    summary: 'Start a line-based streaming REPL',
    usage: 'ensemble chat [conversationId] [options]',
    description:
      'Opens a streaming terminal chat. Resumes a conversation with a positional id, -c, or --continue; otherwise creates a new one on first prompt.\nType /help inside the REPL for commands; Ctrl+C cancels an active reply or exits when idle.',
    options: [
      { name: 'conversation', short: 'c', type: 'string', valueName: 'id', description: 'Resume an existing conversation' },
      { name: 'continue', type: 'boolean', description: 'Resume the most recently updated conversation' },
      { name: 'new', type: 'boolean', description: 'Force a new conversation' },
      MODEL_OPTION,
      AGENT_OPTION,
      POLICY_OPTION,
      THINKING_OPTION,
      ...STREAM_OPTIONS,
    ],
    examples: ['ensemble chat', 'ensemble chat conv_abc123', 'ensemble chat --continue --model sandbox-fast'],
  },
  {
    name: 'help',
    summary: 'Show help for a command',
    usage: 'ensemble help [command ...]',
  },
  {
    name: 'version',
    summary: 'Print the CLI version',
    usage: 'ensemble version',
  },
];

export interface ParsedFlags {
  [name: string]: string | boolean | undefined;
}

export interface ParsedCli {
  explicitPath: CommandSpec[];
  effectivePath: CommandSpec[];
  args: string[];
  flags: ParsedFlags;
  positionals: string[];
}

interface FlatOption {
  spec: OptionSpec;
  type: 'boolean' | 'string';
}

const LONG_OPTIONS = new Map<string, FlatOption>();
const SHORT_OPTIONS = new Map<string, FlatOption>();

function collectOptions(specs: OptionSpec[] | undefined): void {
  if (!specs) return;
  for (const spec of specs) {
    const existingLong = LONG_OPTIONS.get(spec.name);
    if (!existingLong) LONG_OPTIONS.set(spec.name, { spec, type: spec.type });
    else if (existingLong.type !== spec.type) {
      throw new Error(`Conflicting option type for --${spec.name}`);
    }
    if (spec.short) {
      const existingShort = SHORT_OPTIONS.get(spec.short);
      if (!existingShort) SHORT_OPTIONS.set(spec.short, { spec, type: spec.type });
      else if (existingShort.spec.name !== spec.name) {
        throw new Error(`Conflicting short option -${spec.short}`);
      }
    }
  }
}

function walkCommands(commands: CommandSpec[]): void {
  for (const cmd of commands) {
    collectOptions(cmd.options);
    if (cmd.subcommands) walkCommands(cmd.subcommands);
  }
}

collectOptions(GLOBAL_OPTIONS);
walkCommands(ROOT_COMMANDS);

function findCommand(commands: CommandSpec[], token: string): CommandSpec | undefined {
  const lower = token.toLowerCase();
  return commands.find(
    (cmd) => cmd.name.toLowerCase() === lower || (cmd.aliases ?? []).some((a) => a.toLowerCase() === lower)
  );
}

export function findCommandPath(names: string[]): CommandSpec[] | null {
  const path: CommandSpec[] = [];
  let level = ROOT_COMMANDS;
  for (const name of names) {
    const found = findCommand(level, name);
    if (found) {
      path.push(found);
      level = found.subcommands ?? [];
    } else if (path.length > 0 && path[path.length - 1].defaultSubcommand) {
      const parent = path[path.length - 1];
      const defaultName = parent.defaultSubcommand as string;
      const sub = findCommand(parent.subcommands ?? [], defaultName);
      if (sub) {
        path.push(sub);
        level = sub.subcommands ?? [];
        const nested = findCommand(level, name);
        if (nested) {
          path.push(nested);
          level = nested.subcommands ?? [];
          continue;
        }
      }
      return null;
    } else {
      return null;
    }
  }
  return path;
}

function parseBooleanValue(raw: string, optionName: string): boolean {
  const lower = raw.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw new UsageError(`Option --${optionName} expects a boolean value.`);
}

export function parseArgv(argv: string[]): {
  flags: ParsedFlags;
  positionals: string[];
  raw: string[];
} {
  const flags: ParsedFlags = {};
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=');
      const body = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const inlineValue = eq >= 0 ? token.slice(eq + 1) : undefined;
      const entry = LONG_OPTIONS.get(body);
      if (!entry) {
        throw new UsageError(`Unknown option --${body}. Run "ensemble --help" for usage.`);
      }
      if (entry.type === 'boolean') {
        flags[entry.spec.name] =
          inlineValue === undefined ? true : parseBooleanValue(inlineValue, entry.spec.name);
      } else {
        let value = inlineValue;
        if (value === undefined) {
          if (i + 1 >= argv.length) {
            throw new UsageError(`Option --${body} requires a value.`);
          }
          value = argv[i + 1];
          i += 1;
        }
        flags[entry.spec.name] = value;
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-' && token.length > 1) {
      const chars = token.slice(1);
      for (let j = 0; j < chars.length; j += 1) {
        const ch = chars[j];
        const entry = SHORT_OPTIONS.get(ch);
        if (!entry) {
          throw new UsageError(`Unknown option -${ch}. Run "ensemble --help" for usage.`);
        }
        if (entry.type === 'boolean') {
          flags[entry.spec.name] = true;
          continue;
        }
        let rest = chars.slice(j + 1);
        if (rest.startsWith('=')) rest = rest.slice(1);
        if (!rest) {
          if (i + 1 >= argv.length) {
            throw new UsageError(`Option -${ch} requires a value.`);
          }
          rest = argv[i + 1];
          i += 1;
        }
        flags[entry.spec.name] = rest;
        break;
      }
      continue;
    }
    positionals.push(token);
  }
  return { flags, positionals, raw: argv };
}

function allowedOptionNames(path: CommandSpec[]): Set<string> {
  const allowed = new Set<string>(GLOBAL_OPTIONS.map((o) => o.name));
  for (const cmd of path) {
    for (const opt of cmd.options ?? []) allowed.add(opt.name);
  }
  return allowed;
}

export function parseCli(argv: string[]): ParsedCli {
  const { flags, positionals } = parseArgv(argv);
  if (positionals.length === 0) {
    return { explicitPath: [], effectivePath: [], args: [], flags, positionals };
  }
  const rootCmd = findCommand(ROOT_COMMANDS, positionals[0]);
  if (!rootCmd) {
    throw new UsageError(
      `Unknown command "${positionals[0]}". Run "ensemble --help" for a list of commands.`
    );
  }
  let args = positionals.slice(1);
  const explicitPath: CommandSpec[] = [rootCmd];
  let effectivePath: CommandSpec[] = [rootCmd];

  if (rootCmd.subcommands && rootCmd.subcommands.length > 0) {
    const sub = args.length > 0 ? findCommand(rootCmd.subcommands, args[0]) : undefined;
    if (sub) {
      explicitPath.push(sub);
      effectivePath.push(sub);
      args = args.slice(1);
    } else if (rootCmd.defaultSubcommand) {
      const defaultSub = findCommand(rootCmd.subcommands, rootCmd.defaultSubcommand);
      if (defaultSub) effectivePath.push(defaultSub);
    } else if (args.length > 0) {
      const names = rootCmd.subcommands.map((s) => s.name).join(', ');
      throw new UsageError(
        `Unknown subcommand "${args[0]}" for "ensemble ${rootCmd.name}". Available: ${names}.`
      );
    }
  }

  if (!flags.help) {
    const allowed = allowedOptionNames(effectivePath);
    for (const key of Object.keys(flags)) {
      if (flags[key] === undefined) continue;
      if (!allowed.has(key)) {
        throw new UsageError(
          `Unknown option --${key} for "ensemble ${effectivePath.map((c) => c.name).join(' ')}". Run "ensemble ${effectivePath
            .map((c) => c.name)
            .join(' ')} --help".`
        );
      }
    }
  }

  return { explicitPath, effectivePath, args, flags, positionals };
}

function formatOptionLine(option: OptionSpec): string {
  const short = option.short ? `-${option.short}, ` : '    ';
  const value = option.type === 'string' ? ` <${option.valueName ?? 'value'}>` : '';
  return `${short}--${option.name}${value}`;
}

function renderOptionsTable(options: OptionSpec[]): string {
  return formatTable(
    ['Option', 'Description'],
    options.map((o) => [formatOptionLine(o), o.description]),
    { indent: '  ', compact: true }
  );
}

export function formatRootHelp(theme: Theme): string {
  const lines: string[] = [];
  lines.push('');
  lines.push(`  ${renderWordmark(theme)} ${theme.muted(`· CLI ${VERSION}`)}`);
  lines.push(`  ${theme.muted('Many agents. One workspace.')}`);
  lines.push('');
  lines.push(
    `  ${theme.slate(
      'Terminal client for Ensemble — self-hosted, multi-user AI workspace for official ACP harnesses and direct APIs.'
    )}`
  );
  lines.push('');
  lines.push(theme.cyan(theme.bold('  Usage')));
  lines.push('    ensemble [global options] <command> [options]');
  lines.push('    ensemble                      Open the full-screen TUI (on a TTY)');
  lines.push('');
  lines.push(theme.cyan(theme.bold('  Commands')));
  const commandRows = ROOT_COMMANDS.map((cmd) => {
    const alias = cmd.aliases?.length ? theme.muted(` (${cmd.aliases.join(', ')})`) : '';
    return [`${cmd.name}${alias}`, cmd.summary];
  });
  lines.push(formatTable(['Command', 'Description'], commandRows, { indent: '  ', compact: true }));
  lines.push('');
  lines.push(theme.cyan(theme.bold('  Global options')));
  lines.push(renderOptionsTable(GLOBAL_OPTIONS));
  lines.push('');
  lines.push(theme.cyan(theme.bold('  Examples')));
  lines.push('    ensemble login alice');
  lines.push('    ensemble models --provider Ensemble');
  lines.push('    ensemble prompt "Plan a small web app" --model sandbox-pro');
  lines.push('    ensemble tui');
  lines.push('    ensemble chat conv_abc123');
  lines.push('    echo "Summarize README" | ensemble prompt --json');
  lines.push('');
  lines.push(
    `  ${theme.muted('Environment: ENSEMBLE_SERVER, ENSEMBLE_SESSION, ENSEMBLE_COOKIE, ENSEMBLE_PASSWORD, ENSEMBLE_CONFIG_DIR, NO_COLOR')}`
  );
  lines.push(`  ${theme.muted('Inspired by T3 Code and LibreChat.')}`);
  lines.push('');
  return lines.join('\n');
}

export function formatCommandHelp(path: CommandSpec[], theme: Theme): string {
  if (path.length === 0) return formatRootHelp(theme);
  const cmd = path[path.length - 1];
  const commandPath = path.map((c) => c.name).join(' ');
  const lines: string[] = [];
  lines.push('');
  lines.push(`  ${renderWordmark(theme)} ${theme.muted('·')} ${theme.bold(commandPath)}`);
  lines.push('');
  lines.push(`  ${theme.slate(cmd.summary)}`);
  if (cmd.description) {
    lines.push('');
    for (const descLine of cmd.description.split('\n')) {
      lines.push(`  ${descLine}`);
    }
  }
  lines.push('');
  lines.push(theme.cyan(theme.bold('  Usage')));
  lines.push(`    ${cmd.usage}`);
  if (cmd.aliases?.length) {
    lines.push(`    ${theme.muted(`Aliases: ${cmd.aliases.join(', ')}`)}`);
  }
  if (cmd.subcommands?.length) {
    lines.push('');
    lines.push(theme.cyan(theme.bold('  Subcommands')));
    lines.push(
      formatTable(
        ['Subcommand', 'Description'],
        cmd.subcommands.map((sub) => [sub.name, sub.summary]),
        { indent: '  ', compact: true }
      )
    );
  }
  const defaultSub = cmd.defaultSubcommand
    ? cmd.subcommands?.find((sub) => sub.name === cmd.defaultSubcommand)
    : undefined;
  const optionSpecs = [...(cmd.options ?? [])];
  let optionsLabel = '  Options';
  if (optionSpecs.length === 0 && defaultSub?.options?.length) {
    optionSpecs.push(...defaultSub.options);
    optionsLabel = `  Options (default: ${defaultSub.name})`;
  }
  if (optionSpecs.length > 0) {
    lines.push('');
    lines.push(theme.cyan(theme.bold(optionsLabel)));
    lines.push(renderOptionsTable(optionSpecs));
  }
  lines.push('');
  lines.push(theme.cyan(theme.bold('  Global options')));
  lines.push(renderOptionsTable(GLOBAL_OPTIONS));
  if (cmd.examples?.length) {
    lines.push('');
    lines.push(theme.cyan(theme.bold('  Examples')));
    for (const example of cmd.examples) lines.push(`    ${example}`);
  }
  lines.push('');
  return lines.join('\n');
}
