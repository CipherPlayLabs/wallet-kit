import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// The shared wallet control's pure parts: the cross-site hint, error wording,
// and the AO adapters' contract with the SDK wallet module.
const bundled = await build({
  stdin: {
    contents: `
      export * from './src/hint.ts';
      export * from './src/errors.ts';
      export { aoSource } from './src/adapters/ao.ts';
      export { standardSource, SOLANA_NETWORK } from './src/adapters/standard.ts';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const kit = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);

const ADDR = 'A'.repeat(43);

test('a hint is shared under the parent domain and nowhere else', () => {
  const domains = ['paralithmarkets.com', 'localhost'];
  assert.equal(kit.hintDomain('game.paralithmarkets.com', domains), 'paralithmarkets.com');
  assert.equal(kit.hintDomain('paralithmarkets.com', domains), 'paralithmarkets.com');
  assert.equal(kit.hintDomain('trade.paralithmarkets.com.', domains), 'paralithmarkets.com');
  assert.equal(kit.hintDomain('rugless.win', domains), null);
  assert.equal(kit.hintDomain('yapdao.com', domains), null);
  assert.equal(kit.hintDomain('evilparalithmarkets.com', domains), null);
});

test('the hint cookie round-trips public data only and refuses junk', () => {
  const cookie = kit.serializeHints({ ao: { id: 'injected', address: ADDR, name: 'Wander' } }, 'paralithmarkets.com', true);
  assert.match(cookie, /Domain=\.paralithmarkets\.com/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  const value = cookie.split(';')[0];
  assert.deepEqual(kit.parseHints(`other=1; ${value}`), { ao: { id: 'injected', address: ADDR, name: 'Wander' } });
  // A forged or garbled cookie yields nothing rather than an injected name.
  const bad = encodeURIComponent(JSON.stringify({ ao: { id: '<img>', address: ADDR }, base: { id: 'io.metamask', address: 'x' } }));
  assert.deepEqual(kit.parseHints(`${kit.HINT_COOKIE}=${bad}`), {});
  assert.deepEqual(kit.parseHints(`${kit.HINT_COOKIE}=%7Bnot json`), {});
  // Clearing expires it.
  assert.match(kit.serializeHints({}, 'paralithmarkets.com', true), /Max-Age=0/);
});

test('a refusal, a lock and a missing wallet read as such', () => {
  assert.equal(kit.classify({ code: 4001, message: 'User rejected the request.' }), 'rejected');
  assert.equal(kit.classify(new Error('User cancelled')), 'rejected');
  assert.equal(kit.classify(new Error('Wallet is locked')), 'locked');
  assert.equal(kit.classify(new Error('No Arweave wallet extension was detected.')), 'missing');
  assert.equal(kit.classify(new Error('boom')), 'error');
  assert.equal(kit.short(ADDR), 'AAAAAA…AAAA');
});

test('the AO adapters drive the SDK module they are handed', async () => {
  const calls = [];
  let connection = null;
  const api = {
    async walletAvailability() {
      return { injected: { available: true, name: 'Wander' }, permaweb: { available: false, name: 'PermawebOS' },
        local: { available: false, address: null } };
    },
    async connectWallet(provider) {
      calls.push(['connect', provider]);
      connection = { address: ADDR, provider, providerName: provider, created: provider === 'local' };
      return connection;
    },
    async restoreWallet() { return connection; },
    async disconnectWallet() { calls.push(['disconnect']); connection = null; },
    followWallet(cb) { cb(connection); return () => undefined; },
    async downloadLocalWallet() { calls.push(['backup']); return ADDR; },
  };
  const adapters = await kit.aoSource(api).adapters();
  assert.deepEqual(adapters.map((a) => a.id), ['injected', 'local']);
  const [wander, local] = adapters;
  assert.equal(wander.portable, true);
  assert.equal(local.portable, false, 'a browser key lives in one origin and is never hinted');

  // Silent never connects: it only reports the provider already restored.
  assert.deepEqual(await wander.connect(true), []);
  assert.deepEqual(calls, []);

  assert.deepEqual(await local.connect(false), [ADDR]);
  assert.deepEqual(await wander.connect(true), [], 'another provider in the group is not this one');
  assert.deepEqual(await local.connect(true), [ADDR]);

  // A new browser key asks for its backup once.
  const after = local.afterConnect();
  assert.equal(after.action.label, 'Download backup');
  assert.equal(local.afterConnect(), null);
  await after.action.run();
  assert.deepEqual(local.actions(ADDR).map((a) => a.label), ['Download backup']);

  let seen;
  local.watch((accounts) => { seen = accounts; });
  assert.deepEqual(seen, [ADDR]);
  await local.disconnect();
  assert.deepEqual(calls.at(-1), ['disconnect']);
});

test('a chain with no wallet installed offers the one to get', () => {
  const registry = () => ({ get: () => [], on: () => () => undefined });
  const [only] = kit.standardSource(registry, kit.SOLANA_NETWORK).adapters();
  assert.equal(only.installed, false);
  assert.equal(only.name, 'Phantom');
  assert.match(only.installUrl, /^https:\/\/phantom\.com/);
});
