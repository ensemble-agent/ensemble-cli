import { stripAnsi } from '../format.js';

const ANSI_TOKEN_RE = /(\x1b\[[0-9;]*m)/g;

function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    width += charWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

export function clipAnsi(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (displayWidth(text) <= maxWidth) return text;
  let out = '';
  let width = 0;
  let lastIndex = 0;
  let clipped = false;
  ANSI_TOKEN_RE.lastIndex = 0;
  const tokens: Array<{ index: number; token: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(text)) !== null) {
    tokens.push({ index: match.index, token: match[0] });
  }
  const appendVisible = (chunk: string) => {
    for (const ch of chunk) {
      const w = charWidth(ch.codePointAt(0) ?? 0);
      if (width + w > maxWidth) {
        clipped = true;
        return false;
      }
      out += ch;
      width += w;
    }
    return true;
  };
  // Walk segments between SGR tokens.
  let pos = 0;
  let shouldContinue = true;
  while (shouldContinue && pos < text.length) {
    const next = tokens.find((t) => t.index >= pos);
    const end = next ? next.index : text.length;
    if (end > pos) {
      shouldContinue = appendVisible(text.slice(pos, end));
      pos = end;
      if (!shouldContinue) break;
    }
    if (next && next.index === pos) {
      out += next.token;
      pos += next.token.length;
    } else if (!next) {
      break;
    }
  }
  void lastIndex;
  if (clipped) out += '\x1b[0m';
  return out;
}

export function padAnsi(text: string, width: number): string {
  const clipped = clipAnsi(text, width);
  const pad = Math.max(0, width - displayWidth(clipped));
  return `${clipped}${' '.repeat(pad)}`;
}

export function padPlain(text: string, width: number): string {
  const plain = text.length > width ? text.slice(0, Math.max(0, width)) : text;
  return `${plain}${' '.repeat(Math.max(0, width - plain.length))}`;
}

export function wrapStyledLines(
  text: string,
  width: number,
  styleLine?: (line: string) => string
): string[] {
  const safeWidth = Math.max(8, width);
  const sourceLines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const raw of sourceLines) {
    if (raw.length === 0) {
      out.push(styleLine ? styleLine('') : '');
      continue;
    }
    // Preserve leading indentation on wrapped lines.
    const indentMatch = raw.match(/^\s*/);
    const indent = indentMatch ? indentMatch[0] : '';
    let remaining = raw;
    while (remaining.length > safeWidth) {
      let cut = remaining.lastIndexOf(' ', safeWidth);
      if (cut < Math.floor(safeWidth * 0.35)) cut = safeWidth;
      const piece = remaining.slice(0, cut);
      out.push(styleLine ? styleLine(piece) : piece);
      remaining = indent + remaining.slice(cut).replace(/^\s+/, '');
      if (remaining.trim() === '') break;
    }
    if (remaining.trim() !== '' || raw.trim() === '') {
      out.push(styleLine ? styleLine(remaining) : remaining);
    }
  }
  return out;
}

export function sliceAnsiByCells(text: string, start: number, width: number): string {
  // Used to compose overlay boxes over full-width base lines. Assumes text is
  // mostly single-width SGR strings produced by the TUI renderer.
  const plain = stripAnsi(text);
  const chars = [...plain];
  if (start >= chars.length) return ' '.repeat(width);
  return padPlain(chars.slice(start, start + width).join(''), width);
}
