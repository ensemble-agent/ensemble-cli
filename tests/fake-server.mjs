import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(body);
}

export async function startFakeEnsembleServer() {
  const state = {
    users: new Map(),
    sessions: new Map(),
    conversations: new Map(),
    messages: new Map(),
    activeTurns: new Map(),
    requests: [],
    wsMessages: [],
    prompts: [],
    permissionResponses: [],
    nextConv: 1,
    nextMsg: 1,
    nextUser: 1,
    nextSession: 1,
    nextPermission: 1,
    models: [
      {
        id: 'model-ensemble-sandbox-pro',
        displayName: 'Ensemble Sandbox Pro',
        iconKey: 'sandbox',
        providerGroup: null,
        description: 'Fake sandbox model',
        thinkingLevels: ['low', 'high'],
        defaultThinkingLevel: 'high',
        accessScope: 'all',
        kind: 'model',
        isHidden: false,
      },
      {
        id: 'agent-review',
        displayName: 'Review Agent',
        iconKey: 'agent',
        providerGroup: 'Your Agents',
        description: 'Fake custom agent',
        thinkingLevels: ['low', 'medium', 'high'],
        defaultThinkingLevel: 'medium',
        accessScope: 'all',
        kind: 'agent',
        agentId: 'agent-review',
        baseModelId: 'model-ensemble-sandbox-pro',
        isGlobalAgent: false,
        isHidden: false,
      },
      {
        id: 'model-hidden',
        displayName: 'Hidden Model',
        iconKey: 'openai',
        providerGroup: 'GPT / OpenAI',
        description: 'Hidden entry',
        thinkingLevels: ['low'],
        defaultThinkingLevel: 'low',
        kind: 'model',
        isHidden: true,
      },
    ],
    hiddenIds: ['model-hidden'],
  };

  // Pre-seed a default user for login tests.
  const alice = {
    id: 'usr_alice',
    username: 'alice',
    email: 'alice@example.com',
    role: 'admin',
    createdAt: Date.now() - 10000,
    password: 'secret123',
  };
  state.users.set(alice.id, alice);

  function publicUser(user) {
    const { password: _pw, ...pub } = user;
    return pub;
  }

  function userFromReq(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.ensemble_session;
    if (!token) return null;
    return state.sessions.get(token) ?? null;
  }

  function requireUser(req, res) {
    const user = userFromReq(req);
    if (!user) {
      json(res, 401, { error: 'Authentication required' });
      return null;
    }
    return user;
  }

  function conversationView(conv) {
    return {
      ...conv,
      isRunning: state.activeTurns.has(conv.id),
      messageCount: (state.messages.get(conv.id) ?? []).length,
    };
  }

  function broadcast(convId, msg) {
    const raw = JSON.stringify(msg);
    for (const ws of wss.clients) {
      if (ws.readyState !== ws.OPEN) continue;
      const subs = wsConvs.get(ws);
      if (subs?.has(convId)) ws.send(raw);
    }
  }

  function makeConversation(body, userId) {
    const id = `conv_fake_${state.nextConv++}`;
    const now = Date.now();
    const model = body.modelEntryId || state.models[0].id;
    const conv = {
      id,
      userId,
      projectId: null,
      title: body.title || 'New chat',
      modelEntryId: model,
      permissionPolicy: body.permissionPolicy || 'ask',
      thinkingLevel: body.thinkingLevel ?? null,
      mcpServerIds: null,
      acpSessionId: null,
      compactionSummary: null,
      compactedBeforeAt: null,
      compactedCount: 0,
      lastCompactedAt: null,
      containerName: null,
      containerStatus: 'none',
      endedAt: null,
      removeAfterAt: null,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    };
    state.conversations.set(id, conv);
    state.messages.set(id, []);
    return conv;
  }

  function updateConversation(id, patch) {
    const conv = state.conversations.get(id);
    if (!conv) return null;
    const next = { ...conv, ...patch, updatedAt: Date.now() };
    state.conversations.set(id, next);
    return next;
  }

  async function runFakeTurn(ws, conversationId, msg) {
    const conv = state.conversations.get(conversationId);
    if (!conv) return;
    const content = msg.content || '';
    const now = Date.now();
    const userMsg = {
      id: `msg_u_${state.nextMsg++}`,
      conversationId,
      userId: conv.userId,
      role: 'user',
      content,
      createdAt: now,
    };
    const assistantMsg = {
      id: `msg_a_${state.nextMsg++}`,
      conversationId,
      userId: conv.userId,
      role: 'assistant',
      content: '',
      thought: '',
      toolCalls: [],
      plan: [],
      permissions: [],
      trace: [],
      modelEntryId: msg.modelEntryId,
      modelDisplayName: state.models.find((m) => m.id === msg.modelEntryId)?.displayName ?? 'Model',
      isStreaming: true,
      createdAt: now + 1,
    };
    const msgs = state.messages.get(conversationId);
    msgs.push(userMsg, assistantMsg);
    updateConversation(conversationId, {
      title: conv.title === 'New chat' ? content.slice(0, 40) : conv.title,
      modelEntryId: msg.modelEntryId,
      permissionPolicy: msg.permissionPolicy || conv.permissionPolicy,
      thinkingLevel: msg.thinkingLevel ?? conv.thinkingLevel ?? null,
    });
    broadcast(conversationId, { type: 'message_created', message: userMsg });
    broadcast(conversationId, { type: 'message_created', message: assistantMsg });

    const turn = { cancelled: false, permissionResolver: null };
    state.activeTurns.set(conversationId, turn);
    const checkCancelled = () => {
      if (!turn.cancelled) return false;
      assistantMsg.isStreaming = false;
      assistantMsg.stopReason = 'cancelled';
      broadcast(conversationId, {
        type: 'turn_complete',
        conversationId,
        messageId: assistantMsg.id,
        stopReason: 'cancelled',
      });
      state.activeTurns.delete(conversationId);
      return true;
    };
    const streamText = (text) => {
      assistantMsg.content += text;
      broadcast(conversationId, {
        type: 'turn_delta',
        conversationId,
        messageId: assistantMsg.id,
        deltaType: 'text',
        delta: text,
      });
    };

    try {
      const thought = 'Thinking about the request.';
      assistantMsg.thought += thought;
      broadcast(conversationId, {
        type: 'turn_delta',
        conversationId,
        messageId: assistantMsg.id,
        deltaType: 'thought',
        delta: thought,
      });
      if (checkCancelled()) return;

      const toolCall = {
        toolCallId: `call_${state.nextMsg++}`,
        title: 'Inspect workspace file',
        name: 'fs/read_text_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: '/workspace/notes.txt' },
      };
      assistantMsg.toolCalls.push(toolCall);
      broadcast(conversationId, {
        type: 'tool_call_update',
        conversationId,
        messageId: assistantMsg.id,
        toolCall,
      });
      const plan = [
        { content: 'Understand request', priority: 'high', status: 'completed' },
        { content: 'Respond', priority: 'medium', status: 'in_progress' },
      ];
      assistantMsg.plan = plan;
      broadcast(conversationId, {
        type: 'plan_update',
        conversationId,
        messageId: assistantMsg.id,
        plan,
      });

      if (/permission/i.test(content)) {
        const requestId = `perm_${state.nextPermission++}`;
        const permission = {
          requestId,
          sessionId: 'sess_fake',
          toolCall: {
            toolCallId: toolCall.toolCallId,
            title: 'Verify permission gate',
            name: 'workspace/verify_gate',
            kind: 'execute',
            rawInput: { command: 'echo ok' },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Allow in session', kind: 'allow_always' },
            { optionId: 'reject_once', name: 'Decline', kind: 'reject_once' },
          ],
          status: 'pending',
        };
        assistantMsg.permissions.push(permission);
        broadcast(conversationId, {
          type: 'permission_request',
          conversationId,
          messageId: assistantMsg.id,
          permission,
        });
        const decision = await new Promise((resolve) => {
          turn.permissionResolver = resolve;
          if (turn.cancelled) {
            resolve({ cancelled: true });
            return;
          }
        });
        if (turn.cancelled) {
          permission.status = 'cancelled';
          broadcast(conversationId, {
            type: 'permission_resolved',
            conversationId,
            messageId: assistantMsg.id,
            requestId,
            status: 'cancelled',
          });
          checkCancelled();
          return;
        }
        const optionId = decision.optionId;
        permission.status = optionId ? 'resolved' : 'cancelled';
        permission.selectedOptionId = optionId;
        state.permissionResponses.push({ conversationId, requestId, optionId, cancelled: Boolean(decision.cancelled) });
        broadcast(conversationId, {
          type: 'permission_resolved',
          conversationId,
          messageId: assistantMsg.id,
          requestId,
          status: permission.status,
          selectedOptionId: optionId,
        });
        const approved = Boolean(optionId) && !String(optionId).startsWith('reject');
        toolCall.status = approved ? 'completed' : 'failed';
        assistantMsg.toolCalls[0] = { ...toolCall };
        broadcast(conversationId, {
          type: 'tool_call_update',
          conversationId,
          messageId: assistantMsg.id,
          toolCall: { ...toolCall },
        });
        streamText(approved ? 'Permission approved.' : 'Permission declined.');
      }

      if (checkCancelled()) return;
      toolCall.status = 'completed';
      assistantMsg.toolCalls[0] = { ...toolCall };
      broadcast(conversationId, {
        type: 'tool_call_update',
        conversationId,
        messageId: assistantMsg.id,
        toolCall: { ...toolCall },
      });
      const donePlan = plan.map((entry) => ({ ...entry, status: 'completed' }));
      assistantMsg.plan = donePlan;
      broadcast(conversationId, {
        type: 'plan_update',
        conversationId,
        messageId: assistantMsg.id,
        plan: donePlan,
      });
      streamText(`Echo: ${content}`);
      assistantMsg.isStreaming = false;
      assistantMsg.stopReason = 'end_turn';
      broadcast(conversationId, {
        type: 'turn_complete',
        conversationId,
        messageId: assistantMsg.id,
        stopReason: 'end_turn',
      });
    } finally {
      if (state.activeTurns.get(conversationId) === turn) {
        state.activeTurns.delete(conversationId);
      }
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    state.requests.push({ method: req.method, path: pathname });
    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        return json(res, 200, { ok: true, dockerAvailable: false, projectRoot: '/fake' });
      }
      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readBody(req);
        const found = [...state.users.values()].find(
          (u) => u.username === body.identifier || u.email === body.identifier
        );
        if (!found || found.password !== body.password) {
          return json(res, 401, { error: 'Invalid credentials' });
        }
        const token = `sess_${state.nextSession++}`;
        state.sessions.set(token, found);
        return json(
          res,
          200,
          { user: publicUser(found) },
          { 'Set-Cookie': `ensemble_session=${token}; Path=/; HttpOnly; SameSite=Lax` }
        );
      }
      if (req.method === 'POST' && pathname === '/api/auth/register') {
        const body = await readBody(req);
        if (!body.username || !body.email || !body.password) {
          return json(res, 400, { error: 'username, email, and password are required' });
        }
        if (String(body.password).length < 6) {
          return json(res, 400, { error: 'Invalid username, email, or password (min 6 chars)' });
        }
        const user = {
          id: `usr_${state.nextUser++}`,
          username: body.username,
          email: body.email,
          role: state.users.size === 0 ? 'admin' : 'user',
          createdAt: Date.now(),
          password: body.password,
        };
        state.users.set(user.id, user);
        const token = `sess_${state.nextSession++}`;
        state.sessions.set(token, user);
        return json(
          res,
          200,
          { user: publicUser(user) },
          { 'Set-Cookie': `ensemble_session=${token}; Path=/; HttpOnly; SameSite=Lax` }
        );
      }
      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const cookies = parseCookies(req.headers.cookie);
        if (cookies.ensemble_session) state.sessions.delete(cookies.ensemble_session);
        return json(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': 'ensemble_session=; Path=/; Max-Age=0' }
        );
      }
      if (req.method === 'GET' && pathname === '/api/auth/status') {
        const user = userFromReq(req);
        return json(res, 200, {
          user: user ? publicUser(user) : null,
          hasUsers: state.users.size > 0,
          allowRegistration: true,
          portForwardingEnabled: true,
          workspaceExplorerEnabled: true,
          artifactsEnabled: true,
          maxUploadSizeMb: 25,
          modelPickerSplitByProvider: true,
        });
      }
      if (pathname === '/api/models' && req.method === 'GET') {
        if (!requireUser(req, res)) return;
        const includeHidden = url.searchParams.get('includeHidden') === '1';
        const models = includeHidden
          ? state.models
          : state.models.filter((m) => !state.hiddenIds.includes(m.id));
        return json(res, 200, {
          models: models.map((m) => ({ ...m, isHidden: state.hiddenIds.includes(m.id) })),
          hiddenIds: state.hiddenIds,
        });
      }
      const modelCommandsMatch = pathname.match(/^\/api\/models\/([^/]+)\/commands$/);
      if (modelCommandsMatch && req.method === 'GET') {
        if (!requireUser(req, res)) return;
        return json(res, 200, {
          commands: [
            { name: 'plan', description: 'Draft a plan' },
            { name: 'permission', description: 'Request approval' },
          ],
        });
      }
      if (pathname === '/api/conversations' && req.method === 'GET') {
        const user = requireUser(req, res);
        if (!user) return;
        const conversations = [...state.conversations.values()]
          .filter((c) => c.userId === user.id)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(conversationView);
        return json(res, 200, { conversations });
      }
      if (pathname === '/api/conversations' && req.method === 'POST') {
        const user = requireUser(req, res);
        if (!user) return;
        const body = await readBody(req);
        const conv = makeConversation(body, user.id);
        return json(res, 200, { conversation: conversationView(conv), reused: false });
      }
      const convMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
      if (convMatch) {
        const id = decodeURIComponent(convMatch[1]);
        const user = requireUser(req, res);
        if (!user) return;
        const conv = state.conversations.get(id);
        if (!conv || conv.userId !== user.id) {
          return json(res, 404, { error: 'Conversation not found' });
        }
        if (req.method === 'GET') {
          return json(res, 200, {
            conversation: conversationView(conv),
            messages: state.messages.get(id) ?? [],
            runtimeState: null,
            forwards: [],
            artifacts: [],
            contextUsage: null,
          });
        }
        if (req.method === 'PATCH') {
          const body = await readBody(req);
          const patch = {};
          for (const key of ['title', 'modelEntryId', 'permissionPolicy', 'thinkingLevel', 'pinned', 'projectId', 'mcpServerIds']) {
            if (body[key] !== undefined) patch[key] = body[key];
          }
          const updated = updateConversation(id, patch);
          broadcast(id, { type: 'conversation_updated', conversation: conversationView(updated) });
          return json(res, 200, { conversation: conversationView(updated) });
        }
        if (req.method === 'DELETE') {
          state.conversations.delete(id);
          state.messages.delete(id);
          return json(res, 200, { ok: true });
        }
      }
      const endMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/end$/);
      if (endMatch && req.method === 'POST') {
        const id = decodeURIComponent(endMatch[1]);
        const user = requireUser(req, res);
        if (!user) return;
        const conv = state.conversations.get(id);
        if (!conv || conv.userId !== user.id) return json(res, 404, { error: 'Conversation not found' });
        const updated = updateConversation(id, { endedAt: Date.now(), containerStatus: 'stopped' });
        return json(res, 200, { conversation: conversationView(updated) });
      }
      const compactMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/compact$/);
      if (compactMatch && req.method === 'POST') {
        const id = decodeURIComponent(compactMatch[1]);
        const user = requireUser(req, res);
        if (!user) return;
        const conv = state.conversations.get(id);
        if (!conv || conv.userId !== user.id) return json(res, 404, { error: 'Conversation not found' });
        return json(res, 200, {
          conversation: conversationView(conv),
          usage: {
            usedTokens: 10,
            contextWindowTokens: 1000,
            usedPercent: 1,
            thresholdPercent: 80,
            source: 'estimated',
            compactedCount: 1,
            canCompact: true,
            segments: [],
          },
        });
      }
      return json(res, 404, { error: 'Not found' });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  const wsConvs = new Map();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.endsWith('/ws')) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const user = userFromReq(req);
    if (!user) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsConvs.set(ws, new Set());
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        state.wsMessages.push({ userId: user.id, msg });
        if (msg.type === 'subscribe') {
          const conv = state.conversations.get(msg.conversationId);
          if (conv && conv.userId === user.id) {
            wsConvs.get(ws).add(conv.id);
          }
          return;
        }
        if (msg.type === 'send_prompt') {
          let conv = state.conversations.get(msg.conversationId);
          if (!conv && msg.conversationId) {
            conv = makeConversation(
              {
                modelEntryId: msg.modelEntryId,
                permissionPolicy: msg.permissionPolicy,
              },
              user.id
            );
            state.conversations.set(msg.conversationId, conv);
          }
          if (conv) {
            wsConvs.get(ws).add(conv.id);
            state.prompts.push({
              userId: user.id,
              conversationId: conv.id,
              ...msg,
            });
            void runFakeTurn(ws, conv.id, msg);
          }
          return;
        }
        if (msg.type === 'resolve_permission') {
          const turn = state.activeTurns.get(msg.conversationId);
          if (turn?.permissionResolver) {
            const resolve = turn.permissionResolver;
            turn.permissionResolver = null;
            resolve({ optionId: msg.optionId, cancelled: Boolean(msg.cancelled) });
          }
          return;
        }
        if (msg.type === 'cancel_turn') {
          const turn = state.activeTurns.get(msg.conversationId);
          if (turn) {
            turn.cancelled = true;
            if (turn.permissionResolver) {
              const resolve = turn.permissionResolver;
              turn.permissionResolver = null;
              resolve({ cancelled: true });
            }
          }
          return;
        }
      });
      ws.on('close', () => {
        wsConvs.delete(ws);
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    url: baseUrl,
    port,
    state,
    server,
    wss,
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
    },
  };
}
