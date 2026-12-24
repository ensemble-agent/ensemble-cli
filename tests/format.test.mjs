import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  createTheme,
  shouldUseColor,
  stripAnsi,
  visibleLength,
  formatTable,
  formatRelativeTime,
  formatDuration,
  truncateText,
  resolveModelRef,
  filterModels,
  modelProviderLabel,
  defaultModelSelection,
  policyDescription,
} = await import('../dist/format.js');
const { UsageError } = await import('../dist/errors.js');

const models = [
  {
    id: 'model-a',
    displayName: 'Alpha Pro',
    iconKey: 'sandbox',
    providerGroup: null,
    kind: 'model',
    thinkingLevels: ['low', 'high'],
  },
  {
    id: 'model-b',
    displayName: 'Alpha Mini',
    iconKey: 'openai',
    providerGroup: null,
    kind: 'model',
  },
  {
    id: 'model-c',
    displayName: 'Beta',
    iconKey: 'claude',
    providerGroup: 'Internal Lab',
    kind: 'model',
  },
  {
    id: 'agent-1',
    displayName: 'Review Agent',
    iconKey: 'agent',
    providerGroup: 'Your Agents',
    kind: 'agent',
    agentId: 'agent-1',
  },
  {
    id: 'model-hidden',
    displayName: 'Hidden',
    iconKey: 'gemini',
    providerGroup: null,
    kind: 'model',
    isHidden: true,
  },
];

test('theme applies ANSI only when enabled and strips cleanly', () => {
  const plain = createTheme(false);
  assert.equal(plain.mint('hi'), 'hi');
  assert.equal(plain.gradient('Ensemble'), 'Ensemble');
  const color = createTheme(true);
  const minted = color.mint('hi');
  assert.match(minted, /\x1b\[38;2;16;185;129mhi\x1b\[0m/);
  assert.equal(stripAnsi(minted), 'hi');
  assert.equal(visibleLength(minted), 2);
  const grad = color.gradient('Ab');
  assert.match(grad, /\x1b\[38;2;/);
  assert.equal(stripAnsi(grad), 'Ab');
});

test('shouldUseColor respects explicit modes and environment', () => {
  assert.equal(shouldUseColor('always', false, {}), true);
  assert.equal(shouldUseColor('never', true, { FORCE_COLOR: '1' }), false);
  assert.equal(shouldUseColor('auto', true, {}), true);
  assert.equal(shouldUseColor('auto', false, {}), false);
  assert.equal(shouldUseColor('auto', true, { NO_COLOR: '1' }), false);
  assert.equal(shouldUseColor('auto', false, { FORCE_COLOR: '1' }), true);
  assert.equal(shouldUseColor('auto', true, { TERM: 'dumb' }), false);
});

test('table formatting aligns visible width even with ANSI', () => {
  const theme = createTheme(true);
  const table = formatTable(
    ['ID', 'Name'],
    [
      ['a', theme.mint('Hello')],
      ['long-id', 'World'],
    ],
    { indent: '  ', compact: true }
  );
  const lines = stripAnsi(table).split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes('Hello'));
  const plain = formatTable(['A', 'B'], [['x', 'y']], { compact: false });
  assert.match(plain, /─/);

  assert.match(formatRelativeTime(Date.now() - 5_000), /just now/);
  assert.match(formatRelativeTime(Date.now() - 120_000), /2m ago/);
  assert.equal(formatDuration(450), '450ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(truncateText('abcdefghij', 5), 'abcd…');
  assert.equal(policyDescription('auto-all'), 'Auto-approve all tool calls');
});

test('resolveModelRef resolves exact ids, names, unique substrings and agent-only queries', () => {
  assert.equal(resolveModelRef(models, 'model-a').id, 'model-a');
  assert.equal(resolveModelRef(models, 'alpha pro').id, 'model-a');
  assert.equal(resolveModelRef(models, 'beta').id, 'model-c');
  assert.equal(resolveModelRef(models, 'model-c').id, 'model-c');
  assert.equal(resolveModelRef(models, 'alpha', { provider: 'Ensemble' }).id, 'model-a');
  assert.equal(resolveModelRef(models, 'review', { agentOnly: true }).id, 'agent-1');
  assert.throws(() => resolveModelRef(models, 'alpha'), /Ambiguous model/);
  assert.throws(() => resolveModelRef(models, 'nope'), /No matching model/);
  assert.throws(() => resolveModelRef(models, 'beta', { agentOnly: true }), /No matching agent/);
  assert.throws(
    () => resolveModelRef(models, 'alpha', { provider: 'NoSuchProvider' }),
    /No matching model/
  );

  assert.deepEqual(
    filterModels(models, { agentsOnly: true }).map((m) => m.id),
    ['agent-1']
  );
  assert.deepEqual(
    filterModels(models, { modelsOnly: true }).map((m) => m.id),
    ['model-a', 'model-b', 'model-c', 'model-hidden']
  );
  assert.deepEqual(
    filterModels(models, { provider: 'Ensemble' }).map((m) => m.id),
    ['model-a']
  );
  assert.equal(modelProviderLabel(models[0]), 'Ensemble');
  assert.equal(modelProviderLabel(models[1]), 'GPT / OpenAI');
  assert.equal(modelProviderLabel(models[3]), 'Your Agents');
  assert.equal(modelProviderLabel(models[4]), 'Gemini');
  assert.equal(defaultModelSelection(models).id, 'model-a');
  assert.throws(() => defaultModelSelection([]), UsageError);
});
