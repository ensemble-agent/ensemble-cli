import { test } from 'node:test';
import assert from 'node:assert/strict';

const { handlePermissionRequest } = await import('../dist/permissions.js');
const { createTheme } = await import('../dist/format.js');

function permission(overrides = {}) {
  return {
    requestId: 'perm_1',
    sessionId: 'sess_1',
    toolCall: {
      toolCallId: 'call_1',
      title: 'Run shell command',
      name: 'terminal/exec',
      kind: 'execute',
      rawInput: { command: 'echo hi' },
    },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow in session', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Decline', kind: 'reject_once' },
    ],
    status: 'pending',
    ...overrides,
  };
}

test('prompt mode renders options, retries invalid input, and returns selected option', async () => {
  const output = [];
  const answers = ['maybe', '2'];
  const result = await handlePermissionRequest({
    permission: permission(),
    theme: createTheme(false),
    write: (text) => output.push(text),
    askLine: async () => answers.shift() ?? null,
    mode: 'prompt',
  });
  assert.deepEqual(result, { optionId: 'allow_always' });
  const text = output.join('');
  assert.match(text, /Permission required: Run shell command/);
  assert.match(text, /1\) Allow once \(allow_once\)/);
  assert.match(text, /2\) Allow in session \(allow_always\)/);
  assert.match(text, /3\) Decline \(reject_once\)/);
  assert.match(text, /Please choose a number from 1 to 3/);
  assert.match(text, /Selected: Allow in session/);
});

test('prompt mode shortcuts handle allow, always, decline, default and cancellation', async () => {
  const run = async (answer) =>
    handlePermissionRequest({
      permission: permission(),
      theme: createTheme(false),
      write: () => {},
      askLine: async () => answer,
      mode: 'prompt',
    });
  assert.deepEqual(await run('y'), { optionId: 'allow_once' });
  assert.deepEqual(await run('a'), { optionId: 'allow_always' });
  assert.deepEqual(await run('n'), { optionId: 'reject_once' });
  assert.deepEqual(await run(''), { optionId: 'reject_once' });
  assert.deepEqual(await run('reject_once'), { optionId: 'reject_once' });
  assert.deepEqual(await run(null), { cancelled: true });
});

test('prompt mode cancels when there are no options and falls back when reject missing', async () => {
  const noOptions = await handlePermissionRequest({
    permission: permission({ options: [] }),
    theme: createTheme(false),
    write: () => {},
    askLine: async () => '1',
    mode: 'prompt',
  });
  assert.deepEqual(noOptions, { cancelled: true });

  const onlyAllow = await handlePermissionRequest({
    permission: permission({
      options: [{ optionId: 'allow_only', name: 'Allow', kind: 'allow_once' }],
    }),
    theme: createTheme(false),
    write: () => {},
    askLine: async () => 'n',
    mode: 'prompt',
  });
  assert.deepEqual(onlyAllow, { cancelled: true });
});

test('auto allow and deny modes choose safe defaults and log the decision', async () => {
  const allowOut = [];
  const allow = await handlePermissionRequest({
    permission: permission(),
    theme: createTheme(false),
    write: (text) => allowOut.push(text),
    askLine: async () => {
      throw new Error('should not ask');
    },
    mode: 'allow',
  });
  assert.deepEqual(allow, { optionId: 'allow_once' });
  assert.match(allowOut.join(''), /auto-approved: Run shell command \(Allow once\)/);

  const denyOut = [];
  const deny = await handlePermissionRequest({
    permission: permission(),
    theme: createTheme(false),
    write: (text) => denyOut.push(text),
    askLine: async () => {
      throw new Error('should not ask');
    },
    mode: 'deny',
  });
  assert.deepEqual(deny, { optionId: 'reject_once' });
  assert.match(denyOut.join(''), /auto-declined: Run shell command \(Decline\)/);

  const noOptions = await handlePermissionRequest({
    permission: permission({ options: [] }),
    theme: createTheme(false),
    write: () => {},
    askLine: async () => '',
    mode: 'allow',
  });
  assert.deepEqual(noOptions, { cancelled: true });
});
