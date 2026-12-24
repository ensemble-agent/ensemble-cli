import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const { EnsembleApi } = await import('../dist/api.js');
const { extractSessionCookie, getSetCookieHeaders } = await import('../dist/config.js');
const { ApiError, AuthError, CliError, ConnectionError } = await import('../dist/errors.js');

function makeServer(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('API client sends cookie header, supports path prefixes, and parses JSON', async () => {
  const seen = [];
  const fake = await makeServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie, method: req.method });
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/base/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, dockerAvailable: true }));
      return;
    }
    if (pathname === '/base/api/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ id: 'm1' }], hiddenIds: [] }));
      return;
    }
    if (pathname === '/base/api/auth/login' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (body.password !== 'good') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid credentials' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['other=1; Path=/', 'ensemble_session=token.123; Path=/; HttpOnly'],
        });
        res.end(JSON.stringify({ user: { id: 'u1', username: 'alice' } }));
      });
      return;
    }
    if (pathname === '/base/api/text') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not json</html>');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  try {
    const api = new EnsembleApi({
      serverUrl: `${fake.url}/base/`,
      cookieHeader: 'ensemble_session=abc',
    });
    assert.equal(api.buildUrl('/api/health'), `${fake.url}/base/api/health`);
    const health = await api.health();
    assert.equal(health.ok, true);
    assert.equal(seen[0].url, '/base/api/health');
    assert.equal(seen[0].cookie, 'ensemble_session=abc');

    const models = await api.models(true);
    assert.equal(seen[1].url, '/base/api/models?includeHidden=1');
    assert.equal(models.models[0].id, 'm1');

    const loginRaw = await api.requestRaw('POST', '/api/auth/login', {
      identifier: 'alice',
      password: 'good',
    });
    assert.equal(loginRaw.data.user.username, 'alice');
    const headers = getSetCookieHeaders(loginRaw.headers);
    assert.equal(extractSessionCookie(headers), 'ensemble_session=token.123');

    await assert.rejects(
      api.requestRaw('POST', '/api/auth/login', { identifier: 'alice', password: 'bad' }, { authContext: 'credentials' }),
      (err) => err instanceof AuthError && err.message === 'Invalid credentials' && err.exitCode === 3
    );

    await assert.rejects(
      api.request('GET', '/api/missing'),
      (err) => err instanceof ApiError && err.status === 404 && err.message === 'Not found' && err.exitCode === 1
    );
  } finally {
    await fake.close();
  }
});

test('API client reports clear auth, non-JSON, and connection errors', async () => {
  const fake = await makeServer((req, res) => {
    if (req.url === '/api/auth/status') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return;
    }
    if (req.url === '/api/html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>proxy page</html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    const api = new EnsembleApi({ serverUrl: fake.url });
    await assert.rejects(
      api.authStatus(),
      (err) =>
        err instanceof AuthError &&
        err.exitCode === 3 &&
        /Run "ensemble login"/.test(err.message)
    );
    await assert.rejects(
      api.request('GET', '/api/html'),
      (err) => err instanceof CliError && /non-JSON response/.test(err.message)
    );
  } finally {
    await fake.close();
  }

  // Port is now closed, so requests fail with a connection error.
  const api = new EnsembleApi({ serverUrl: 'http://127.0.0.1:1' });
  await assert.rejects(
    api.health(),
    (err) => err instanceof ConnectionError && err.exitCode === 4 && /Could not reach/.test(err.message)
  );
});
