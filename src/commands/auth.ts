import type { CliContext } from '../context.js';
import { fetchCurrentUser, writeJson } from '../context.js';
import type { ParsedFlags } from '../args.js';
import {
  extractSessionCookie,
  getSetCookieHeaders,
  removeSession,
  saveConfig,
  storeSession,
} from '../config.js';
import { promptLine, promptSecret } from '../io.js';
import { ApiError, AuthError, CliError, ConnectionError, EXIT, UsageError } from '../errors.js';
import type { HealthResponse, UserPublic } from '../types.js';
import { formatDateTime, formatKeyValues } from '../format.js';

export async function runLogin(ctx: CliContext, args: string[], flags: ParsedFlags): Promise<number> {
  if (args.length > 1) {
    throw new UsageError('Usage: ensemble login [identifier] [--password <password>]');
  }
  let identifier =
    (typeof flags.identifier === 'string' ? flags.identifier.trim() : '') || args[0]?.trim() || '';
  if (!identifier) {
    if (!ctx.stdinIsTTY) {
      throw new UsageError(
        'Username or email is required. Pass it as an argument or use --identifier.'
      );
    }
    const answer = await promptLine('Username or email: ', ctx.stdin, ctx.stdout);
    if (answer === null) throw new CliError('Login cancelled.', EXIT.CANCELLED);
    identifier = answer.trim();
  }
  if (!identifier) throw new UsageError('Username or email cannot be empty.');

  let password =
    (typeof flags.password === 'string' ? flags.password : '') ||
    process.env.ENSEMBLE_PASSWORD ||
    '';
  if (!password) {
    if (!ctx.stdinIsTTY) {
      throw new UsageError('Password is required. Use --password or set ENSEMBLE_PASSWORD.');
    }
    const answer = await promptSecret('Password: ', ctx.stdin, ctx.stdout);
    if (answer === null) throw new CliError('Login cancelled.', EXIT.CANCELLED);
    password = answer;
  }
  if (!password) throw new UsageError('Password cannot be empty.');

  let data: { user: UserPublic };
  let headers: Headers;
  try {
    const raw = await ctx.api.requestRaw<{ user: UserPublic }>(
      'POST',
      '/api/auth/login',
      { identifier, password },
      { authContext: 'credentials' }
    );
    data = raw.data;
    headers = raw.headers;
  } catch (err) {
    if (err instanceof AuthError || err instanceof ApiError) {
      throw new AuthError(`Login failed: ${err.message}`);
    }
    throw err;
  }
  const cookie = extractSessionCookie(getSetCookieHeaders(headers));
  if (!cookie) {
    throw new CliError(
      'Login succeeded, but the server did not return an ensemble_session cookie. Check the server URL and any reverse proxy cookie settings.'
    );
  }
  storeSession(ctx.serverUrl, cookie, data.user);
  if (!ctx.config.serverUrl) saveConfig({ ...ctx.config, serverUrl: ctx.serverUrl });
  if (ctx.json) {
    writeJson(ctx.stdout, { server: ctx.serverUrl, user: data.user });
    return EXIT.OK;
  }
  ctx.stdout.write(
    `Signed in as ${ctx.theme.bold(data.user.username)} (${data.user.role}) on ${ctx.serverUrl}.\n`
  );
  return EXIT.OK;
}

export async function runRegister(
  ctx: CliContext,
  args: string[],
  flags: ParsedFlags
): Promise<number> {
  if (args.length > 0) {
    throw new UsageError(
      'Usage: ensemble register [--username <name>] [--email <email>] [--password <password>]'
    );
  }
  let username = typeof flags.username === 'string' ? flags.username.trim() : '';
  let email = typeof flags.email === 'string' ? flags.email.trim() : '';
  let password =
    (typeof flags.password === 'string' ? flags.password : '') ||
    process.env.ENSEMBLE_PASSWORD ||
    '';

  if (!username || !email) {
    if (!ctx.stdinIsTTY) {
      const missing = [!username ? '--username' : '', !email ? '--email' : ''].filter(Boolean).join(', ');
      throw new UsageError(`Registration requires ${missing}.`);
    }
    if (!username) {
      const answer = await promptLine('Username: ', ctx.stdin, ctx.stdout);
      if (answer === null) throw new CliError('Registration cancelled.', EXIT.CANCELLED);
      username = answer.trim();
    }
    if (!email) {
      const answer = await promptLine('Email: ', ctx.stdin, ctx.stdout);
      if (answer === null) throw new CliError('Registration cancelled.', EXIT.CANCELLED);
      email = answer.trim();
    }
  }
  if (!password) {
    if (!ctx.stdinIsTTY) {
      throw new UsageError('Password is required. Use --password or set ENSEMBLE_PASSWORD.');
    }
    const answer = await promptSecret('Password (min 6 chars): ', ctx.stdin, ctx.stdout);
    if (answer === null) throw new CliError('Registration cancelled.', EXIT.CANCELLED);
    password = answer;
  }

  let data: { user: UserPublic };
  let headers: Headers;
  try {
    const raw = await ctx.api.requestRaw<{ user: UserPublic }>(
      'POST',
      '/api/auth/register',
      { username, email, password },
      { authContext: 'credentials' }
    );
    data = raw.data;
    headers = raw.headers;
  } catch (err) {
    if (err instanceof AuthError || err instanceof ApiError) {
      throw new AuthError(`Registration failed: ${err.message}`);
    }
    throw err;
  }
  const cookie = extractSessionCookie(getSetCookieHeaders(headers));
  if (!cookie) {
    throw new CliError(
      'Registration succeeded, but the server did not return an ensemble_session cookie. Check the server URL and reverse proxy cookie settings.'
    );
  }
  storeSession(ctx.serverUrl, cookie, data.user);
  if (!ctx.config.serverUrl) saveConfig({ ...ctx.config, serverUrl: ctx.serverUrl });
  if (ctx.json) {
    writeJson(ctx.stdout, { server: ctx.serverUrl, user: data.user });
    return EXIT.OK;
  }
  ctx.stdout.write(
    `Registered ${ctx.theme.bold(data.user.username)} (${data.user.role}) and signed in on ${ctx.serverUrl}.\n`
  );
  return EXIT.OK;
}

export async function runLogout(ctx: CliContext): Promise<number> {
  const cookie = ctx.api.getCookieHeader();
  const hadStored = Boolean(ctx.storedSession);
  if (!cookie) {
    if (ctx.json) {
      writeJson(ctx.stdout, { ok: true, server: ctx.serverUrl, hadSession: false });
      return EXIT.OK;
    }
    ctx.stdout.write(`Not signed in to ${ctx.serverUrl}.\n`);
    return EXIT.OK;
  }
  try {
    await ctx.api.logout();
  } catch (err) {
    if (err instanceof ConnectionError) {
      ctx.stderr.write(
        ctx.theme.warning(
          `Warning: could not reach ${ctx.serverUrl} to revoke the session (${err.message}). Clearing local credentials.`
        ) + '\n'
      );
    } else if (!(err instanceof AuthError)) {
      throw err;
    }
  }
  const removed = removeSession(ctx.serverUrl);
  if (ctx.json) {
    writeJson(ctx.stdout, {
      ok: true,
      server: ctx.serverUrl,
      hadSession: true,
      removedLocalSession: removed || hadStored,
    });
    return EXIT.OK;
  }
  ctx.stdout.write(`Signed out of ${ctx.serverUrl}.\n`);
  return EXIT.OK;
}

export async function runWhoami(ctx: CliContext): Promise<number> {
  const { user, status } = await fetchCurrentUser(ctx);
  if (ctx.json) {
    writeJson(ctx.stdout, { server: ctx.serverUrl, ...status });
    return EXIT.OK;
  }
  ctx.stdout.write(
    `${ctx.theme.bold(user.username)} ${ctx.theme.muted(`(${user.role})`)} on ${ctx.serverUrl}\n`
  );
  ctx.stdout.write(
    formatKeyValues(
      [
        ['User ID', user.id],
        ['Email', user.email],
        ['Role', user.role],
        ['Created', formatDateTime(user.createdAt)],
        ['Registration', status.allowRegistration ? 'open' : 'closed'],
        ['Users', status.hasUsers ? 'configured' : 'none yet'],
      ],
      ctx.theme
    ) + '\n'
  );
  return EXIT.OK;
}

export async function runHealth(ctx: CliContext): Promise<number> {
  const health: HealthResponse = await ctx.api.health();
  if (ctx.json) {
    writeJson(ctx.stdout, { server: ctx.serverUrl, ...health });
    return EXIT.OK;
  }
  ctx.stdout.write(
    formatKeyValues(
      [
        ['Server', ctx.serverUrl],
        ['Status', health.ok ? ctx.theme.success('ok') : ctx.theme.danger('unhealthy')],
        [
          'Docker',
          health.dockerAvailable
            ? ctx.theme.success('available')
            : ctx.theme.warning('unavailable'),
        ],
        ...(health.projectRoot ? [['Project root', health.projectRoot] as [string, string]] : []),
      ],
      ctx.theme
    ) + '\n'
  );
  return EXIT.OK;
}

