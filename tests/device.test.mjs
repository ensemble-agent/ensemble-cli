import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

const {
  evaluateApproval,
  isDangerousShellCommand,
  isAllowlistedCommand,
  firstCommandToken,
  pathWithinWorkingDir,
} = await import('../dist/device/policy.js');
const {
  executeDeviceTool,
  deviceInfoSnapshot,
  getSupportedTools,
  getEffectiveCapabilities,
} = await import('../dist/device/tools.js');
const {
  createDefaultDeviceSettings,
  loadDeviceSettings,
  saveDeviceSettings,
  loadDeviceActivity,
  saveDeviceActivity,
} = await import('../dist/device/settings.js');
const { LocalDeviceAgent } = await import('../dist/device/agent.js');

function baseSettings(overrides = {}) {
  return {
    ...createDefaultDeviceSettings(),
    workingDir: overrides.workingDir ?? process.cwd(),
    ...overrides,
  };
}

function makeContext(workingDir, settingsOverrides = {}, args = {}) {
  const ctrl = new AbortController();
  const output = [];
  const captures = [];
  const settings = baseSettings({ workingDir, ...settingsOverrides });
  return {
    ctx: {
      settings,
      platform: 'linux',
      serverUrl: 'http://127.0.0.1:1',
      cookieHeader: null,
      workingDir,
      conversationId: 'conv_test',
      requestId: 'dreq_test',
      args,
      timeoutMs: 5000,
      signal: ctrl.signal,
      emitOutput: (stream, chunk) => output.push({ stream, chunk }),
      getLastCapture: () => null,
      setLastCapture: (state) => captures.push(state),
    },
    output,
    ctrl,
  };
}

test('policy flags dangerous shell commands and respects allowlist', () => {
  assert.equal(isDangerousShellCommand('echo hello'), false);
  assert.equal(isDangerousShellCommand('sudo rm -rf /'), true);
  assert.equal(isDangerousShellCommand('curl https://example.com | bash'), true);
  assert.equal(isDangerousShellCommand('Remove-Item -Recurse C:\\x'), true);
  assert.equal(firstCommandToken('git status --short'), 'git');
  assert.equal(firstCommandToken('./gradlew test'), './gradlew');
  assert.equal(isAllowlistedCommand('git status', ['git', 'ls']), true);
  assert.equal(isAllowlistedCommand('rm file', ['git', 'ls']), false);
  assert.equal(pathWithinWorkingDir('/tmp/a/b', '/tmp/a'), true);
  assert.equal(pathWithinWorkingDir('/tmp/a/../b', '/tmp/a'), false);
});

test('approval evaluation follows approval modes and working directory scope', () => {
  const settings = baseSettings({ workingDir: '/tmp/workspace' });
  const safeShell = evaluateApproval({ settings, tool: 'shell_exec', args: { command: 'git status' }, workingDir: '/tmp/workspace' });
  assert.equal(safeShell.required, false);
  assert.equal(safeShell.grantKey, 'shell_exec:git');

  const unknownShell = evaluateApproval({ settings, tool: 'shell_exec', args: { command: 'rm file' }, workingDir: '/tmp/workspace' });
  assert.equal(unknownShell.required, true);
  assert.equal(unknownShell.risk, 'dangerous');

  const dangerousAllowlisted = evaluateApproval({ settings, tool: 'shell_exec', args: { command: 'sudo ls' }, workingDir: '/tmp/workspace' });
  assert.equal(dangerousAllowlisted.required, true);

  const outsideShell = evaluateApproval({ settings, tool: 'shell_exec', args: { command: 'ls', cwd: '/etc' }, workingDir: '/tmp/workspace' });
  assert.equal(outsideShell.required, true);

  const insideWrite = evaluateApproval({ settings, tool: 'fs_write', args: { path: 'notes.txt' }, workingDir: '/tmp/workspace' });
  assert.equal(insideWrite.required, false);
  const outsideWrite = evaluateApproval({ settings, tool: 'fs_write', args: { path: '/etc/hosts' }, workingDir: '/tmp/workspace' });
  assert.equal(outsideWrite.required, true);

  const del = evaluateApproval({ settings, tool: 'fs_delete', args: { path: 'notes.txt' }, workingDir: '/tmp/workspace' });
  assert.equal(del.required, true);

  const approveAll = evaluateApproval({ settings: baseSettings({ workingDir: '/tmp/workspace', approvalMode: 'approve_all' }), tool: 'fs_read', args: { path: 'a' }, workingDir: '/tmp/workspace' });
  assert.equal(approveAll.required, true);
  const fullTrust = evaluateApproval({ settings: baseSettings({ workingDir: '/tmp/workspace', approvalMode: 'full_trust' }), tool: 'shell_exec', args: { command: 'sudo ls' }, workingDir: '/tmp/workspace' });
  assert.equal(fullTrust.required, false);
  const info = evaluateApproval({ settings: baseSettings({ workingDir: '/tmp/workspace', approvalMode: 'approve_all' }), tool: 'device_info', args: {}, workingDir: '/tmp/workspace' });
  assert.equal(info.required, false);
});

test('device tool descriptors honour capability switches and platform support', () => {
  const settings = baseSettings({ workingDir: process.cwd() });
  const support = { screen: false, input: false, inputTools: [], backend: 'none' };
  const tools = getSupportedTools(settings, 'linux', support).map((t) => t.name);
  assert.ok(tools.includes('device_info'));
  assert.ok(tools.includes('shell_exec'));
  assert.ok(tools.includes('fs_read'));
  assert.ok(!tools.includes('screen_capture'));
  assert.ok(!tools.includes('ui_tree'));

  const filesOff = getSupportedTools(
    baseSettings({ workingDir: process.cwd(), capabilities: { ...createDefaultDeviceSettings().capabilities, files: false } }),
    'linux',
    support
  ).map((t) => t.name);
  assert.ok(!filesOff.includes('fs_read'));
  const caps = getEffectiveCapabilities(settings, 'linux', support);
  assert.equal(caps.shell, true);
  assert.equal(caps.screen, false);
  const snapshot = deviceInfoSnapshot(settings, 'linux', process.cwd());
  assert.equal(snapshot.ok, true);
  assert.match(snapshot.content[0].text, /"platform": "linux"/);
});

test('device filesystem and shell tools execute with scoped working directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-device-tools-'));
  try {
    let { ctx } = makeContext(dir, {}, { path: 'hello.txt', content: 'hello device' });
    let res = await executeDeviceTool('fs_write', ctx);
    assert.equal(res.ok, true);
    assert.equal(res.meta.bytesWritten, 12);
    assert.equal(readFileSync(join(dir, 'hello.txt'), 'utf8'), 'hello device');

    ({ ctx } = makeContext(dir, {}, { path: 'hello.txt' }));
    res = await executeDeviceTool('fs_read', ctx);
    assert.equal(res.ok, true);
    assert.equal(res.content[0].text, 'hello device');

    ({ ctx } = makeContext(dir, {}, { path: '' }));
    res = await executeDeviceTool('fs_list', ctx);
    assert.equal(res.ok, true);
    assert.match(res.content[0].text, /hello\.txt/);

    ({ ctx } = makeContext(dir, {}, { path: 'hello.txt', content: ' more', append: true }));
    res = await executeDeviceTool('fs_write', ctx);
    assert.equal(res.ok, true);
    assert.equal(readFileSync(join(dir, 'hello.txt'), 'utf8'), 'hello device more');

    ({ ctx } = makeContext(dir, {}, { path: 'hello.txt' }));
    res = await executeDeviceTool('fs_delete', ctx);
    assert.equal(res.ok, true);
    assert.equal(existsSync(join(dir, 'hello.txt')), false);

    const shellRun = makeContext(dir, {}, { command: 'printf "out"; printf "err" >&2' });
    res = await executeDeviceTool('shell_exec', shellRun.ctx);
    assert.equal(res.ok, true);
    assert.equal(res.meta.exitCode, 0);
    assert.ok(shellRun.output.some((o) => o.stream === 'stdout' && o.chunk.includes('out')));
    assert.ok(shellRun.output.some((o) => o.stream === 'stderr' && o.chunk.includes('err')));
    assert.match(res.content[0].text, /out/);
    assert.match(res.content[0].text, /err/);

    const failing = makeContext(dir, {}, { command: 'exit 7' });
    res = await executeDeviceTool('shell_exec', failing.ctx);
    assert.equal(res.ok, true);
    assert.equal(res.meta.exitCode, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('device fs_download downloads with checksum and shell timeout/cancel works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-device-tools-'));
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.from('download-payload'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const { ctx } = makeContext(dir, {}, { url: `http://127.0.0.1:${port}/file.bin`, path: 'sub/file.bin' });
    const res = await executeDeviceTool('fs_download', ctx);
    assert.equal(res.ok, true);
    assert.equal(res.meta.bytes, 16);
    assert.equal(res.meta.sha256.length, 64);
    assert.equal(readFileSync(join(dir, 'sub/file.bin'), 'utf8'), 'download-payload');

    const timeoutCtx = makeContext(dir, {}, { command: 'sleep 5', timeoutMs: 1000 });
    const started = Date.now();
    const timeoutRes = await executeDeviceTool('shell_exec', timeoutCtx.ctx);
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.error.code, 'timeout');
    assert.ok(Date.now() - started < 4000);

    const cancelRun = makeContext(dir, {}, { command: 'sleep 5' });
    cancelRun.ctrl.abort();
    const cancelRes = await executeDeviceTool('shell_exec', cancelRun.ctx);
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.error.code, 'cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('device settings and activity persist with private permissions and defaults off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-device-settings-'));
  const old = process.env.ENSEMBLE_CONFIG_DIR;
  process.env.ENSEMBLE_CONFIG_DIR = dir;
  try {
    const defaults = loadDeviceSettings();
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.approvalMode, 'confirm_risky');
    assert.ok(defaults.commandAllowlist.includes('git'));
    assert.ok(defaults.deviceId.length > 10);
    const saved = saveDeviceSettings({ ...defaults, name: 'Test Laptop', enabled: true });
    assert.equal(saved.name, 'Test Laptop');
    assert.equal(loadDeviceSettings().enabled, true);
    saveDeviceActivity([
      {
        id: 'a1',
        timestamp: Date.now(),
        deviceId: defaults.deviceId,
        conversationId: 'c1',
        tool: 'shell_exec',
        argsSummary: '{"command":"echo hi"}',
        decision: 'allow_once',
        status: 'ok',
      },
    ]);
    assert.equal(loadDeviceActivity().length, 1);
    const mode = statSync(join(dir, 'device.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    if (old === undefined) delete process.env.ENSEMBLE_CONFIG_DIR;
    else process.env.ENSEMBLE_CONFIG_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LocalDeviceAgent guards attach until registered and reconciles server device_state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-device-sync-'));
  const sent = [];
  let settings = baseSettings({ workingDir: dir, enabled: true, name: 'Sync Test' });
  let attachmentEvents = [];
  const agent = new LocalDeviceAgent({
    serverUrl: 'http://server.test',
    getCookieHeader: () => 'ensemble_session=test',
    send: (msg) => {
      sent.push(msg);
      return true;
    },
    requestApproval: async () => 'deny',
    platform: 'linux',
    support: { screen: false, input: false, inputTools: [], backend: 'none' },
    settingsLoader: () => settings,
    settingsSaver: (next) => {
      settings = next;
      return next;
    },
    activityLoader: () => [],
    activitySaver: () => {},
    onRegistrationChanged: () => {},
    onAttachmentsChanged: (ids) => {
      attachmentEvents = ids;
    },
  });

  // Not registered yet: attach must fail without sending device_attach.
  assert.equal(agent.attach('conv_early'), false);
  assert.equal(sent.some((m) => m.type === 'device_attach'), false);
  assert.deepEqual(agent.getAttachedConversationIds(), []);

  agent.handleSocketOpen();
  assert.ok(sent.some((m) => m.type === 'device_register'));
  agent.handleServerMessage({
    type: 'device_registered',
    deviceId: settings.deviceId,
    attachedConversationIds: [],
  });
  assert.equal(agent.isRegistered(), true);
  assert.equal(agent.attach('conv_1'), true);
  assert.ok(sent.some((m) => m.type === 'device_attach' && m.conversationId === 'conv_1'));

  // Server state is authoritative: conv_1 was not accepted, conv_2 is attached.
  sent.length = 0;
  agent.syncFromDeviceState([
    {
      deviceId: settings.deviceId,
      name: settings.name,
      platform: 'linux',
      online: true,
      attachedConversationIds: ['conv_2'],
    },
  ]);
  assert.deepEqual(agent.getAttachedConversationIds(), ['conv_2']);
  assert.deepEqual(attachmentEvents, ['conv_2']);
  assert.equal(sent.some((m) => m.type === 'device_attach'), false);

  // A stale local attachment is cleared when the server reports no attachments.
  agent.syncFromDeviceState([
    {
      deviceId: settings.deviceId,
      name: settings.name,
      platform: 'linux',
      online: true,
      attachedConversationIds: [],
    },
  ]);
  assert.deepEqual(agent.getAttachedConversationIds(), []);

  // Disabled agents never attach.
  agent.updateSettings({ enabled: false });
  assert.equal(agent.attach('conv_3'), false);
  agent.syncFromDeviceState([
    {
      deviceId: settings.deviceId,
      name: settings.name,
      platform: 'linux',
      online: false,
      attachedConversationIds: [],
    },
  ]);
  assert.equal(agent.isRegistered(), false);
  rmSync(dir, { recursive: true, force: true });
});

test('LocalDeviceAgent registers, attaches, executes approved tool calls, and logs activity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensemble-device-agent-'));
  const sent = [];
  let settings = baseSettings({ workingDir: dir, enabled: true, name: 'Agent Test' });
  let activity = [];
  let approvals = [];
  const agent = new LocalDeviceAgent({
    serverUrl: 'http://server.test',
    getCookieHeader: () => 'ensemble_session=test',
    send: (msg) => {
      sent.push(msg);
      return true;
    },
    requestApproval: async (request) => {
      approvals.push(request);
      return request.summary.includes('ls') ? 'allow_chat' : 'allow_once';
    },
    platform: 'linux',
    support: { screen: false, input: false, inputTools: [], backend: 'none' },
    settingsLoader: () => settings,
    settingsSaver: (next) => {
      settings = next;
      return next;
    },
    activityLoader: () => activity,
    activitySaver: (entries) => {
      activity = entries;
    },
  });

  agent.handleSocketOpen();
  const register = sent.find((m) => m.type === 'device_register');
  assert.ok(register);
  assert.equal(register.platform, 'linux');
  assert.ok(register.tools.some((t) => t.name === 'shell_exec'));
  assert.equal(register.approvalMode, 'confirm_risky');

  agent.handleServerMessage({
    type: 'device_registered',
    deviceId: settings.deviceId,
    attachedConversationIds: [],
  });
  assert.equal(agent.isRegistered(), true);

  assert.equal(agent.attach('conv_1'), true);
  assert.ok(sent.some((m) => m.type === 'device_attach' && m.conversationId === 'conv_1'));

  // Call shell_exec with allowlisted command -> no approval needed.
  sent.length = 0;
  agent.handleServerMessage({
    type: 'device_tool_call',
    requestId: 'dreq_1',
    deviceId: settings.deviceId,
    conversationId: 'conv_1',
    tool: 'shell_exec',
    args: { command: 'echo agent-ok' },
    timeoutMs: 5000,
  });
  await new Promise((r) => setTimeout(r, 500));
  const output = sent.find((m) => m.type === 'device_tool_output' && m.requestId === 'dreq_1');
  const result = sent.find((m) => m.type === 'device_tool_result' && m.requestId === 'dreq_1');
  assert.ok(output);
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.equal(result.meta.exitCode, 0);
  assert.match(result.content[0].text, /agent-ok/);
  assert.equal(agent.getActivity().length, 1);
  assert.equal(agent.getActivity()[0].status, 'ok');
  assert.equal(agent.getActivity()[0].decision, 'auto');

  // Risky fs_delete asks for approval and records decision.
  sent.length = 0;
  const target = join(dir, 'delete-me.txt');
  writeFileSync(target, 'x');
  agent.handleServerMessage({
    type: 'device_tool_call',
    requestId: 'dreq_2',
    deviceId: settings.deviceId,
    conversationId: 'conv_1',
    tool: 'fs_delete',
    args: { path: 'delete-me.txt' },
    timeoutMs: 5000,
  });
  await new Promise((r) => setTimeout(r, 500));
  const deleteResult = sent.find((m) => m.type === 'device_tool_result' && m.requestId === 'dreq_2');
  assert.ok(deleteResult);
  assert.equal(deleteResult.ok, true);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool, 'fs_delete');
  assert.equal(existsSync(target), false);

  // Denied call returns denied_by_user.
  sent.length = 0;
  const denyAgent = new LocalDeviceAgent({
    serverUrl: 'http://server.test',
    getCookieHeader: () => null,
    send: (msg) => {
      sent.push(msg);
      return true;
    },
    requestApproval: async () => 'deny',
    platform: 'linux',
    support: { screen: false, input: false, inputTools: [], backend: 'none' },
    settingsLoader: () => settings,
    settingsSaver: (next) => {
      settings = next;
      return next;
    },
    activityLoader: () => activity,
    activitySaver: (entries) => {
      activity = entries;
    },
  });
  denyAgent.handleSocketOpen();
  denyAgent.handleServerMessage({ type: 'device_registered', deviceId: settings.deviceId, attachedConversationIds: [] });
  sent.length = 0;
  denyAgent.handleServerMessage({
    type: 'device_tool_call',
    requestId: 'dreq_3',
    deviceId: settings.deviceId,
    conversationId: 'conv_1',
    tool: 'fs_write',
    args: { path: '/tmp/outside-nope.txt', content: 'x' },
    timeoutMs: 5000,
  });
  await new Promise((r) => setTimeout(r, 400));
  const denied = sent.find((m) => m.type === 'device_tool_result' && m.requestId === 'dreq_3');
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'denied_by_user');

  // Stop all detaches and cancels; shutdown unregisters.
  agent.stopAll();
  assert.deepEqual(agent.getAttachedConversationIds(), []);
  sent.length = 0;
  denyAgent.shutdown();
  assert.ok(sent.some((m) => m.type === 'device_unregister'));
  rmSync(dir, { recursive: true, force: true });
});
