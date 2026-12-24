import readline from 'node:readline';
import type { WritableLike } from './renderer.js';

export interface TerminalIo {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
}

export function defaultTerminalIo(): TerminalIo {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
}

export async function readStdinText(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function promptLine(
  promptText: string,
  stdin: NodeJS.ReadStream,
  stdout: WritableLike
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const rl = readline.createInterface({
      input: stdin,
      output: stdout as NodeJS.WritableStream,
      terminal: Boolean((stdin as { isTTY?: boolean }).isTTY),
    });
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(value);
    };
    rl.on('SIGINT', () => {
      stdout.write('\n');
      finish(null);
    });
    rl.question(promptText, (answer) => finish(answer));
    rl.on('close', () => finish(null));
  });
}

export function promptSecret(
  promptText: string,
  stdin: NodeJS.ReadStream,
  stdout: WritableLike
): Promise<string | null> {
  return new Promise((resolve) => {
    if (!stdin.isTTY) {
      stdout.write('\n');
      resolve(null);
      return;
    }
    stdout.write(promptText);
    let buffer = '';
    let settled = false;
    const previousRaw = Boolean(stdin.isRaw);

    const cleanup = () => {
      stdin.removeListener('data', onData);
      try {
        stdin.setRawMode(previousRaw);
      } catch {
        // ignore
      }
      stdin.pause();
    };
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout.write('\n');
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          finish(buffer);
          return;
        }
        if (ch === '\u0003') {
          finish(null);
          return;
        }
        if (ch === '\u0004') {
          finish(buffer);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          buffer = buffer.slice(0, -1);
          continue;
        }
        if (ch === '\u001b') continue;
        if (ch >= ' ') buffer += ch;
      }
    };

    try {
      stdin.setRawMode(true);
    } catch {
      resolve(null);
      return;
    }
    stdin.resume();
    stdin.on('data', onData);
  });
}

export function createAskLine(
  stdin: NodeJS.ReadStream,
  stdout: WritableLike,
  options: { terminal?: boolean; onSigint?: () => void } = {}
): { askLine: (promptText: string) => Promise<string | null>; close: () => void } {
  const rl = readline.createInterface({
    input: stdin,
    output: stdout as NodeJS.WritableStream,
    terminal: options.terminal ?? Boolean(stdin.isTTY && (stdout as { isTTY?: boolean }).isTTY),
  });
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });
  if (options.onSigint) {
    rl.on('SIGINT', () => {
      options.onSigint?.();
    });
  }
  const askLine = (promptText: string): Promise<string | null> =>
    new Promise((resolve) => {
      if (closed) {
        resolve(null);
        return;
      }
      let settled = false;
      const onClose = () => {
        if (settled) return;
        settled = true;
        resolve(null);
      };
      rl.once('close', onClose);
      rl.question(promptText, (answer) => {
        if (settled) return;
        settled = true;
        rl.removeListener('close', onClose);
        resolve(answer);
      });
    });
  return {
    askLine,
    close: () => {
      closed = true;
      try {
        rl.close();
      } catch {
        // ignore
      }
    },
  };
}
