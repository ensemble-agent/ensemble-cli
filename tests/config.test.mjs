import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempDir = mkdtempSync(join(tmpdir(), 'ensemble-cli-config-test-'));
process.env.ENSEMBLE_CONFIG_DIR = tempDir;
delete process.env.ENSEMBLE_SERVER;
delete process.env.ENSEMBLE_SESSION;
delete process.env.ENSEMBLE_COOKIE;

const config = await import('../dist/config.js');
const { UsageError } = await import('../dist/errors.js');

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

test('normalizeServerUrl normalizes common inputs and rejects bad URLs', () => {
  assert.equal(config.normalizeServerUrl('localhost:3001'), 'http://localhost:3001');
  assert.equal(config.normalizeServerUrl('https://example.com/'), 'https://example.com');
  assert.equal(config.normalizeServerUrl('http://example.com/ensemble/'), 'http://example.com/ensemble');
  assert.equal(config.normalizeServerUrl('  https://example.com:8443/base  '), 'https://example.com:8443/base');
  assert.throws(() => config.normalizeServerUrl('ftp://example.com'), /Unsupported server URL protocol/);
  assert.throws(() => config.normalizeServerUrl('http://example.com/?x=1'), /query string or hash/);
  assert.throws(() => config.normalizeServerUrl(''), /cannot be empty/);
});

test('config and credentials are written with restrictive permissions and validated', () => {
  config.saveConfig({
    serverUrl: 'http://localhost:3001/',
    defaultModelId: 'model-one',
    defaultPermissionPolicy: 'auto-read',
    defaultThinkingLevel: 'high',
    color: 'never',
  });
  assert.equal(statSync(tempDir).mode & 0o777, 0o700);
  assert.equal(statSync(config.getConfigPath()).mode & 0o777, 0o600);
  const loaded = config.loadConfig();
  assert.deepEqual(loaded, {
    serverUrl: 'http://localhost:3001',
    defaultModelId: 'model-one',
    defaultPermissionPolicy: 'auto-read',
    defaultThinkingLevel: 'high',
    color: 'never',
  });
  assert.equal(config.configFileMode(config.getConfigPath()), 0o600);
  const rawConfig = readFileSync(config.getConfigPath(), 'utf8');
  assert.doesNotMatch(rawConfig, /cookie|session/i);

  assert.equal(config.canonicalConfigKey('server'), 'serverUrl');
  assert.equal(config.canonicalConfigKey('permission-policy'), 'defaultPermissionPolicy');
  assert.equal(config.canonicalConfigKey('thinking'), 'defaultThinkingLevel');
  assert.equal(config.validateConfigValue('defaultPermissionPolicy', 'ask'), 'ask');
  assert.deepEqual(config.validateConfigValue('color', 'always'), 'always');
  assert.throws(() => config.canonicalConfigKey('bogus'), UsageError);
  assert.throws(() => config.validateConfigValue('color', 'rainbow'), /Invalid color mode/);
  assert.throws(
    () => config.validateConfigValue('defaultThinkingLevel', 'ultra'),
    /Invalid thinking level/
  );
});

test('sessions are stored per server in a 0600 credentials file and can be updated/removed', () => {
  config.saveCredentials({ sessions: {} });
  const user = {
    id: 'usr_1',
    username: 'alice',
    email: 'alice@example.com',
    role: 'admin',
    createdAt: Date.now(),
  };
  config.storeSession('http://localhost:3001/', 'ensemble_session=token-one', user);
  config.storeSession('https://other.example/base', 'ensemble_session=token-two');
  assert.equal(statSync(config.getCredentialsPath()).mode & 0o777, 0o600);
  const creds = config.loadCredentials();
  assert.equal(creds.sessions['http://localhost:3001'].cookie, 'ensemble_session=token-one');
  assert.equal(creds.sessions['http://localhost:3001'].username, 'alice');
  assert.equal(creds.sessions['https://other.example/base'].cookie, 'ensemble_session=token-two');

  config.updateStoredUser('http://localhost:3001', { ...user, username: 'alice2' });
  assert.equal(config.getStoredSession('http://localhost:3001')?.username, 'alice2');
  assert.equal(config.getStoredSession('http://missing.example'), null);

  assert.equal(config.removeSession('https://other.example/base'), true);
  assert.equal(config.removeSession('https://other.example/base'), false);
  assert.equal(Object.keys(config.loadCredentials().sessions).length, 1);
});

test('server URL and cookie resolution follow flag > env > config > default', () => {
  const savedEnv = {
    ENSEMBLE_SERVER: process.env.ENSEMBLE_SERVER,
    ENSEMBLE_SESSION: process.env.ENSEMBLE_SESSION,
    ENSEMBLE_COOKIE: process.env.ENSEMBLE_COOKIE,
  };
  try {
    delete process.env.ENSEMBLE_SERVER;
    delete process.env.ENSEMBLE_SESSION;
    delete process.env.ENSEMBLE_COOKIE;
    config.saveConfig({ serverUrl: 'http://configured.example' });

    assert.deepEqual(config.resolveServerUrl(undefined, config.loadConfig()), {
      url: 'http://configured.example',
      source: 'config',
    });
    process.env.ENSEMBLE_SERVER = 'http://env.example/';
    assert.deepEqual(config.resolveServerUrl(undefined, config.loadConfig()), {
      url: 'http://env.example',
      source: 'env',
    });
    assert.deepEqual(config.resolveServerUrl('http://flag.example/', config.loadConfig()), {
      url: 'http://flag.example',
      source: 'flag',
    });
    delete process.env.ENSEMBLE_SERVER;
    assert.deepEqual(config.resolveServerUrl(undefined, {}), {
      url: config.DEFAULT_SERVER_URL,
      source: 'default',
    });

    config.saveConfig({});
    config.storeSession('http://localhost:3001', 'ensemble_session=stored-token');
    assert.equal(
      config.resolveCookieHeader('http://localhost:3001'),
      'ensemble_session=stored-token'
    );
    process.env.ENSEMBLE_SESSION = 'env-token';
    assert.equal(config.resolveCookieHeader('http://localhost:3001'), 'ensemble_session=env-token');
    process.env.ENSEMBLE_COOKIE = 'ensemble_session=full; other=1';
    assert.equal(
      config.resolveCookieHeader('http://localhost:3001'),
      'ensemble_session=full; other=1'
    );
    delete process.env.ENSEMBLE_COOKIE;
    delete process.env.ENSEMBLE_SESSION;
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('extractSessionCookie finds ensemble_session among Set-Cookie headers', () => {
  assert.equal(
    config.extractSessionCookie([
      'other=1; Path=/',
      'ensemble_session=abc.def; Path=/; HttpOnly; SameSite=Lax',
    ]),
    'ensemble_session=abc.def'
  );
  assert.equal(config.extractSessionCookie(['other=1; Path=/']), null);
  assert.equal(
    config.normalizeCookieInput('abc.def'),
    'ensemble_session=abc.def'
  );
  assert.equal(
    config.normalizeCookieInput('ensemble_session=abc.def'),
    'ensemble_session=abc.def'
  );
});
