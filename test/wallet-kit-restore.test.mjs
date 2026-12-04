import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// What the wallet button shows while a reload restores the wallet: the
// remembered address (never Connect) until the wallet answers; Reconnect once it
// has said no or timed out; Connect at once when nothing was remembered.
//
// The controller runs under a small hook runner (no DOM here); the button is
// drawn by React's server renderer from the kit that runner produced.

const root = fileURLToPath(new URL('../', import.meta.url));
const stub = (filter, contents) => ({
  name: `stub-${filter}`,
  setup(b) {
    b.onResolve({ filter }, (args) => (/[\\/]src[\\/]/.test(args.importer) ? { path: args.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => (args.path.match(filter) ? { contents, loader: 'js' } : undefined));
  },
});
const ANALYTICS = 'export const identify = () => {}; export const resetIdentity = () => {}; export const track = () => {};';
const HOOKS = `
  const R = () => globalThis.__hooks;
  export const useState = (v) => R().state(v);
  export const useRef = (v) => R().ref(v);
  export const useMemo = (f, d) => R().memo(f, d);
  export const useCallback = (f, d) => R().memo(() => f, d);
  export const useEffect = (f, d) => R().effect(f, d);`;
const load = async (contents, plugins) => {
  const out = await build({
    stdin: { contents, resolveDir: root, loader: 'tsx' }, bundle: true, platform: 'node', format: 'esm', write: false,
    jsx: 'automatic', logLevel: 'silent', plugins: [stub(/^@paralith\/analytics$/, ANALYTICS), ...plugins],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString('base64')}`);
};
const ctl = await load(`
  export { useWalletKit, RESTORE_MS } from './src/controller.ts';
  export { aoSource } from './src/adapters/ao.ts';
  export { AO_WALLET_LOGO } from './src/logos.ts';`, [stub(/^react$/, HOOKS)]);
const ui = await load(`
  export { renderToStaticMarkup } from 'react-dom/server.browser';
  export { WalletButton, WalletKit } from './src/ui.tsx';
  export { createElement } from 'react';`, [stub(/^react-dom$/, 'export const createPortal = () => null;')]);

/** Runs one hook the way React would: state, refs, memos, and effects after each render. */
function mount(hook) {
  const slots = [];
  let i = 0;
  let queued = false;
  let alive = true;
  let value;
  const effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  const schedule = () => {
    if (queued || !alive) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (alive) render(); });
  };
  const runner = {
    state(init) {
      const k = i++;
      if (!(k in slots)) {
        const s = { v: typeof init === 'function' ? init() : init };
        s.set = (u) => { const n = typeof u === 'function' ? u(s.v) : u; if (!Object.is(n, s.v)) { s.v = n; schedule(); } };
        slots[k] = s;
      }
      return [slots[k].v, slots[k].set];
    },
    ref(v) { const k = i++; if (!(k in slots)) slots[k] = { current: v }; return slots[k]; },
    memo(f, d) { const k = i++; if (slots[k] && same(slots[k].d, d)) return slots[k].v; slots[k] = { v: f(), d }; return slots[k].v; },
    effect(f, d) {
      const k = i++;
      if (slots[k] && same(slots[k].d, d)) return;
      const e = { f, d, cleanup: slots[k]?.cleanup };
      slots[k] = e;
      effects.push(e);
    },
  };
  function render() {
    globalThis.__hooks = runner;
    i = 0;
    effects.length = 0;
    value = hook();
    for (const e of effects.splice(0)) { e.cleanup?.(); const c = e.f(); e.cleanup = typeof c === 'function' ? c : undefined; }
  }
  render();
  return { get kit() { return value; }, unmount() { alive = false; for (const s of slots) s?.cleanup?.(); } };
}

const ADDR = 'Wa11et' + 'x'.repeat(33) + 'R3st';
const SHORT = 'Wa11et…R3st';
const KEY = 'test:wallet-kit';
const REMEMBERED = {
  sessions: [{ chain: 'ao', id: 'injected', name: 'Wander', icon: ctl.AO_WALLET_LOGO.injected }],
  active: { ao: { id: 'injected', address: ADDR } },
};
/** What a page saved before wallets were remembered with their name and mark. */
const BARE = { sessions: [{ chain: 'ao', id: 'injected' }], active: REMEMBERED.active };
/** The trigger's contents: what the person sees, without its state attributes. */
const face = (html) => html.match(/<button[^>]*>(.*?)<\/button>/s)?.[1];

/** An SDK wallet module whose extension answers when the test says so. Counts every wallet call. */
function fakeWallet({ installed = true } = {}) {
  const calls = { restore: 0, follow: 0 };
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  let arrive = () => undefined;
  const api = {
    async walletAvailability() {
      return { injected: { available: installed, name: 'Wander' }, permaweb: { available: false, name: '' },
        local: { available: false, address: null } };
    },
    restoreWallet() { calls.restore += 1; return answered; },
    async connectWallet() { throw new Error('a reload never prompts'); },
    async disconnectWallet() {},
    followWallet() { calls.follow += 1; return () => undefined; },
    onWalletArrival(cb) { arrive = cb; return () => { arrive = () => undefined; }; },
  };
  return {
    api, calls,
    /** The extension answers the silent restore: an address, or null (locked / never granted). */
    answer: (address) => answer(address ? { address, provider: 'injected', providerName: 'Wander' } : null),
    arrive: () => { installed = true; arrive(); },
  };
}

function setup(saved, wallet, { inline = false } = {}) {
  const store = new Map(saved ? [[KEY, JSON.stringify(saved)]] : []);
  globalThis.window = globalThis;
  globalThis.document = { body: null, cookie: '' };
  globalThis.location = { hostname: 'site.invalid' };
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k),
  };
  const config = {
    app: { name: 'Test' }, chains: [{ id: 'ao', name: 'AO' }], sources: [ctl.aoSource(wallet.api, { local: false })],
    storageKey: KEY,
  };
  // `inline`: the site builds its arrays in render, as the README's quick start does.
  return mount(() => ctl.useWalletKit(inline ? { ...config, chains: [{ id: 'ao', name: 'AO' }], hintDomains: [] } : config));
}

const draw = (kit) => ui.renderToStaticMarkup(ui.createElement(ui.WalletKit, { kit }, ui.createElement(ui.WalletButton, {})));
const settle = async () => { for (let n = 0; n < 10; n += 1) await new Promise((r) => setImmediate(r)); };

test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
test.afterEach(() => mock.timers.reset());

test('remembered, and the wallet comes back: the address is shown from the first paint, never Connect', async () => {
  const wallet = fakeWallet();
  const page = setup(REMEMBERED, wallet);
  const first = draw(page.kit);
  assert.equal(page.kit.restoring, true);
  assert.match(first, new RegExp(SHORT));
  assert.doesNotMatch(first, /Connect/);
  assert.match(first, /data-restoring/);

  await settle();
  const waiting = draw(page.kit);
  assert.match(waiting, new RegExp(SHORT), 'discovery done, wallet not answered yet: still the address');
  assert.doesNotMatch(waiting, /Connect/);

  wallet.answer(ADDR);
  await settle();
  assert.equal(page.kit.restoring, false);
  assert.equal(page.kit.account('ao')?.address, ADDR);
  const after = draw(page.kit);
  assert.match(after, new RegExp(SHORT));
  assert.doesNotMatch(after, /data-restoring|Connect/);
  assert.ok(first.includes(ctl.AO_WALLET_LOGO.injected), 'the wallet mark is there from the first paint');
  assert.equal(face(first), face(after), 'nothing in the button changes when the wallet answers');

  // One silent restore on load, one watch, and nothing while idle.
  assert.deepEqual(wallet.calls, { restore: 1, follow: 1 });
  mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(wallet.calls, { restore: 1, follow: 1 });
  page.unmount();
});

test('remembered, and the wallet says no: Reconnect as soon as it answers', async () => {
  const wallet = fakeWallet();
  const page = setup(REMEMBERED, wallet);
  await settle();
  assert.match(draw(page.kit), new RegExp(SHORT));
  wallet.answer(null);
  await settle();
  assert.equal(page.kit.restoring, false);
  assert.equal(page.kit.pending('ao'), null);
  const html = draw(page.kit);
  assert.doesNotMatch(html, /data-restoring/);
  assert.match(html, /Reconnect/);
  assert.equal(wallet.calls.restore, 1);
  page.unmount();
});

test('remembered, and the wallet never answers: the address holds until the timeout, then Reconnect', async () => {
  const wallet = fakeWallet();
  const page = setup(REMEMBERED, wallet);
  await settle();
  mock.timers.tick(ctl.RESTORE_MS - 1);
  await settle();
  assert.match(draw(page.kit), new RegExp(SHORT));
  mock.timers.tick(1);
  await settle();
  assert.equal(page.kit.restoring, false);
  const html = draw(page.kit);
  assert.doesNotMatch(html, new RegExp(`${SHORT}|data-restoring`));
  assert.match(html, /Reconnect/, 'a remembered wallet that is here but silent reads as locked');
  page.unmount();
});

test('remembered, and the extension loads late: the address holds until it arrives and answers', async () => {
  const wallet = fakeWallet({ installed: false });
  const page = setup(REMEMBERED, wallet);
  await settle();
  assert.equal(wallet.calls.restore, 0, 'nothing to ask yet');
  assert.match(draw(page.kit), new RegExp(SHORT));
  wallet.arrive();
  await settle();
  wallet.answer(ADDR);
  await settle();
  assert.equal(page.kit.account('ao')?.address, ADDR);
  assert.equal(page.kit.restoring, false);
  assert.deepEqual(wallet.calls, { restore: 1, follow: 1 });
  page.unmount();
});

test('remembered before marks were kept: drawn from discovery, and kept for the next reload', async () => {
  const wallet = fakeWallet();
  const page = setup(BARE, wallet);
  await settle();
  assert.ok(draw(page.kit).includes(ctl.AO_WALLET_LOGO.injected));
  wallet.answer(ADDR);
  await settle();
  const saved = JSON.parse(globalThis.localStorage.getItem(KEY));
  assert.deepEqual(saved.sessions, REMEMBERED.sessions);
  page.unmount();
});

test('nothing remembered: Connect from the first paint', async () => {
  const wallet = fakeWallet();
  const page = setup(null, wallet);
  assert.equal(page.kit.restoring, false);
  const html = draw(page.kit);
  assert.match(html, /Connect/);
  assert.doesNotMatch(html, /data-restoring|disabled/);
  page.unmount();
});

test('chains and hint domains written inline every render: the restore still times out', async () => {
  const wallet = fakeWallet();
  const page = setup(REMEMBERED, wallet, { inline: true });
  await settle();
  mock.timers.tick(ctl.RESTORE_MS);
  await settle();
  assert.equal(page.kit.restoring, false, 'a new array each render must not restart the restore timer');
  assert.equal(wallet.calls.restore, 1, 'and the wallet is asked once, not once per render');
  page.unmount();
});
