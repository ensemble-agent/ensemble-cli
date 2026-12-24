import { test } from 'node:test';
import assert from 'node:assert/strict';

const { StreamRenderer } = await import('../dist/renderer.js');
const { createTheme } = await import('../dist/format.js');

function capture(isTTY = false) {
  return {
    chunks: [],
    isTTY,
    write(chunk) {
      this.chunks.push(chunk);
      return true;
    },
    toString() {
      return this.chunks.join('');
    },
  };
}

function tool(status) {
  return {
    toolCallId: 'call_1',
    title: 'Inspect file',
    name: 'fs/read_text_file',
    kind: 'read',
    status,
    rawInput: { path: '/workspace/notes.txt' },
  };
}

test('renderer separates answer stdout from thoughts, tools, plans and progress on meta', () => {
  const body = capture();
  const meta = capture();
  const renderer = new StreamRenderer({
    bodyStream: body,
    metaStream: meta,
    theme: createTheme(false),
    interactive: false,
    showRoleHeader: false,
  });

  renderer.resetTurn('Model X');
  renderer.onAssistantStart({ modelDisplayName: 'Model X' });
  renderer.onDelta('thought', 'Planning steps.');
  renderer.onDelta('text', 'Hello');
  renderer.onDelta('text', ', world!');
  renderer.onToolCall(tool('in_progress'));
  renderer.onToolCall(tool('in_progress'));
  renderer.onToolCall(tool('completed'));
  renderer.onPlan([{ content: 'Step one', priority: 'high', status: 'completed' }]);
  renderer.onPlan([{ content: 'Step one', priority: 'high', status: 'completed' }]);
  renderer.onProgress({ step: 'workspace', progress: 40, label: 'Preparing workspace...' });
  renderer.onProgress({ step: 'workspace', progress: 40, label: 'Preparing workspace...' });
  renderer.onPermissionResolved('resolved', 'allow_once');
  renderer.onTurnComplete({ stopReason: 'end_turn' });

  assert.equal(body.toString(), 'Hello, world!\n');
  const metaText = meta.toString();
  assert.match(metaText, /\[thinking\]\nPlanning steps\./);
  assert.match(metaText, /◐ Inspect file \(fs\/read_text_file\) · \/workspace\/notes\.txt — in progress/);
  assert.match(metaText, /✓ Inspect file \(fs\/read_text_file\) · \/workspace\/notes\.txt — completed/);
  assert.equal(metaText.match(/Inspect file/g)?.length, 2);
  assert.match(metaText, /Plan\n  ✓ Step one/);
  assert.equal(metaText.match(/Step one/g)?.length, 1);
  assert.match(metaText, /Preparing workspace\.\.\. 40%/);
  assert.equal(metaText.match(/Preparing workspace/g)?.length, 1);
  assert.match(metaText, /permission resolved \(allow_once\)/);
  assert.doesNotMatch(body.toString(), /thinking|Preparing workspace|permission resolved/);
});

test('interactive renderer prints a role header and status timing on TTY meta', () => {
  const out = capture(true);
  const renderer = new StreamRenderer({
    bodyStream: out,
    metaStream: out,
    theme: createTheme(false),
    interactive: true,
  });
  renderer.resetTurn('Review Agent');
  renderer.onAssistantStart({ modelDisplayName: 'Review Agent' });
  renderer.onDelta('text', 'Answer');
  renderer.onTurnComplete({ stopReason: 'end_turn', modelName: 'Review Agent' });
  const text = out.toString();
  assert.match(text, /Ensemble · Review Agent\nAnswer/);
  assert.match(text, /✓ Review Agent · \d+(ms|s)/);
});

test('quiet and silent renderers suppress metadata and output as configured', () => {
  const body = capture();
  const meta = capture();
  const quiet = new StreamRenderer({
    bodyStream: body,
    metaStream: meta,
    theme: createTheme(false),
    quiet: true,
    showThoughts: false,
    showToolCalls: false,
    showPlan: false,
    showStatus: false,
  });
  quiet.resetTurn();
  quiet.onDelta('thought', 'hidden thought');
  quiet.onDelta('text', 'visible answer');
  quiet.onToolCall(tool('in_progress'));
  quiet.onPlan([{ content: 'hidden plan', priority: 'low', status: 'pending' }]);
  quiet.onProgress({ step: 'container', progress: 20, label: 'hidden progress' });
  quiet.onPermissionResolved('resolved', 'allow_once');
  quiet.onError('boom');
  quiet.onTurnComplete({ error: 'failed' });
  assert.equal(body.toString(), 'visible answer\n');
  assert.notEqual(meta.toString(), ''); // errors are still surfaced
  assert.doesNotMatch(meta.toString(), /hidden thought|hidden plan|hidden progress/);

  const silentBody = capture();
  const silentMeta = capture();
  const silent = new StreamRenderer({
    bodyStream: silentBody,
    metaStream: silentMeta,
    theme: createTheme(false),
    silent: true,
  });
  silent.resetTurn();
  silent.onDelta('thought', 'hidden');
  silent.onDelta('text', 'hidden');
  silent.onToolCall(tool('pending'));
  silent.onPlan([{ content: 'hidden', priority: 'low', status: 'pending' }]);
  silent.onReconnectScheduled(1, 100);
  silent.onError('hidden');
  silent.onTurnComplete({ error: 'hidden' });
  assert.equal(silentBody.toString(), '');
  assert.equal(silentMeta.toString(), '');
});

test('renderer handles cancellation, reconnect notices, resync and session notices', () => {
  const body = capture();
  const meta = capture();
  const renderer = new StreamRenderer({
    bodyStream: body,
    metaStream: meta,
    theme: createTheme(false),
  });
  renderer.resetTurn('Model');
  renderer.onDelta('text', 'Partial');
  renderer.onReconnectScheduled(2, 1200);
  renderer.onReconnected();
  renderer.onResync('text', 'Full response');
  renderer.onSessionState({ conversationId: 'c', status: 'error', containerStatus: 'error', error: 'Container failed' });
  renderer.onSessionState({ conversationId: 'c', status: 'ready', containerStatus: 'ready', notice: 'Notice text' });
  renderer.onTurnComplete({ stopReason: 'cancelled' });
  const text = meta.toString();
  assert.match(text, /Connection lost — reconnecting \(attempt 2 in 1\.2s\)/);
  assert.match(text, /Reconnected\./);
  assert.match(text, /Response resynchronized \(text\)/);
  assert.match(text, /Session error: Container failed/);
  assert.match(text, /Notice text/);
  assert.match(text, /Turn cancelled\./);
  assert.match(body.toString(), /Partial/);
  assert.match(body.toString(), /Full response/);
});
