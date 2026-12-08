// The next fresh deploy replaces the PUSD root and every lane id. The kit
// survives it by CONFIG CHANGE ALONE, so no process id and no node host may
// live in the source: every id comes from the site's config (`gas.nodes`,
// `lanes.ledgers`, `root`) or from registry reads (the root's published
// `bridgeinfo`). This sweep fails the build the moment one sneaks back in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT_DIR = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** Process ids of the CURRENT deployment: they die at the next fresh deploy, so they may appear nowhere, the demo included. */
const KNOWN_IDS = [
  'UF5rrQhCR-xRAsHDlCqYzCFAW5t9G0JIUkNNsR0ngVU', // L1 (PUSD on the Paralith node)
  'vQyd-HyY0pIEGwunnebgRA0lDWeZYtHaMDdKeV5VNro', // L2 (RNG node)
  'VBK2xRZgmG3UXWimvljkjL6OJJ3iCr7dBRzTLC6vyuU', // L3 (public node)
  'ADMVpQCVrPTdN7oc0WsO31ZwRmBZlRqNp7GClkIvmZY', // the PUSD root
];
/** Node hosts outlive a redeploy, but they are still a SITE's config: the library itself may name none of them. */
const KNOWN_HOSTS = ['hyperbeam.paralithmarkets.com', 'rng-hb.tylerw.ai', 'public-hb.tylerw.ai'];

/** A quoted 43-character base64url id (an AO process id) with at least one alphanumeric in it. */
const QUOTED_ID = /['"`](?=[A-Za-z0-9_-]*[A-Za-z0-9])[A-Za-z0-9_-]{43}['"`]/;

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(path));
    else if (/\.(ts|tsx|mjs|mts|js|jsx|css|html)$/.test(entry.name)) out.push(path);
  }
  return out;
}

test('no known deployment id appears in src/ or the demo, and no known host in src/', async () => {
  const src = await walk(join(ROOT_DIR, 'src'));
  const files = [...src, ...await walk(join(ROOT_DIR, 'examples'))];
  assert.ok(files.length > 20, `swept only ${files.length} files — wrong directory?`);
  const hits = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const literal of KNOWN_IDS) if (text.includes(literal)) hits.push(`${file}: ${literal}`);
  }
  for (const file of src) {
    const text = await readFile(file, 'utf8');
    for (const literal of KNOWN_HOSTS) if (text.includes(literal)) hits.push(`${file}: ${literal}`);
  }
  assert.deepEqual(hits, []);
});

test('no process id literal of any kind appears in src/', async () => {
  const hits = [];
  for (const file of await walk(join(ROOT_DIR, 'src'))) {
    const text = await readFile(file, 'utf8');
    const m = QUOTED_ID.exec(text);
    if (m) hits.push(`${file}: ${m[0]}`);
  }
  assert.deepEqual(hits, []);
});
