import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// The menu's extension point: what registers is what the button draws, in a
// stable order, and leaving removes it.
const out = await build({
  stdin: { contents: `export { createExtensionRegistry } from './src/extensions.tsx';`, resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic',
});
const { createExtensionRegistry } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString('base64')}`);

const ids = (r) => r.snapshot().items.map((i) => i.id);

test('items sort by order, then id; gas at 100 leads the default 500', () => {
  const r = createExtensionRegistry();
  r.set('tour', { items: [{ id: 'tour', label: 'Show me around' }] });
  r.set('rewards', { items: [{ id: 'rewards', label: 'Rewards', order: 200 }, { id: 'board', label: 'Leaderboard', order: 210 }] });
  r.set('gas', { items: [{ id: 'gas', label: 'Gas', order: 100 }] });
  r.set('install', { items: [{ id: 'install', label: 'Install game' }] });
  assert.deepEqual(ids(r), ['gas', 'rewards', 'board', 'install', 'tour']);
});

test('registering again replaces; removing takes the rows and the line under the button', () => {
  const r = createExtensionRegistry();
  r.set('gas', { items: [{ id: 'gas', label: 'Gas', detail: '…' }] });
  r.set('gas', { items: [{ id: 'gas', label: 'Gas', detail: '40,000 actions' }], under: 'low' });
  assert.equal(r.snapshot().items.length, 1);
  assert.equal(r.snapshot().items[0].detail, '40,000 actions');
  assert.deepEqual(r.snapshot().under, ['low']);
  r.remove('gas');
  assert.deepEqual(r.snapshot(), { items: [], under: [] });
});

test('the snapshot is stable until something changes, and subscribers hear each change', () => {
  const r = createExtensionRegistry();
  const first = r.snapshot();
  assert.equal(r.snapshot(), first);
  let heard = 0;
  const off = r.subscribe(() => { heard += 1; });
  r.set('x', { items: [{ id: 'x', label: 'X' }] });
  r.remove('x');
  r.remove('x');
  off();
  r.set('y', { items: [{ id: 'y', label: 'Y' }] });
  assert.equal(heard, 2);
});
