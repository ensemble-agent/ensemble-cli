import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseArgv, parseCli, findCommandPath, formatRootHelp, formatCommandHelp } = await import(
  '../dist/args.js'
);
const { createTheme } = await import('../dist/format.js');
const { UsageError } = await import('../dist/errors.js');

test('parseCli parses global flags, command options, positional args and aliases', () => {
  const parsed = parseCli([
    '--server',
    'http://localhost:3001',
    '--json',
    'prompt',
    'hello',
    'world',
    '--model',
    'sandbox',
    '-c',
    'conv_1',
  ]);
  assert.equal(parsed.explicitPath[0].name, 'prompt');
  assert.deepEqual(parsed.args, ['hello', 'world']);
  assert.equal(parsed.flags.server, 'http://localhost:3001');
  assert.equal(parsed.flags.json, true);
  assert.equal(parsed.flags.model, 'sandbox');
  assert.equal(parsed.flags.conversation, 'conv_1');

  const chat = parseCli(['chats', 'ls', '--json']);
  assert.deepEqual(
    chat.explicitPath.map((c) => c.name),
    ['conversations', 'list']
  );
  assert.equal(chat.flags.json, true);

  const defaultList = parseCli(['conversations']);
  assert.deepEqual(
    defaultList.explicitPath.map((c) => c.name),
    ['conversations']
  );
  assert.deepEqual(
    defaultList.effectivePath.map((c) => c.name),
    ['conversations', 'list']
  );

  const modelsAll = parseCli(['models', '--all', '--provider', 'Ensemble']);
  assert.deepEqual(
    modelsAll.effectivePath.map((c) => c.name),
    ['models', 'list']
  );
  assert.equal(modelsAll.flags.all, true);
  assert.equal(modelsAll.flags.provider, 'Ensemble');

  const modelsUse = parseCli(['model', 'use', 'sandbox-pro']);
  assert.deepEqual(
    modelsUse.explicitPath.map((c) => c.name),
    ['models', 'use']
  );
  assert.deepEqual(modelsUse.args, ['sandbox-pro']);
});

test('parseArgv handles short flags, inline values, clustering and --', () => {
  const parsed = parseArgv([
    '-qs',
    'http://x',
    '--title=My Chat',
    '--json=false',
    'prompt',
    '--',
    '-not-a-flag',
  ]);
  assert.equal(parsed.flags.quiet, true);
  assert.equal(parsed.flags.server, 'http://x');
  assert.equal(parsed.flags.title, 'My Chat');
  assert.equal(parsed.flags.json, false);
  assert.deepEqual(parsed.positionals, ['prompt', '-not-a-flag']);

  const attached = parseArgv(['-m', 'gpt-5', '-c=conv_2', 'prompt', 'hi']);
  assert.equal(attached.flags.model, 'gpt-5');
  assert.equal(attached.flags.conversation, 'conv_2');

  const cluster = parseArgv(['-q', '-s', 'http://x', 'health']);
  assert.equal(cluster.flags.quiet, true);
  assert.equal(cluster.flags.server, 'http://x');
});

test('parseCli rejects unknown options, commands, subcommands and cross-command options', () => {
  assert.throws(() => parseCli(['--nope']), (err) => err instanceof UsageError && err.exitCode === 2);
  assert.throws(() => parseCli(['frobnicate']), /Unknown command/);
  assert.throws(() => parseCli(['config', 'explode']), /Unknown subcommand/);
  assert.throws(() => parseCli(['models', 'use', 'x', '--all']), /Unknown option --all/);
  assert.throws(() => parseCli(['prompt', '--server']), /requires a value/);
  assert.throws(() => parseArgv(['-z']), /Unknown option -z/);
});

test('findCommandPath resolves aliases and help output is branded and useful', () => {
  const theme = createTheme(false);
  const root = formatRootHelp(theme);
  assert.match(root, /Ensemble/);
  assert.match(root, /Many agents\. One workspace\./);
  assert.match(root, /prompt/);
  assert.match(root, /Inspired by T3 Code and LibreChat\./);

  const modelsPath = findCommandPath(['models']);
  assert.deepEqual(
    modelsPath?.map((c) => c.name),
    ['models']
  );
  const modelsHelp = formatCommandHelp(modelsPath ?? [], theme);
  assert.match(modelsHelp, /Options \(default: list\)/);
  assert.match(modelsHelp, /--provider <group>/);
  assert.match(modelsHelp, /use/);

  const deletePath = findCommandPath(['conversations', 'delete']);
  const deleteHelp = formatCommandHelp(deletePath ?? [], theme);
  assert.match(deleteHelp, /ensemble conversations delete <id> \[--yes\]/);
  assert.match(deleteHelp, /-y, --yes/);

  assert.equal(findCommandPath(['not-a-command']), null);
});
