#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT_COMMANDS,
  formatCommandHelp,
  formatRootHelp,
  parseCli,
  type CommandSpec,
  type ParsedCli,
} from './args.js';
import { createTheme, shouldUseColor } from './format.js';
import { createContext, ensureNoArgs } from './context.js';
import { CliError, EXIT, UsageError } from './errors.js';
import { VERSION } from './version.js';
import {
  runHealth,
  runLogin,
  runLogout,
  runRegister,
  runWhoami,
} from './commands/auth.js';
import {
  runConfigGet,
  runConfigPath,
  runConfigSet,
  runConfigShow,
  runConfigUnset,
} from './commands/config.js';
import {
  runModelsCommands,
  runModelsList,
  runModelsShow,
  runModelsUse,
} from './commands/models.js';
import {
  runConversationsCancel,
  runConversationsDelete,
  runConversationsEnd,
  runConversationsList,
  runConversationsNew,
  runConversationsRename,
  runConversationsShow,
  runConversationsUpdate,
} from './commands/conversations.js';
import { runPrompt } from './commands/prompt.js';
import { runChat } from './repl.js';
import { runTui } from './tui/app.js';

function helpTheme(flags: ParsedCli['flags']) {
  const mode = flags['no-color'] ? 'never' : flags.color ? 'always' : 'auto';
  return createTheme(shouldUseColor(mode, Boolean(process.stdout.isTTY)));
}

function printRootHelp(flags: ParsedCli['flags']): void {
  process.stdout.write(formatRootHelp(helpTheme(flags)));
}

function resolveHelpPath(args: string[]): CommandSpec[] {
  if (args.length === 0) return [];
  const path: CommandSpec[] = [];
  let commands: CommandSpec[] = ROOT_COMMANDS;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    const found = commands.find(
      (cmd) =>
        cmd.name.toLowerCase() === token.toLowerCase() ||
        (cmd.aliases ?? []).some((alias) => alias.toLowerCase() === token.toLowerCase())
    );
    if (!found) {
      throw new UsageError(`Unknown command "${args.join(' ')}".`);
    }
    path.push(found);
    commands = found.subcommands ?? [];
    if (commands.length === 0 && i < args.length - 1) {
      throw new UsageError(`Unknown command "${args.join(' ')}".`);
    }
  }
  return path;
}

async function dispatch(
  ctx: ReturnType<typeof createContext>,
  parsed: ParsedCli
): Promise<number> {
  const root = parsed.explicitPath[0];
  const sub = parsed.explicitPath.length > 1 ? parsed.explicitPath[1] : null;
  const effectiveSub =
    parsed.effectivePath.length > 1 ? parsed.effectivePath[parsed.effectivePath.length - 1] : null;
  const { args, flags } = parsed;

  switch (root.name) {
    case 'login':
      return runLogin(ctx, args, flags);
    case 'register':
      return runRegister(ctx, args, flags);
    case 'logout':
      ensureNoArgs(args, 'logout');
      return runLogout(ctx);
    case 'whoami':
      ensureNoArgs(args, 'whoami');
      return runWhoami(ctx);
    case 'health':
      ensureNoArgs(args, 'health');
      return runHealth(ctx);
    case 'config':
      if (!sub) return runConfigShow(ctx, args);
      switch (sub.name) {
        case 'get':
          return runConfigGet(ctx, args);
        case 'set':
          return runConfigSet(ctx, args);
        case 'unset':
          return runConfigUnset(ctx, args);
        case 'path':
          return runConfigPath(ctx, args, flags);
        default:
          throw new UsageError(`Unknown config subcommand "${sub.name}".`);
      }
    case 'models': {
      const name = effectiveSub?.name ?? 'list';
      switch (name) {
        case 'list':
          return runModelsList(ctx, args, flags);
        case 'use':
          return runModelsUse(ctx, args);
        case 'show':
          return runModelsShow(ctx, args, flags);
        case 'commands':
          return runModelsCommands(ctx, args);
        default:
          throw new UsageError(`Unknown models subcommand "${name}".`);
      }
    }
    case 'conversations': {
      const name = effectiveSub?.name ?? 'list';
      switch (name) {
        case 'list':
          return runConversationsList(ctx, args);
        case 'show':
          return runConversationsShow(ctx, args);
        case 'new':
          return runConversationsNew(ctx, args, flags);
        case 'update':
          return runConversationsUpdate(ctx, args, flags);
        case 'rename':
          return runConversationsRename(ctx, args);
        case 'delete':
          return runConversationsDelete(ctx, args, flags);
        case 'end':
          return runConversationsEnd(ctx, args);
        case 'cancel':
          return runConversationsCancel(ctx, args);
        default:
          throw new UsageError(`Unknown conversations subcommand "${name}".`);
      }
    }
    case 'prompt':
      return runPrompt(ctx, args, flags);
    case 'chat':
      return runChat(ctx, args, flags);
    case 'tui':
      ensureNoArgs(args, 'tui');
      return runTui(ctx, flags);
    case 'help': {
      if (flags.help) {
        printRootHelp(flags);
        return EXIT.OK;
      }
      const path = resolveHelpPath(args);
      const theme = helpTheme(flags);
      process.stdout.write(
        path.length === 0 ? formatRootHelp(theme) : formatCommandHelp(path, theme)
      );
      return EXIT.OK;
    }
    case 'version':
      ensureNoArgs(args, 'version');
      process.stdout.write(`ensemble ${VERSION}\n`);
      return EXIT.OK;
    default:
      throw new UsageError(`Unknown command "${root.name}".`);
  }
}

export async function main(argv: string[]): Promise<number> {
  let parsed: ParsedCli | null = null;
  try {
    parsed = parseCli(argv);
  } catch (err) {
    if (err instanceof CliError) {
      const theme = createTheme(
        shouldUseColor('auto', Boolean(process.stderr.isTTY) && process.env.NO_COLOR === undefined)
      );
      process.stderr.write(`${theme.danger('Error:')} ${err.message}\n`);
      if (err instanceof UsageError) {
        process.stderr.write('Run "ensemble --help" for usage.\n');
      }
      return err.exitCode;
    }
    throw err;
  }

  const { flags, positionals, explicitPath } = parsed;

  if (flags.version) {
    process.stdout.write(`ensemble ${VERSION}\n`);
    return EXIT.OK;
  }

  if (positionals.length === 0) {
    if (flags.help) {
      printRootHelp(flags);
      return EXIT.OK;
    }
    if (process.stdin.isTTY) {
      try {
        const ctx = createContext(flags);
        return await runTui(ctx, flags);
      } catch (err) {
        return handleError(err, flags);
      }
    }
    printRootHelp(flags);
    return EXIT.USAGE;
  }

  if (flags.help && explicitPath.length > 0) {
    const theme = helpTheme(flags);
    process.stdout.write(formatCommandHelp(explicitPath, theme));
    return EXIT.OK;
  }

  try {
    const ctx = createContext(flags);
    return await dispatch(ctx, parsed);
  } catch (err) {
    return handleError(err, flags);
  }
}

function handleError(err: unknown, flags: ParsedCli['flags']): number {
  const theme = createTheme(
    shouldUseColor(
      flags['no-color'] ? 'never' : flags.color ? 'always' : 'auto',
      Boolean(process.stderr.isTTY)
    )
  );
  if (err instanceof CliError) {
    process.stderr.write(`${theme.danger('Error:')} ${err.message}\n`);
    if (err instanceof UsageError && !/Usage:/.test(err.message)) {
      process.stderr.write('Run "ensemble --help" for usage.\n');
    }
    return err.exitCode;
  }
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${theme.danger('Error:')} ${message}\n`);
  if (process.env.ENSEMBLE_DEBUG && err instanceof Error && err.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  return EXIT.ERROR;
}

function isEntrypoint(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    try {
      const entry = process.argv[1];
      return Boolean(entry) && resolvePath(fileURLToPath(import.meta.url)) === resolvePath(entry);
    } catch {
      return false;
    }
  }
}

if (isEntrypoint()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exitCode = EXIT.ERROR;
    });
}
