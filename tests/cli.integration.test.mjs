import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeEnsembleServer } from './fake-server.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cliPath = join(repoRoot, 'dist', 'cli.js');
let fake;
const tempDirs = [];

before(async () => {
  fake = await startFakeEnsembleServer();
});

after(async () => {
  await fake?.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshConfigDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-cli-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

function runCli(args, options = {}) {
  const env = { ...process.env };
  for (const key of [
    'ENSEMBLE_SERVER',
    'ENSEMBLE_SESSION',
    'ENSEMBLE_COOKIE',
    'ENSEMBLE_PASSWORD',
    'FORCE_COLOR',
  ]) {
    delete env[key];
  }
  env.ENSEMBLE_CONFIG_DIR = options.configDir ?? freshConfigDir();
  env.NO_COLOR = '1';
  if (options.env) Object.assign(env, options.env);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, options.timeoutMs ?? 20_000);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });
}

async function loginAlice(configDir) {
  const res = await runCli(['--server', fake.url, 'login', 'alice', '--password', 'secret123'], {
    configDir,
  });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Signed in as alice/);
}

test('register, config, models, and logout flow works end to end', async () => {
  const dir = freshConfigDir();
  const reg = await runCli(
    [
      '--server',
      fake.url,
      'register',
      '--username',
      'bob',
      '--email',
      'bob@example.com',
      '--password',
      'secret123',
      '--json',
    ],
    { configDir: dir }
  );
  assert.equal(reg.code, 0, reg.stderr);
  const regJson = JSON.parse(reg.stdout);
  assert.equal(regJson.user.username, 'bob');
  assert.equal(regJson.server, fake.url);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'credentials.json')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).serverUrl, fake.url);

  const who = await runCli(['whoami', '--json'], { configDir: dir });
  assert.equal(who.code, 0, who.stderr);
  const whoJson = JSON.parse(who.stdout);
  assert.equal(whoJson.user.username, 'bob');
  assert.equal(whoJson.server, fake.url);

  const models = await runCli(['models', '--json'], { configDir: dir });
  assert.equal(models.code, 0, models.stderr);
  const modelList = JSON.parse(models.stdout);
  assert.deepEqual(
    modelList.map((m) => m.id),
    ['model-ensemble-sandbox-pro', 'agent-review']
  );
  const allModels = await runCli(['models', '--all', '--json'], { configDir: dir });
  assert.equal(JSON.parse(allModels.stdout).length, 3);
  const agents = await runCli(['models', '--agents', '--json'], { configDir: dir });
  assert.deepEqual(
    JSON.parse(agents.stdout).map((m) => m.id),
    ['agent-review']
  );
  const provider = await runCli(['models', '--provider', 'Ensemble', '--json'], { configDir: dir });
  assert.deepEqual(
    JSON.parse(provider.stdout).map((m) => m.id),
    ['model-ensemble-sandbox-pro']
  );
  const provider2 = await runCli(['models', '--provider', 'Your Agents', '--json'], { configDir: dir });
  assert.deepEqual(
    JSON.parse(provider2.stdout).map((m) => m.id),
    ['agent-review']
  );

  const modelText = await runCli(['models'], { configDir: dir });
  assert.equal(modelText.code, 0);
  assert.match(modelText.stdout, /Ensemble\n/);
  assert.match(modelText.stdout, /Your Agents/);

  const show = await runCli(['models', 'show', 'Review Agent', '--json'], { configDir: dir });
  assert.equal(show.code, 0, show.stderr);
  assert.equal(JSON.parse(show.stdout).id, 'agent-review');

  const use = await runCli(['models', 'use', 'Review Agent'], { configDir: dir });
  assert.equal(use.code, 0, use.stderr);
  assert.match(use.stdout, /Default model set to Review Agent \(agent-review\)/);
  const getModel = await runCli(['config', 'get', 'model'], { configDir: dir });
  assert.equal(getModel.stdout.trim(), 'agent-review');

  const commands = await runCli(['models', 'commands', 'sandbox-pro', '--json'], { configDir: dir });
  assert.equal(commands.code, 0, commands.stderr);
  assert.equal(JSON.parse(commands.stdout).length, 2);

  assert.equal((await runCli(['config', 'set', 'policy', 'auto-read'], { configDir: dir })).code, 0);
  assert.equal((await runCli(['config', 'get', 'policy'], { configDir: dir })).stdout.trim(), 'auto-read');
  assert.equal((await runCli(['config', 'set', 'thinking', 'low'], { configDir: dir })).code, 0);
  assert.equal((await runCli(['config', 'get', 'thinking'], { configDir: dir })).stdout.trim(), 'low');
  assert.equal((await runCli(['config', 'unset', 'thinking'], { configDir: dir })).code, 0);
  assert.equal((await runCli(['config', 'get', 'thinking'], { configDir: dir })).stdout.trim(), '');
  assert.equal((await runCli(['config', 'set', 'policy', 'nope'], { configDir: dir })).code, 2);
  assert.equal((await runCli(['config', 'set', 'color', 'always'], { configDir: dir })).code, 0);
  assert.equal((await runCli(['config', 'get', 'color'], { configDir: dir })).stdout.trim(), 'always');
  assert.equal((await runCli(['config', 'set', 'color', 'auto'], { configDir: dir })).code, 0);

  const paths = await runCli(['config', 'path', '--json'], { configDir: dir });
  assert.equal(paths.code, 0);
  assert.equal(JSON.parse(paths.stdout).configPath, join(dir, 'config.json'));
  assert.equal(JSON.parse(paths.stdout).credentialsPath, join(dir, 'credentials.json'));
  const credPath = await runCli(['config', 'path', '--credentials'], { configDir: dir });
  assert.equal(credPath.stdout.trim(), join(dir, 'credentials.json'));

  const configShow = await runCli(['config', '--json'], { configDir: dir });
  assert.equal(configShow.code, 0);
  const configJson = JSON.parse(configShow.stdout);
  assert.equal(configJson.session.signedIn, true);
  assert.equal(configJson.session.username, 'bob');
  assert.equal(configJson.serverUrl, fake.url);

  const missing = await runCli(['models', 'use', 'missing-model'], { configDir: dir });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No matching/);

  const logout = await runCli(['logout'], { configDir: dir });
  assert.equal(logout.code, 0, logout.stderr);
  assert.match(logout.stdout, /Signed out/);
  const afterLogout = await runCli(['whoami'], { configDir: dir });
  assert.equal(afterLogout.code, 3);
  assert.match(afterLogout.stderr, /Not signed in/);
});

test('login handles bad credentials, env password, and server persistence', async () => {
  const dir = freshConfigDir();
  const notLoggedIn = await runCli(['--server', fake.url, 'whoami'], { configDir: dir });
  assert.equal(notLoggedIn.code, 3);

  const bad = await runCli(['--server', fake.url, 'login', 'alice', '--password', 'wrong'], {
    configDir: dir,
  });
  assert.equal(bad.code, 3);
  assert.match(bad.stderr, /Login failed: Invalid credentials/);

  const envDir = freshConfigDir();
  const envLogin = await runCli(['login', 'alice'], {
    configDir: envDir,
    env: { ENSEMBLE_SERVER: fake.url, ENSEMBLE_PASSWORD: 'secret123' },
  });
  assert.equal(envLogin.code, 0, envLogin.stderr);
  const who = await runCli(['whoami'], { configDir: envDir });
  assert.equal(who.code, 0);
  assert.match(who.stdout, /alice \(admin\)/);
  assert.equal(
    JSON.parse(readFileSync(join(envDir, 'config.json'), 'utf8')).serverUrl,
    fake.url
  );
  const logout = await runCli(['logout'], { configDir: envDir });
  assert.equal(logout.code, 0);
  assert.equal(JSON.parse(readFileSync(join(envDir, 'credentials.json'), 'utf8')).sessions[fake.url], undefined);
});

test('prompt streams thoughts, tools, plans, permission requests, stdin, and JSON results', async () => {
  const dir = freshConfigDir();
  await loginAlice(dir);

  const first = await runCli(
    ['prompt', 'Hello there', '--on-permission', 'allow', '--json'],
    { configDir: dir }
  );
  assert.equal(first.code, 0, first.stderr);
  const firstResult = JSON.parse(first.stdout);
  assert.match(firstResult.conversationId, /^conv_fake_/);
  assert.equal(firstResult.content, 'Echo: Hello there');
  assert.equal(firstResult.thought, 'Thinking about the request.');
  assert.equal(firstResult.toolCalls.length, 1);
  assert.equal(firstResult.toolCalls[0].status, 'completed');
  assert.equal(firstResult.plan.length, 2);
  assert.equal(firstResult.stopReason, 'end_turn');
  assert.equal(firstResult.error, null);
  assert.equal(firstResult.cancelled, false);
  assert.equal(firstResult.modelEntryId, 'model-ensemble-sandbox-pro');
  const recordedPrompt = fake.state.prompts.at(-1);
  assert.equal(recordedPrompt.content, 'Hello there');
  assert.equal(recordedPrompt.modelEntryId, 'model-ensemble-sandbox-pro');
  assert.equal(recordedPrompt.permissionPolicy, 'ask');

  const allowed = await runCli(
    ['prompt', 'Please permission', '--on-permission', 'allow', '--json'],
    { configDir: dir }
  );
  assert.equal(allowed.code, 0, allowed.stderr);
  const allowedJson = JSON.parse(allowed.stdout);
  assert.match(allowedJson.content, /Permission approved\.Echo: Please permission/);
  assert.equal(allowedJson.permissions.length, 1);
  assert.equal(allowedJson.permissions[0].status, 'resolved');
  assert.equal(allowedJson.permissions[0].selectedOptionId, 'allow_once');
  assert.equal(fake.state.permissionResponses.at(-1).optionId, 'allow_once');

  const denied = await runCli(['prompt', 'Please permission', '--on-permission', 'deny'], {
    configDir: dir,
  });
  assert.equal(denied.code, 0, denied.stderr);
  assert.match(denied.stdout, /Permission declined\.\s*Echo: Please permission/);
  assert.match(denied.stderr, /auto-declined: Verify permission gate \(Decline\)/);
  assert.match(denied.stderr, /\[thinking\]/);
  assert.match(denied.stderr, /Plan/);
  assert.match(denied.stderr, /Inspect workspace file/);
  assert.doesNotMatch(denied.stdout, /auto-declined|\[thinking\]|Inspect workspace file/);
  assert.equal(fake.state.permissionResponses.at(-1).optionId, 'reject_once');

  const defaultDeny = await runCli(['prompt', 'Please permission', '--json'], { configDir: dir });
  assert.equal(defaultDeny.code, 0, defaultDeny.stderr);
  assert.match(JSON.parse(defaultDeny.stdout).content, /Permission declined/);
  assert.equal(fake.state.permissionResponses.at(-1).optionId, 'reject_once');

  const fromStdin = await runCli(['prompt', '--json'], { configDir: dir, input: 'From stdin' });
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  assert.equal(JSON.parse(fromStdin.stdout).content, 'Echo: From stdin');

  const combined = await runCli(['prompt', '--stdin', 'Prefix', '--json'], {
    configDir: dir,
    input: 'Suffix',
  });
  assert.equal(combined.code, 0, combined.stderr);
  assert.equal(JSON.parse(combined.stdout).content, 'Echo: Prefix\nSuffix');

  const dash = await runCli(['prompt', '-', '--json'], { configDir: dir, input: 'Dash input' });
  assert.equal(dash.code, 0, dash.stderr);
  assert.match(JSON.parse(dash.stdout).content, /Echo: Dash input/);

  const resumed = await runCli(
    ['prompt', '-c', firstResult.conversationId, 'Second turn', '--json'],
    { configDir: dir }
  );
  assert.equal(resumed.code, 0, resumed.stderr);
  const resumedJson = JSON.parse(resumed.stdout);
  assert.equal(resumedJson.conversationId, firstResult.conversationId);
  assert.equal(resumedJson.content, 'Echo: Second turn');
  const detail = fake.state.messages.get(firstResult.conversationId);
  assert.equal(detail.length, 4);

  await new Promise((r) => setTimeout(r, 10));
  const latest = await runCli(['prompt', '--continue', 'Latest turn', '--json'], { configDir: dir });
  assert.equal(latest.code, 0, latest.stderr);
  assert.match(JSON.parse(latest.stdout).content, /Echo: Latest turn/);

  const quiet = await runCli(['prompt', 'Quiet answer', '--quiet'], { configDir: dir });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.stdout.trim(), 'Echo: Quiet answer');
  assert.equal(quiet.stderr.trim(), '');

  const noMeta = await runCli(
    ['prompt', 'No meta', '--no-thoughts', '--no-tools'],
    { configDir: dir }
  );
  assert.equal(noMeta.code, 0, noMeta.stderr);
  assert.equal(noMeta.stdout.trim(), 'Echo: No meta');
  assert.doesNotMatch(noMeta.stderr, /\[thinking\]|Inspect workspace file|Plan/);

  const empty = await runCli(['prompt'], { configDir: dir });
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /Prompt text cannot be empty/);

  const badModel = await runCli(['prompt', 'Hi', '--model', 'missing-model'], { configDir: dir });
  assert.equal(badModel.code, 2);
  assert.match(badModel.stderr, /No matching model/);

  const badPolicy = await runCli(['prompt', 'Hi', '--policy', 'wat'], { configDir: dir });
  assert.equal(badPolicy.code, 2);
  assert.match(badPolicy.stderr, /Invalid permission policy/);
});

test('conversation management commands work and validate destructive actions', async () => {
  const dir = freshConfigDir();
  await loginAlice(dir);

  const created = await runCli(
    [
      'conversations',
      'new',
      '--title',
      'Test Chat',
      '--model',
      'sandbox-pro',
      '--policy',
      'ask',
      '--thinking',
      'high',
      '--json',
    ],
    { configDir: dir }
  );
  assert.equal(created.code, 0, created.stderr);
  const conv = JSON.parse(created.stdout);
  assert.equal(conv.title, 'Test Chat');
  assert.equal(conv.modelEntryId, 'model-ensemble-sandbox-pro');
  assert.equal(conv.permissionPolicy, 'ask');
  assert.equal(conv.thinkingLevel, 'high');

  const updated = await runCli(
    [
      'conversations',
      'update',
      conv.id,
      '--title',
      'Renamed',
      '--policy',
      'auto-read',
      '--thinking',
      'low',
      '--pin',
      '--json',
    ],
    { configDir: dir }
  );
  assert.equal(updated.code, 0, updated.stderr);
  const updatedJson = JSON.parse(updated.stdout);
  assert.equal(updatedJson.title, 'Renamed');
  assert.equal(updatedJson.permissionPolicy, 'auto-read');
  assert.equal(updatedJson.thinkingLevel, 'low');
  assert.equal(updatedJson.pinned, true);

  const renamed = await runCli(['conversations', 'rename', conv.id, 'Final Name', '--json'], {
    configDir: dir,
  });
  assert.equal(renamed.code, 0, renamed.stderr);
  assert.equal(JSON.parse(renamed.stdout).title, 'Final Name');

  const unpinned = await runCli(['conversations', 'update', conv.id, '--unpin', '--json'], {
    configDir: dir,
  });
  assert.equal(unpinned.code, 0, unpinned.stderr);
  assert.equal(JSON.parse(unpinned.stdout).pinned, false);

  const noChange = await runCli(['conversations', 'update', conv.id], { configDir: dir });
  assert.equal(noChange.code, 2);
  assert.match(noChange.stderr, /No changes specified/);

  const listed = await runCli(['conversations', 'list', '--json'], { configDir: dir });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).find((c) => c.id === conv.id).title, 'Final Name');
  const listText = await runCli(['conversations', 'ls'], { configDir: dir });
  assert.equal(listText.code, 0);
  assert.match(listText.stdout, /Final Name/);
  assert.match(listText.stdout, /Ensemble Sandbox Pro/);

  await runCli(['prompt', '-c', conv.id, 'Hello history', '--json'], { configDir: dir });
  const shown = await runCli(['conversations', 'show', conv.id], { configDir: dir });
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /Final Name/);
  assert.match(shown.stdout, /Hello history/);
  assert.match(shown.stdout, /Resume with: ensemble chat/);
  const shownJson = await runCli(['conversations', 'show', conv.id, '--json'], { configDir: dir });
  assert.equal(JSON.parse(shownJson.stdout).messages.length, 2);

  const ended = await runCli(['conversations', 'end', conv.id, '--json'], { configDir: dir });
  assert.equal(ended.code, 0, ended.stderr);
  const endedJson = JSON.parse(ended.stdout);
  assert.equal(endedJson.containerStatus, 'stopped');
  assert.equal(typeof endedJson.endedAt, 'number');

  const cancel = await runCli(['conversations', 'cancel', conv.id, '--json'], { configDir: dir });
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.deepEqual(JSON.parse(cancel.stdout), { id: conv.id, requested: false, running: false });

  const second = await runCli(['conversations', 'new', '--json'], { configDir: dir });
  const secondConv = JSON.parse(second.stdout);
  const refused = await runCli(['conversations', 'delete', secondConv.id], { configDir: dir });
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /Refusing to delete without --yes/);
  const deleted = await runCli(['conversations', 'delete', secondConv.id, '--yes', '--json'], {
    configDir: dir,
  });
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.equal(JSON.parse(deleted.stdout).ok, true);

  const missingShow = await runCli(['conversations', 'show', 'conv_missing'], { configDir: dir });
  assert.equal(missingShow.code, 1);
  assert.match(missingShow.stderr, /Conversation not found/);

  const badNew = await runCli(['conversations', 'new', '--model', 'nope'], { configDir: dir });
  assert.equal(badNew.code, 2);
});

test('help, version, health, usage and connection errors have sensible exit codes', async () => {
  const dir = freshConfigDir();
  const version = await runCli(['--version'], { configDir: dir });
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^ensemble \d+\.\d+\.\d+/);
  const versionCmd = await runCli(['version'], { configDir: dir });
  assert.equal(versionCmd.code, 0);
  assert.match(versionCmd.stdout, /^ensemble /);

  const help = await runCli(['--help'], { configDir: dir });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Many agents\. One workspace\./);
  const promptHelp = await runCli(['prompt', '--help'], { configDir: dir });
  assert.equal(promptHelp.code, 0);
  assert.match(promptHelp.stdout, /--on-permission/);
  const commandHelp = await runCli(['help', 'conversations', 'show'], { configDir: dir });
  assert.equal(commandHelp.code, 0);
  assert.match(commandHelp.stdout, /ensemble conversations show <id>/);
  const badHelp = await runCli(['help', 'nope'], { configDir: dir });
  assert.equal(badHelp.code, 2);

  const bare = await runCli([], { configDir: dir });
  assert.equal(bare.code, 2);
  assert.match(bare.stdout, /Commands/);

  const unknown = await runCli(['frobnicate'], { configDir: dir });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command/);
  const unknownOpt = await runCli(['health', '--wat'], { configDir: dir });
  assert.equal(unknownOpt.code, 2);
  assert.match(unknownOpt.stderr, /Unknown option/);

  const health = await runCli(['--server', fake.url, 'health', '--json'], { configDir: dir });
  assert.equal(health.code, 0, health.stderr);
  assert.equal(JSON.parse(health.stdout).ok, true);
  const healthText = await runCli(['--server', fake.url, 'health'], { configDir: dir });
  assert.equal(healthText.code, 0);
  assert.match(healthText.stdout, /Status\s+ok/);
  assert.match(healthText.stdout, /Docker\s+unavailable/);

  const offline = await runCli(['--server', 'http://127.0.0.1:1', 'health'], { configDir: dir });
  assert.equal(offline.code, 4);
  assert.match(offline.stderr, /Could not reach Ensemble server/);

  const noAuth = await runCli(['--server', fake.url, 'prompt', 'Hello'], { configDir: dir });
  assert.equal(noAuth.code, 3);
  assert.match(noAuth.stderr, /Not signed in/);
});
