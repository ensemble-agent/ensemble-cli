import { test } from 'node:test';
import assert from 'node:assert/strict';

const { clipAnsi, padAnsi, wrapStyledLines, displayWidth } = await import('../dist/tui/ansi.js');
const { composeOverlay, drawBox, padAndClip } = await import('../dist/tui/screen.js');

test('TUI ANSI helpers clip, pad, wrap and measure visible width', () => {
  const colored = '\x1b[38;2;16;185;129mhello world\x1b[0m';
  assert.equal(displayWidth(colored), 11);
  assert.equal(clipAnsi(colored, 5), '\x1b[38;2;16;185;129mhello\x1b[0m');
  assert.equal(displayWidth(padAnsi(colored, 15)), 15);
  const wrapped = wrapStyledLines('one two three four five', 9, (line) => `[${line}]`);
  assert.ok(wrapped.length > 1);
  assert.ok(wrapped.every((line) => line.startsWith('[') && line.endsWith(']')));
  assert.equal(displayWidth(padAndClip('abc', 6)), 6);
});

test('TUI overlay boxes compose over full-width frames without overflowing', () => {
  const base = Array.from({ length: 10 }, () => 'x'.repeat(60));
  const box = drawBox('Test', ['line 1', 'line 2'], 30, 4, {
    border: (s) => s,
    title: (s) => s,
  });
  assert.equal(box.length, 4);
  const composed = composeOverlay(base, box, 10, 2, 60, 10);
  assert.equal(composed.length, 10);
  assert.ok(composed[2].includes('Test'));
  assert.equal(displayWidth(composed[2]), 60);
  assert.ok(composed[3].includes('line 1'));
});
