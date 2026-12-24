import { StringDecoder } from 'node:string_decoder';
import { clipAnsi, displayWidth, padAnsi } from './ansi.js';

export interface MouseEvent {
  button: 'left' | 'middle' | 'right' | 'wheelUp' | 'wheelDown' | 'other';
  action: 'press' | 'release' | 'drag';
  x: number; // 0-based column
  y: number; // 0-based row
  shift?: boolean;
  alt?: boolean;
  ctrl?: boolean;
}

export interface KeyInfo {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
  mouse?: MouseEvent;
  paste?: boolean;
}

export type KeyHandler = (str: string, key: KeyInfo) => void;

interface ParsedKey {
  str: string;
  key: KeyInfo;
}

const CSI_FINAL_RE = /[\x40-\x7e]/;

export class TerminalScreen {
  cols: number;
  rows: number;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stdin: NodeJS.ReadStream;
  private readonly prev: string[] = [];
  private readonly keyHandler: KeyHandler;
  private readonly resizeHandler: () => void;
  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private pasteMode = false;
  private pasteBuffer = '';
  private escTimer: NodeJS.Timeout | null = null;
  private active = false;
  private entered = false;

  constructor(stdout: NodeJS.WriteStream, stdin: NodeJS.ReadStream, keyHandler: KeyHandler) {
    this.stdout = stdout;
    this.stdin = stdin;
    this.cols = stdout.columns || 120;
    this.rows = stdout.rows || 36;
    this.keyHandler = keyHandler;
    this.onDataBound = (chunk) => this.onData(chunk);
    this.resizeHandler = () => {
      this.cols = this.stdout.columns || 120;
      this.rows = this.stdout.rows || 36;
      this.prev.length = 0;
      if (this.active) this.stdout.write('\x1b[2J\x1b[H');
    };
  }

  enter(): void {
    if (this.entered) return;
    this.entered = true;
    this.active = true;
    if (this.stdin.isTTY) this.stdin.setRawMode(true);
    this.stdin.resume();
    this.stdin.on('data', this.onDataBound);
    this.stdout.on('resize', this.resizeHandler);
    // Alternate screen, hidden cursor, SGR mouse click/wheel, bracketed paste.
    this.stdout.write(
      '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[2J\x1b[H'
    );
  }

  leave(): void {
    if (!this.entered) return;
    this.entered = false;
    this.active = false;
    this.clearEscTimer();
    this.stdin.removeListener('data', this.onDataBound);
    this.stdout.removeListener('resize', this.resizeHandler);
    try {
      if (this.stdin.isTTY) this.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    this.stdin.pause();
    this.stdout.write(
      '\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?25h\x1b[?1049l'
    );
  }

  private clearEscTimer(): void {
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
  }

  private emit(str: string, key: KeyInfo): void {
    this.keyHandler(str, key);
  }

  private flushLoneEscape(): void {
    this.clearEscTimer();
    if (this.buffer.startsWith('\x1b') && this.buffer.length === 1) {
      this.buffer = '';
      this.emit('', { name: 'escape', sequence: '\x1b' });
    }
  }

  private onData(chunk: Buffer | string): void {
    this.clearEscTimer();
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (!text) return;
    this.buffer += text;
    this.processBuffer();
    if (
      this.buffer === '\x1b' &&
      !this.pasteMode &&
      this.active
    ) {
      // Disambiguate a lone Esc from the start of a split escape sequence.
      this.escTimer = setTimeout(() => {
        this.escTimer = null;
        this.flushLoneEscape();
        if (this.buffer) this.processBuffer();
      }, 45);
      this.escTimer.unref?.();
    }
  }

  private processBuffer(): void {
    while (this.buffer.length > 0) {
      if (this.pasteMode) {
        const end = this.buffer.indexOf('\x1b[201~');
        if (end === -1) {
          // Keep a possible partial end marker in the buffer.
          const keep = 6;
          if (this.buffer.length > keep) {
            this.pasteBuffer += this.buffer.slice(0, this.buffer.length - keep);
            this.buffer = this.buffer.slice(this.buffer.length - keep);
          }
          return;
        }
        this.pasteBuffer += this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 6);
        this.pasteMode = false;
        const content = this.pasteBuffer;
        this.pasteBuffer = '';
        this.emit(content, { name: 'paste', paste: true });
        continue;
      }
      if (this.buffer.startsWith('\x1b[200~')) {
        this.pasteMode = true;
        this.pasteBuffer = '';
        this.buffer = this.buffer.slice(6);
        continue;
      }
      const ch = this.buffer[0];
      if (ch === '\x1b') {
        if (this.buffer.length === 1) return; // timer handles lone Esc
        const second = this.buffer[1];
        if (second === '[') {
          let endIdx = -1;
          for (let i = 2; i < this.buffer.length; i += 1) {
            if (CSI_FINAL_RE.test(this.buffer[i])) {
              endIdx = i;
              break;
            }
          }
          if (endIdx === -1) {
            if (this.buffer.length > 64) {
              // Malformed CSI; drop ESC and continue.
              this.buffer = this.buffer.slice(1);
              continue;
            }
            return;
          }
          const seq = this.buffer.slice(0, endIdx + 1);
          this.buffer = this.buffer.slice(endIdx + 1);
          const parsed = parseCsi(seq);
          if (parsed) this.emit(parsed.str, parsed.key);
          continue;
        }
        if (second === 'O') {
          if (this.buffer.length < 3) return;
          const final = this.buffer[2];
          this.buffer = this.buffer.slice(3);
          const parsed = parseSs3(final);
          if (parsed) this.emit(parsed.str, parsed.key);
          continue;
        }
        // Alt/Option + key.
        const next = this.buffer[1];
        this.buffer = this.buffer.slice(2);
        const parsed = charKey(next, { meta: true });
        this.emit(parsed.str, parsed.key);
        continue;
      }
      // Regular characters and control codes.
      if (ch === '\r') {
        if (this.buffer[1] === '\n') this.buffer = this.buffer.slice(2);
        else this.buffer = this.buffer.slice(1);
        this.emit('', { name: 'return', sequence: '\r' });
        continue;
      }
      if (ch === '\n') {
        this.buffer = this.buffer.slice(1);
        this.emit('', { name: 'return', sequence: '\n' });
        continue;
      }
      if (ch === '\t') {
        this.buffer = this.buffer.slice(1);
        this.emit('', { name: 'tab', sequence: '\t' });
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        this.buffer = this.buffer.slice(1);
        this.emit('', { name: 'backspace', sequence: ch });
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code >= 0 && code < 32) {
        this.buffer = this.buffer.slice(1);
        if (code === 0) {
          this.emit('', { name: 'space', ctrl: true, sequence: ch });
        } else if (code >= 1 && code <= 26) {
          const letter = String.fromCharCode(96 + code);
          this.emit('', { name: letter, ctrl: true, sequence: ch });
        }
        continue;
      }
      // Consume one full code point (handles surrogate pairs from the decoder).
      const cp = this.buffer.codePointAt(0) ?? code;
      const char = String.fromCodePoint(cp);
      this.buffer = this.buffer.slice(char.length);
      const parsed = charKey(char, {});
      this.emit(parsed.str, parsed.key);
    }
  }

  render(rawLines: string[]): void {
    if (!this.active) return;
    const cols = Math.max(20, this.cols);
    const rows = Math.max(6, this.rows);
    const lines: string[] = [];
    for (let i = 0; i < rows; i += 1) {
      lines.push(clipAnsi(rawLines[i] ?? '', cols));
    }
    let output = '';
    for (let i = 0; i < rows; i += 1) {
      if (this.prev[i] === lines[i]) continue;
      output += `\x1b[${i + 1};1H${lines[i]}\x1b[0m\x1b[K`;
    }
    if (this.prev.length > rows) {
      for (let i = rows; i < this.prev.length; i += 1) {
        output += `\x1b[${i + 1};1H\x1b[K`;
      }
    }
    if (output) this.stdout.write(output);
    this.prev.length = 0;
    for (let i = 0; i < rows; i += 1) this.prev[i] = lines[i];
  }

  writeRaw(text: string): void {
    this.stdout.write(text);
  }
}

function charKey(char: string, extra: Partial<KeyInfo>): ParsedKey {
  const lower = char.toLowerCase();
  const printable = char >= ' ' && char !== '\x7f';
  return {
    str: printable && !extra.ctrl && !extra.meta ? char : extra.meta ? char : '',
    key: {
      name: char === ' ' ? 'space' : printable ? lower : undefined,
      sequence: char,
      ...extra,
    },
  };
}

function parseModifiers(params: string[]): { ctrl?: boolean; meta?: boolean; shift?: boolean } {
  if (params.length < 2) return {};
  const mod = Number(params[1]);
  if (!Number.isFinite(mod)) return {};
  const m = mod - 1;
  return {
    shift: Boolean(m & 1),
    meta: Boolean(m & 2),
    ctrl: Boolean(m & 4),
  };
}

function parseCsi(seq: string): ParsedKey | null {
  const body = seq.slice(2, -1);
  const final = seq[seq.length - 1];
  // SGR mouse: ESC [ < button ; x ; y (M|m)
  if (body.startsWith('<')) {
    const parts = body.slice(1).split(';');
    if (parts.length !== 3) return null;
    const b = Number(parts[0]);
    const x = Number(parts[1]) - 1;
    const y = Number(parts[2]) - 1;
    if (![b, x, y].every(Number.isFinite)) return null;
    let button: MouseEvent['button'] = 'other';
    if (b & 64) {
      button = b & 1 ? 'wheelDown' : 'wheelUp';
    } else {
      const low = b & 3;
      button = low === 0 ? 'left' : low === 1 ? 'middle' : low === 2 ? 'right' : 'other';
    }
    const mouse: MouseEvent = {
      button,
      action: final === 'm' ? 'release' : b & 32 ? 'drag' : 'press',
      x: Math.max(0, x),
      y: Math.max(0, y),
      shift: Boolean(b & 4),
      alt: Boolean(b & 8),
      ctrl: Boolean(b & 16),
    };
    return { str: '', key: { name: 'mouse', mouse, sequence: seq } };
  }
  const parts = body.split(';');
  const first = parts[0] ?? '';
  if (final === 'A') return { str: '', key: { name: 'up', ...parseModifiers(parts), sequence: seq } };
  if (final === 'B') return { str: '', key: { name: 'down', ...parseModifiers(parts), sequence: seq } };
  if (final === 'C') return { str: '', key: { name: 'right', ...parseModifiers(parts), sequence: seq } };
  if (final === 'D') return { str: '', key: { name: 'left', ...parseModifiers(parts), sequence: seq } };
  if (final === 'H') return { str: '', key: { name: 'home', ...parseModifiers(parts), sequence: seq } };
  if (final === 'F') return { str: '', key: { name: 'end', ...parseModifiers(parts), sequence: seq } };
  if (final === 'Z') return { str: '', key: { name: 'tab', shift: true, sequence: seq } };
  if (final === '~') {
    const code = Number(first);
    const mods = parseModifiers(parts);
    const names: Record<number, string> = {
      1: 'home',
      2: 'insert',
      3: 'delete',
      4: 'end',
      5: 'pageup',
      6: 'pagedown',
      7: 'home',
      8: 'end',
      11: 'f1',
      12: 'f2',
      13: 'f3',
      14: 'f4',
      15: 'f5',
      17: 'f6',
      18: 'f7',
      19: 'f8',
      20: 'f9',
      21: 'f10',
      23: 'f11',
      24: 'f12',
    };
    const name = names[code];
    if (!name) return null;
    return { str: '', key: { name, ...mods, sequence: seq } };
  }
  // Modified F1-F4 via CSI 1;2P etc.
  const mods = parseModifiers(parts);
  const fKey =
    final === 'P' ? 'f1' : final === 'Q' ? 'f2' : final === 'R' ? 'f3' : final === 'S' ? 'f4' : null;
  if (fKey) return { str: '', key: { name: fKey, ...mods, sequence: seq } };
  return null;
}

function parseSs3(final: string): ParsedKey | null {
  const map: Record<string, KeyInfo> = {
    A: { name: 'up' },
    B: { name: 'down' },
    C: { name: 'right' },
    D: { name: 'left' },
    H: { name: 'home' },
    F: { name: 'end' },
    P: { name: 'f1' },
    Q: { name: 'f2' },
    R: { name: 'f3' },
    S: { name: 'f4' },
  };
  const key = map[final];
  if (!key) return null;
  return { str: '', key: { ...key, sequence: `\x1bO${final}` } };
}

export function padAndClip(line: string, width: number): string {
  const widthNow = displayWidth(line);
  if (widthNow > width) return clipAnsi(line, width);
  return `${line}${' '.repeat(Math.max(0, width - widthNow))}`;
}

export function composeOverlay(
  base: string[],
  box: string[],
  x: number,
  y: number,
  cols: number,
  rows: number
): string[] {
  const result = [...base];
  const cleanX = Math.max(0, Math.min(cols, x));
  for (let i = 0; i < box.length; i += 1) {
    const row = y + i;
    if (row < 0 || row >= rows) continue;
    const boxLine = box[i];
    const left = ' '.repeat(cleanX);
    result[row] = padAndClip(`${left}${boxLine}`, cols);
  }
  return result;
}

export function drawBox(
  title: string,
  content: string[],
  width: number,
  height: number,
  colors: {
    border: (s: string) => string;
    title: (s: string) => string;
    reset?: boolean;
  }
): string[] {
  const innerWidth = Math.max(4, width - 4);
  const lines: string[] = [];
  const titleText = ` ${title} `;
  const titleClipped =
    titleText.length > width - 4 ? titleText.slice(0, Math.max(0, width - 4)) : titleText;
  const topRest = Math.max(0, width - 2 - titleClipped.length - 1);
  lines.push(
    colors.border('╭─') +
      colors.title(titleClipped) +
      colors.border(`${'─'.repeat(Math.max(0, topRest))}╮`)
  );
  const bodyRows = Math.max(0, height - 2);
  for (let i = 0; i < bodyRows; i += 1) {
    const raw = content[i] ?? '';
    const clipped = clipAnsi(raw, innerWidth);
    const pad = Math.max(0, innerWidth - displayWidth(clipped));
    lines.push(`${colors.border('│')} ${clipped}${' '.repeat(pad)} ${colors.border('│')}`);
  }
  lines.push(colors.border(`╰${'─'.repeat(Math.max(0, width - 2))}╯`));
  return lines;
}

export function terminalSize(stdout: NodeJS.WriteStream): { cols: number; rows: number } {
  return { cols: stdout.columns || 120, rows: stdout.rows || 36 };
}

export { padAnsi };
