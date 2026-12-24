import { test } from 'node:test';
import assert from 'node:assert/strict';

const { renderMarkLines } = await import('../dist/brand.js');
const { createTheme, stripAnsi, visibleLength } = await import('../dist/format.js');

test('terminal brand mark renders the stacked-chevron icon with braille resolution', () => {
  const plain = renderMarkLines(createTheme(false), 7);
  assert.ok(plain.length >= 4);
  assert.equal(new Set(plain.map((l) => l.length)).size, 1);
  assert.ok(plain.some((line) => /[\u2800-\u28ff]/.test(line)));
  // Braille characters, not the old zigzag ASCII art.
  assert.ok(!plain.join('\n').includes('╱'));
  assert.equal(visibleLength(plain[0]), 7);

  const color = renderMarkLines(createTheme(true), 7);
  assert.ok(color.some((line) => line.includes('\x1b[38;2;')));
  assert.ok(color.every((line) => visibleLength(line) === 7));
  assert.ok(stripAnsi(color.join('')).includes('⣠'));
});
