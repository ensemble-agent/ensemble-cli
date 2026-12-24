import { BRAND, type Theme } from './format.js';

// The Ensemble mark is three stacked upward chevrons. These polygons mirror
// assets/icon.svg (viewBox 64x64) so the terminal mark stays the real logo.
const MARK_BANDS: Array<Array<[number, number]>> = [
  [
    [32, 9],
    [53, 20.9],
    [53, 27.2],
    [32, 15.3],
    [11, 27.2],
    [11, 20.9],
  ],
  [
    [32, 21.8],
    [53, 33.7],
    [53, 40],
    [32, 28.1],
    [11, 40],
    [11, 33.7],
  ],
  [
    [32, 34.7],
    [53, 46.6],
    [53, 52.9],
    [32, 41],
    [11, 52.9],
    [11, 46.6],
  ],
];

const MARK_X_MIN = 10;
const MARK_X_MAX = 54;
const MARK_Y_MIN = 8;
const MARK_Y_MAX = 54;

function pointInPolygon(x: number, y: number, polygon: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function insideMark(x: number, y: number): boolean {
  return MARK_BANDS.some((band) => pointInPolygon(x, y, band));
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const num = Number.parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function mixHex(a: string, b: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const mix = (x: number, y: number) => Math.round(x + (y - x) * t);
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${hex(mix(r1, r2))}${hex(mix(g1, g2))}${hex(mix(b1, b2))}`;
}

function brandColorAt(t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped <= 0.5
    ? mixHex(BRAND.mint, BRAND.cyan, clamped * 2)
    : mixHex(BRAND.cyan, BRAND.indigo, (clamped - 0.5) * 2);
}

function fgHex(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[38;2;${r};${g};${b}m`;
}

const BRAILLE_DOTS: Array<[number, number, number]> = [
  [0x01, 0, 0],
  [0x02, 0, 1],
  [0x04, 0, 2],
  [0x40, 0, 3],
  [0x08, 1, 0],
  [0x10, 1, 1],
  [0x20, 1, 2],
  [0x80, 1, 3],
];

/**
 * Renders the stacked-chevron Ensemble mark with high-resolution Braille cells.
 * With color enabled each cell follows the mint -> cyan -> indigo brand gradient.
 */
export function renderMarkLines(theme: Theme, cellsWidth = 10): string[] {
  const width = Math.max(4, Math.min(16, Math.floor(cellsWidth)));
  const aspect = (MARK_X_MAX - MARK_X_MIN) / (MARK_Y_MAX - MARK_Y_MIN);
  const pixelWidth = width * 2;
  const pixelHeight = Math.max(8, Math.round(pixelWidth / aspect));
  const rows = Math.max(3, Math.ceil(pixelHeight / 4));
  const lines: string[] = [];

  for (let row = 0; row < rows; row += 1) {
    let line = '';
    for (let col = 0; col < width; col += 1) {
      let bits = 0;
      for (const [bit, dx, dy] of BRAILLE_DOTS) {
        const px = col * 2 + dx;
        const py = row * 4 + dy;
        if (py >= pixelHeight) continue;
        const sx = MARK_X_MIN + ((px + 0.5) / pixelWidth) * (MARK_X_MAX - MARK_X_MIN);
        const sy = MARK_Y_MIN + ((py + 0.5) / pixelHeight) * (MARK_Y_MAX - MARK_Y_MIN);
        if (insideMark(sx, sy)) bits |= bit;
      }
      if (!bits) {
        line += ' ';
        continue;
      }
      const glyph = String.fromCodePoint(0x2800 + bits);
      if (!theme.enabled) {
        line += glyph;
        continue;
      }
      const centerX = MARK_X_MIN + ((col + 0.5) / width) * (MARK_X_MAX - MARK_X_MIN);
      const centerY = MARK_Y_MIN + ((row + 0.5) / rows) * (MARK_Y_MAX - MARK_Y_MIN);
      const t = Math.max(
        0,
        Math.min(1, ((centerX - 11) / 42) * 0.55 + ((centerY - 9) / 45) * 0.45)
      );
      line += `${fgHex(brandColorAt(t))}${glyph}\x1b[0m`;
    }
    lines.push(line);
  }
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  return lines;
}

export const MARK_DEFAULT_WIDTH = 10;
