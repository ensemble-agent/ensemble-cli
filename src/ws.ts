import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { WsClientMessage, WsServerMessage } from './types.js';
import { AuthError, ConnectionError } from './errors.js';
import { VERSION } from './version.js';

export interface EnsembleWsOptions {
  serverUrl: string;
  cookieHeader: string;
  reconnect?: boolean;
  maxReconnectAttempts?: number;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  connectTimeoutMs?: number;
  WebSocketImpl?: typeof WebSocket;
  autoProtocols?: boolean;
}

export function wsUrlFromServerUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let pathname = url.pathname.replace(/\/+$/, '');
  pathname = `${pathname}/ws`;
  return `${protocol}//${url.host}${pathname}`;
}

export interface WsEvents {
  open: [reconnected: boolean];
  message: [message: WsServerMessage];
  close: [code: number, reason: string];
  reconnecting: [attempt: number, delayMs: number];
  fatal: [error: Error];
}

export class EnsembleWs extends EventEmitter {
  readonly url: string;
  private readonly cookieHeader: string;
  private readonly reconnectEnabled: boolean;
  private readonly maxReconnectAttempts: number;
  private readonly baseReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly connectTimeoutMs: number;
  private readonly WebSocketImpl: typeof WebSocket;

  private ws: WebSocket | null = null;
  private state: 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' = 'idle';
  private intentionalClose = false;
  private everOpened = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private authFatal = false;

  constructor(options: EnsembleWsOptions) {
    super();
    this.url = wsUrlFromServerUrl(options.serverUrl);
    this.cookieHeader = options.cookieHeader;
    this.reconnectEnabled = options.reconnect ?? true;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 8;
    this.baseReconnectMs = options.baseReconnectMs ?? 400;
    this.maxReconnectMs = options.maxReconnectMs ?? 5000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
  }

  get isOpen(): boolean {
    return this.state === 'open' && this.ws?.readyState === this.WebSocketImpl.OPEN;
  }

  get isClosed(): boolean {
    return this.state === 'closed' || this.state === 'idle';
  }

  async start(): Promise<void> {
    this.intentionalClose = false;
    this.authFatal = false;
    if (this.isOpen) return;
    if (this.state === 'connecting' && this.connectPromise) return this.connectPromise;
    this.clearReconnectTimer();
    this.connectPromise = this.openSocket(false).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async ensureOpen(timeoutMs = 15_000): Promise<void> {
    if (this.isOpen) return;
    if (this.state === 'connecting' && this.connectPromise) {
      await this.connectPromise;
      return;
    }
    if (this.state === 'reconnecting') {
      await this.waitForReconnect(timeoutMs);
      return;
    }
    await this.start();
  }

  private waitForReconnect(timeoutMs: number): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeReconnectWaiter(entry);
        reject(
          new ConnectionError(
            `Timed out waiting for Ensemble WebSocket at ${this.url} to reconnect.`
          )
        );
      }, timeoutMs);
      const entry = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
      };
      this.reconnectWaiters.push(entry);
    });
  }

  private removeReconnectWaiter(entry: { timer: NodeJS.Timeout }): void {
    const idx = this.reconnectWaiters.findIndex((w) => w.timer === entry.timer);
    if (idx >= 0) this.reconnectWaiters.splice(idx, 1);
  }

  private resolveReconnectWaiters(): void {
    const waiters = this.reconnectWaiters.splice(0);
    for (const w of waiters) w.resolve();
  }

  private rejectReconnectWaiters(err: Error): void {
    const waiters = this.reconnectWaiters.splice(0);
    for (const w of waiters) w.reject(err);
  }

  private openSocket(isReconnect: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      this.state = isReconnect ? 'reconnecting' : 'connecting';

      const ws = new this.WebSocketImpl(this.url, {
        headers: {
          Cookie: this.cookieHeader,
          'User-Agent': `ensemble-cli/${VERSION}`,
        },
        handshakeTimeout: this.connectTimeoutMs,
      });
      this.ws = ws;
      let lastError: Error | null = null;

      ws.on('open', () => {
        if (this.ws !== ws) return;
        this.state = 'open';
        this.authFatal = false;
        const wasReconnect = this.everOpened || isReconnect;
        this.everOpened = true;
        this.reconnectAttempts = 0;
        settled = true;
        resolve();
        this.resolveReconnectWaiters();
        this.emit('open', wasReconnect);
      });

      ws.on('message', (data) => {
        if (this.ws !== ws) return;
        let parsed: unknown;
        try {
          const text = Array.isArray(data)
            ? Buffer.concat(data as Buffer[]).toString('utf8')
            : data instanceof ArrayBuffer
              ? Buffer.from(data).toString('utf8')
              : Buffer.from(data as Buffer).toString('utf8');
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object') return;
        const msg = parsed as WsServerMessage;
        if (typeof (msg as { type?: unknown }).type !== 'string') return;
        this.emit('message', msg);
      });

      ws.on('unexpected-response', (_req, res) => {
        const status = res.statusCode ?? 0;
        if (status === 401 || status === 403) {
          lastError = new AuthError(
            `WebSocket authentication failed (${status}). Run "ensemble login" to sign in again.`
          );
          this.authFatal = true;
        } else {
          lastError = new ConnectionError(
            `Ensemble WebSocket upgrade was rejected (HTTP ${status}) at ${this.url}.`
          );
        }
        try {
          res.resume();
        } catch {
          // ignore
        }
        ws.terminate();
      });

      ws.on('error', (err) => {
        if (this.ws !== ws || lastError) return;
        const statusMatch = /Unexpected server response: (\d+)/.exec(err.message);
        if (statusMatch && (statusMatch[1] === '401' || statusMatch[1] === '403')) {
          this.authFatal = true;
          lastError = new AuthError(
            `WebSocket authentication failed (${statusMatch[1]}). Run "ensemble login" to sign in again.`
          );
          return;
        }
        const detail = (err as NodeJS.ErrnoException).code ?? err.message;
        lastError = new ConnectionError(
          `Could not connect to Ensemble WebSocket at ${this.url} (${detail}).`
        );
      });

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString?.() ?? '';
        if (this.ws === ws) this.ws = null;

        if (!settled) {
          settled = true;
          const err =
            lastError ??
            new ConnectionError(
              `Could not connect to Ensemble WebSocket at ${this.url}${
                code ? ` (code ${code}${reason ? `: ${reason}` : ''})` : ''
              }.`
            );
          reject(err);
          if (isReconnect && !this.authFatal && !this.intentionalClose) {
            this.state = 'reconnecting';
            this.scheduleReconnect();
          } else {
            this.state = 'closed';
            if (isReconnect) {
              this.rejectReconnectWaiters(err);
              if (this.authFatal) this.emit('fatal', err);
            }
          }
          return;
        }

        this.emit('close', code, reason);
        if (this.intentionalClose || this.authFatal) {
          this.state = 'closed';
          if (this.authFatal && lastError) this.emit('fatal', lastError);
          this.rejectReconnectWaiters(
            lastError ?? new ConnectionError('WebSocket connection closed.')
          );
          return;
        }
        if (!this.reconnectEnabled) {
          this.state = 'closed';
          const err =
            lastError ??
            new ConnectionError(`Connection to Ensemble at ${this.url} was closed.`);
          this.rejectReconnectWaiters(err);
          this.emit('fatal', err);
          return;
        }
        this.state = 'reconnecting';
        this.scheduleReconnect();
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.intentionalClose || this.authFatal || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > this.maxReconnectAttempts) {
      const err = new ConnectionError(
        `Lost connection to Ensemble at ${this.url} after ${this.maxReconnectAttempts} reconnect attempts.`
      );
      this.state = 'closed';
      this.rejectReconnectWaiters(err);
      this.emit('fatal', err);
      return;
    }
    const delayMs = Math.min(
      this.maxReconnectMs,
      this.baseReconnectMs * 2 ** (this.reconnectAttempts - 1)
    );
    this.emit('reconnecting', this.reconnectAttempts, delayMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalClose) return;
      this.openSocket(true).catch(() => {
        // close handler schedules the next attempt
      });
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  send(message: WsClientMessage): boolean {
    if (!this.isOpen || !this.ws) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  async close(): Promise<void> {
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.rejectReconnectWaiters(new ConnectionError('WebSocket client closed.'));
    const ws = this.ws;
    this.ws = null;
    this.state = 'closed';
    if (!ws) return;
    await new Promise<void>((resolve) => {
      if (ws.readyState === this.WebSocketImpl.CLOSED) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        resolve();
      }, 500);
      timer.unref?.();
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        if (ws.readyState === this.WebSocketImpl.CONNECTING) ws.terminate();
        else ws.close(1000, 'bye');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
