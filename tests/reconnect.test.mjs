import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { EnsembleApi } = await import('../dist/api.js');
const { EnsembleWs } = await import('../dist/ws.js');
const { ChatSession } = await import('../dist/chat.js');
const { StreamRenderer } = await import('../dist/renderer.js');
const { createTheme } = await import('../dist/format.js');
const { WebSocketServer } = await import('ws');

function capture() {
  return {
    chunks: [],
    isTTY: false,
    write(c) {
      this.chunks.push(c);
      return true;
    },
    toString() {
      return this.chunks.join('');
    },
  };
}

async function setupReconnectScenario({ detailMessage, secondConnection }) {
  const tempDir = mkdtempSync(join(tmpdir(), 'ensemble-cli-reconnect-'));
  const state = {
    connectionCount: 0,
    prompts: 0,
    firstWs: null,
    secondWs: null,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/conversations/conv_reconnect') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id: 'conv_reconnect',
            userId: 'u1',
            title: 'Reconnect test',
            modelEntryId: 'model-test',
            permissionPolicy: 'ask',
            containerStatus: 'ready',
            createdAt: 1,
            updatedAt: 2,
          },
          messages: [detailMessage],
          runtimeState: null,
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.headers.cookie?.includes('ensemble_session=ws-test')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.connectionCount += 1;
      const connection = state.connectionCount;
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (connection === 1) {
          state.firstWs = ws;
          if (msg.type === 'send_prompt') {
            state.prompts += 1;
            ws.send(
              JSON.stringify({
                type: 'message_created',
                message: {
                  id: 'msg_a',
                  conversationId: 'conv_reconnect',
                  userId: 'u1',
                  role: 'assistant',
                  content: '',
                  thought: '',
                  isStreaming: true,
                  createdAt: 1,
                },
              })
            );
            ws.send(
              JSON.stringify({
                type: 'turn_delta',
                conversationId: 'conv_reconnect',
                messageId: 'msg_a',
                deltaType: 'text',
                delta: 'Hel',
              })
            );
            setTimeout(() => ws.terminate(), 30);
          }
        } else if (connection === 2) {
          state.secondWs = ws;
          if (msg.type === 'subscribe') {
            if (secondConnection.snapshot) {
              ws.send(
                JSON.stringify({
                  type: 'message_snapshot',
                  message: {
                    id: 'msg_a',
                    conversationId: 'conv_reconnect',
                    userId: 'u1',
                    role: 'assistant',
                    content: 'Hello',
                    thought: '',
                    isStreaming: true,
                    createdAt: 1,
                  },
                })
              );
              setTimeout(() => {
                ws.send(
                  JSON.stringify({
                    type: 'turn_delta',
                    conversationId: 'conv_reconnect',
                    messageId: 'msg_a',
                    deltaType: 'text',
                    delta: ' world',
                  })
                );
                ws.send(
                  JSON.stringify({
                    type: 'turn_complete',
                    conversationId: 'conv_reconnect',
                    messageId: 'msg_a',
                    stopReason: 'end_turn',
                  })
                );
              }, 30);
            }
          }
        }
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    state,
    tempDir,
    close: async () => {
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('ChatSession reconnects mid-turn, resubscribes, and reconciles via message snapshot', async () => {
  const scenario = await setupReconnectScenario({
    secondConnection: { snapshot: true },
    detailMessage: {
      id: 'msg_a',
      conversationId: 'conv_reconnect',
      userId: 'u1',
      role: 'assistant',
      content: 'Hello',
      thought: '',
      isStreaming: true,
      createdAt: 1,
    },
  });
  const body = capture();
  const meta = capture();
  const renderer = new StreamRenderer({
    bodyStream: body,
    metaStream: meta,
    theme: createTheme(false),
    interactive: false,
    showRoleHeader: false,
  });
  const api = new EnsembleApi({
    serverUrl: scenario.url,
    cookieHeader: 'ensemble_session=ws-test',
  });
  const ws = new EnsembleWs({
    serverUrl: scenario.url,
    cookieHeader: 'ensemble_session=ws-test',
    baseReconnectMs: 30,
    maxReconnectMs: 60,
    maxReconnectAttempts: 5,
  });
  const chat = new ChatSession({
    api,
    ws,
    renderer,
    permissionHandler: async () => ({ cancelled: true }),
    conversationId: 'conv_reconnect',
    modelEntryId: 'model-test',
    permissionPolicy: 'ask',
  });
  try {
    await chat.start();
    const timer = setTimeout(() => {
      throw new Error('reconnect test timed out');
    }, 5000);
    const result = await chat.sendPrompt('hello', {
      modelEntryId: 'model-test',
      modelName: 'Model Test',
    });
    clearTimeout(timer);
    assert.equal(result.content, 'Hello world');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(body.toString().trimEnd(), 'Hello world');
    assert.match(meta.toString(), /Connection lost — reconnecting/);
    assert.match(meta.toString(), /Reconnected\./);
    assert.equal(scenario.state.prompts, 1);
    assert.equal(scenario.state.connectionCount, 2);
  } finally {
    chat.dispose();
    await ws.close();
    await scenario.close();
  }
});

test('ChatSession reconciles a turn that completed while disconnected via conversation detail', async () => {
  const scenario = await setupReconnectScenario({
    secondConnection: { snapshot: false },
    detailMessage: {
      id: 'msg_a',
      conversationId: 'conv_reconnect',
      userId: 'u1',
      role: 'assistant',
      content: 'Hel done',
      thought: '',
      isStreaming: false,
      stopReason: 'end_turn',
      createdAt: 1,
    },
  });
  const body = capture();
  const meta = capture();
  const renderer = new StreamRenderer({
    bodyStream: body,
    metaStream: meta,
    theme: createTheme(false),
    interactive: false,
    showRoleHeader: false,
  });
  const api = new EnsembleApi({
    serverUrl: scenario.url,
    cookieHeader: 'ensemble_session=ws-test',
  });
  const ws = new EnsembleWs({
    serverUrl: scenario.url,
    cookieHeader: 'ensemble_session=ws-test',
    baseReconnectMs: 30,
    maxReconnectMs: 60,
    maxReconnectAttempts: 5,
  });
  const chat = new ChatSession({
    api,
    ws,
    renderer,
    permissionHandler: async () => ({ cancelled: true }),
    conversationId: 'conv_reconnect',
    modelEntryId: 'model-test',
  });
  try {
    await chat.start();
    const result = await chat.sendPrompt('hello', {
      modelEntryId: 'model-test',
      modelName: 'Model Test',
    });
    assert.equal(result.content, 'Hel done');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(body.toString().trimEnd(), 'Hel done');
    assert.match(meta.toString(), /Reconnected\./);
    assert.equal(scenario.state.prompts, 1);
    assert.equal(scenario.state.connectionCount, 2);
  } finally {
    chat.dispose();
    await ws.close();
    await scenario.close();
  }
});

test('EnsembleWs reports auth failures clearly and emits fatal after reconnect exhaustion', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const wss = new WebSocketServer({ noServer: true });
  let accepted = 0;
  server.on('upgrade', (req, socket, head) => {
    if (!req.headers.cookie?.includes('ensemble_session=good')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    accepted += 1;
    if (accepted === 1) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'subscribe') {
              setTimeout(() => ws.terminate(), 20);
            }
          } catch {
            // ignore
          }
        });
      });
    } else {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  try {
    const bad = new EnsembleWs({
      serverUrl: url,
      cookieHeader: 'ensemble_session=bad',
      reconnect: false,
    });
    await assert.rejects(
      bad.start(),
      (err) => err.name === 'AuthError' && /authentication failed/i.test(err.message)
    );

    const good = new EnsembleWs({
      serverUrl: url,
      cookieHeader: 'ensemble_session=good',
      baseReconnectMs: 20,
      maxReconnectMs: 30,
      maxReconnectAttempts: 2,
    });
    const fatal = new Promise((resolve) => {
      good.once('fatal', resolve);
    });
    await good.start();
    good.send({ type: 'subscribe', conversationId: 'conv_x' });
    const fatalErr = await fatal;
    assert.match(fatalErr.message, /Lost connection to Ensemble/);
    assert.equal(fatalErr.exitCode, 4);
    await good.close();
  } finally {
    for (const ws of wss.clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
