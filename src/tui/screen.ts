import readline from 'node:readline';
import { clipAnsi, displayWidth, padAnsi } from './ansi.js';

export interface KeyInfo {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
}

export type KeyHandler = (str: string, key: KeyInfo) => void;

export class TerminalScreen {
  cols: number;
  rows: number;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stdin: NodeJS.ReadStream;
  private readonly prev: string[] = [];
  private readonly keyHandler: KeyHandler;
  private readonly resizeHandler: () => void;
  private active = false;
  private entered = false;

  constructor(stdout: NodeJS.WriteStream, stdin: NodeJS.ReadStream, keyHandler: KeyHandler) {
    this.stdout = stdout;
    this.stdin = stdin;
    this.cols = stdout.columns || 120;
    this.rows = stdout.rows || 36;
    this.keyHandler = keyHandler;
    this.resizeHandler = () => {
      this.cols = this.stdout.columns || 120;
      this.rows = this.stdout.rows || 36;
      this.prev.length = 0;
      if (this.active) {
        this.stdout.write('\x1b[2J\x1b[H');
      }
    };
  }

  enter(): void {
    if (this.entered) return;
    this.entered = true;
    this.active = true;
    readline.emitKeypressEvents(this.stdin, { escapeCodeTimeout: 50 } as unknown as readline.Interface);
    if (this.stdin.isTTY) this.stdin.setRawMode(true);
    this.stdin.resume();
    this.stdin.on('keypress', this.keyHandler);
    this.stdout.on('resize', this.resizeHandler);
    this.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
  }

  leave(): void {
    if (!this.entered) return;
    this.entered = false;
    this.active = false;
    this.stdin.removeListener('keypress', this.keyHandler);
    this.stdout.removeListener('resize', this.resizeHandler);
    try {
      if (this.stdin.isTTY) this.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    this.stdin.pause();
    this.stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l');
  }

  render(rawLines: string[]): void {
    if (!this.active) return;
    const cols = Math.max(20, this.cols);
    const rows = Math.max(6, this.rows);
    const lines: string[] = [];
    for (let i = 0; i < rows; i += 1) {
      const raw = rawLines[i] ?? '';
      lines.push(clipAnsi(raw, cols));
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
  const titleClipped = titleText.length > width - 4 ? titleText.slice(0, Math.max(0, width - 4)) : titleText;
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
    lines.push(
      `${colors.border('│')} ${clipped}${' '.repeat(pad)} ${colors.border('│')}`
    );
  }
  lines.push(colors.border(`╰${'─'.repeat(Math.max(0, width - 2))}╯`));
  return lines;
}

export function terminalSize(stdout: NodeJS.WriteStream): { cols: number; rows: number } {
  return { cols: stdout.columns || 120, rows: stdout.rows || 36 };
}

export { padAnsi };
