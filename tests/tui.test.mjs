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

test('TerminalScreen parses SGR mouse, split escapes, wheel, paste, keys and terminal modes', async () => {
  const { EventEmitter } = await import('node:events');
  const { TerminalScreen } = await import('../dist/tui/screen.js');
  class FakeStream extends EventEmitter {
    constructor() {
      super();
      this.columns = 100;
      this.rows = 30;
      this.isTTY = false;
      this.chunks = [];
    }
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    }
    pause() {}
    resume() {}
    setRawMode() {}
  }
  const stdout = new FakeStream();
  const stdin = new FakeStream();
  const events = [];
  const screen = new TerminalScreen(stdout, stdin, (str, key) => events.push({ str, key }));
  screen.enter();
  const enterOutput = stdout.chunks.join('');
  for (const mode of ['\x1b[?1049h', '\x1b[?1000h', '\x1b[?1006h', '\x1b[?2004h']) {
    assert.ok(enterOutput.includes(mode), `expected ${JSON.stringify(mode)} on enter`);
  }

  stdin.emit('data', Buffer.from('\x1b[<0;5;7M\x1b[<0;5;7m\x1b[<65;10;12M'));
  assert.equal(events.length, 3);
  assert.deepEqual(events[0].key.mouse, {
    button: 'left', action: 'press', x: 4, y: 6, shift: false, alt: false, ctrl: false,
  });
  assert.equal(events[1].key.mouse.action, 'release');
  assert.equal(events[2].key.mouse.button, 'wheelDown');
  assert.equal(events[2].key.mouse.x, 9);
  assert.equal(events[2].key.mouse.y, 11);

  events.length = 0;
  stdin.emit('data', Buffer.from('a\x1b['));
  stdin.emit('data', Buffer.from('<0;2;3M'));
  assert.equal(events.length, 2);
  assert.equal(events[0].str, 'a');
  assert.equal(events[1].key.mouse.x, 1);
  assert.equal(events[1].key.mouse.y, 2);

  events.length = 0;
  stdin.emit('data', Buffer.from('\x1b[200~hello\nworld\x1b[20'));
  stdin.emit('data', Buffer.from('1~'));
  assert.equal(events.length, 1);
  assert.equal(events[0].key.paste, true);
  assert.equal(events[0].str, 'hello\nworld');

  events.length = 0;
  stdin.emit('data', Buffer.from('\x0b\x1b[14~\x1bOS'));
  assert.deepEqual(events.map((e) => e.key.name), ['k', 'f4', 'f4']);
  assert.equal(events[0].key.ctrl, true);
  assert.equal(events[0].str, '');

  events.length = 0;
  stdin.emit('data', Buffer.from('\x1b'));
  assert.equal(events.length, 0);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(events.length, 1);
  assert.equal(events[0].key.name, 'escape');

  screen.leave();
  const leaveOutput = stdout.chunks.join('');
  for (const mode of ['\x1b[?2004l', '\x1b[?1006l', '\x1b[?1000l', '\x1b[?1049l']) {
    assert.ok(leaveOutput.includes(mode), `expected ${JSON.stringify(mode)} on leave`);
  }
});
