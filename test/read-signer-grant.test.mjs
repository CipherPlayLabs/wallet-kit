import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadSigner, matchesFreeRead, readNeedsSignature } from '../src/gas/client/read-signer.mjs';

const NODE = 'https://node.test';
const ACCOUNT = 'U'.repeat(43);
const PID = 'P'.repeat(43);
const LISTED = [{ process: PID, path: '/{process}~process@1.0/now/pairbook' }];

// A node that answers `prices` and a key's `account`, with the grants the test sets.
function fakeNode({ read = 1 } = {}) {
  const state = { grant: null, reads: 0 };
  const json = (v) => new Response(JSON.stringify(v), { status: 200 });
  const fetch = async (url) => {
    state.reads += 1;
    if (url.endsWith('/~gas-ledger@1.0/prices')) {
      return json({ prices: { classes: { read, 'read-signed': 1 }, 'free-reads': LISTED }, desk: 'D'.repeat(43) });
    }
    if (url.includes('/~gas-ledger@1.0/account')) {
      return json({ 'grants-received': state.grant ? [{ granter: ACCOUNT, ...state.grant }] : [] });
    }
    return new Response('', { status: 404 });
  };
  return { state, fetch };
}
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m }; };

test('the matcher and the rule: listed or a free read price signs nothing', () => {
  assert.equal(matchesFreeRead(LISTED, `/${PID}~process@1.0/now/pairbook?v=3`), true);
  assert.equal(matchesFreeRead(LISTED, `/${PID}~process@1.0/now/pairbook`, 'POST'), false);
  assert.equal(readNeedsSignature({ classes: { read: 0 } }, '/x/now/player-a'), false);
  assert.equal(readNeedsSignature({ classes: { read: 1 }, 'free-reads': LISTED }, `/${PID}~process@1.0/now/pairbook`), false);
  assert.equal(readNeedsSignature({ classes: { read: 1 }, 'free-reads': LISTED }, `/${PID}~process@1.0/now/player-a`), true);
});

test('while reads cost 0 unsigned, nothing is signed and no grant is asked for', async () => {
  const node = fakeNode({ read: 0 });
  let sends = 0;
  const signer = createReadSigner({ node: NODE, account: ACCOUNT, send: async () => { sends += 1; }, storage: memory(), fetch: node.fetch });
  assert.equal(await signer.headersFor(`${NODE}/${PID}~process@1.0/now/player-a`), null);
  assert.equal(sends, 0);
});

test('an own-data read is signed by the session key after ONE grant; listed and foreign reads are not', async () => {
  const node = fakeNode();
  const sent = [];
  const send = async (m) => { sent.push(m); node.state.grant = { limit: Number(m.tags.find((t) => t.name === 'Limit').value), spent: 0, expires: 0 }; };
  const storage = memory();
  const signer = createReadSigner({ node: NODE, account: ACCOUNT, send, storage, fetch: node.fetch, grantWaitMs: 5000 });
  assert.equal(await signer.headersFor(`${NODE}/${PID}~process@1.0/now/pairbook`), null, 'listed');
  assert.equal(await signer.headersFor(`https://other.node/${PID}~process@1.0/now/player-a`), null, 'another node');
  const h = await signer.headersFor(`${NODE}/${PID}~process@1.0/now/player-a`);
  assert.ok(h.signature && h['signature-input'] && h['x-read'] === `/${PID}~process@1.0/now/player-a`);
  assert.match(h['signature-input'], /alg="rsa-pss-sha512"/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tags.find((t) => t.name === 'Action').value, 'Gas.Grant');
  assert.equal(sent[0].tags.find((t) => t.name === 'Grantee').value, signer.address());
  await signer.headersFor(`${NODE}/${PID}~process@1.0/now/balances-3`);
  assert.equal(sent.length, 1, 'one grant covers many reads');
  // The key survives a reload: same key, same grant, no popup.
  const again = createReadSigner({ node: NODE, account: ACCOUNT, send, storage, fetch: node.fetch });
  await again.headersFor(`${NODE}/${PID}~process@1.0/now/player-a`);
  assert.equal(again.address(), signer.address());
  assert.equal(sent.length, 1);
});

test('a grant running low is raised once, past what was spent', async () => {
  const node = fakeNode();
  const sent = [];
  const send = async (m) => { sent.push(m); node.state.grant = { limit: Number(m.tags.find((t) => t.name === 'Limit').value), spent: node.state.grant?.spent ?? 0, expires: 0 }; };
  let t = 1_000_000;
  const signer = createReadSigner({ node: NODE, account: ACCOUNT, send, storage: memory(), fetch: node.fetch, now: () => t, grantWaitMs: 5000 });
  await signer.headersFor(`${NODE}/${PID}~process@1.0/now/player-a`);
  node.state.grant.spent = 1900;
  t += 31_000;
  await Promise.all([1, 2, 3].map(() => signer.headersFor(`${NODE}/${PID}~process@1.0/now/player-a`)));
  assert.equal(sent.length, 2, 'one more popup, however many reads are waiting');
  assert.equal(sent[1].tags.find((t) => t.name === 'Limit').value, String(1900 + 2000));
});

test('a declined grant is not asked for again at once, and one on its way is never sent twice', async () => {
  const node = fakeNode();
  let sends = 0;
  const send = async () => { sends += 1; throw new Error('User rejected'); };
  let t = 5_000_000;
  const signer = createReadSigner({ node: NODE, account: ACCOUNT, send, storage: memory(), fetch: node.fetch, now: () => t });
  const url = `${NODE}/${PID}~process@1.0/now/player-a`;
  await assert.rejects(signer.headersFor(url));
  await assert.rejects(signer.headersFor(url));
  t += 60_000;
  await assert.rejects(signer.headersFor(url));
  assert.equal(sends, 1, 'one popup');
  t += 10 * 60 * 1000;
  await assert.rejects(signer.headersFor(url));
  assert.equal(sends, 2, 'asked again after the pause');
});

test('revoke after a reload withdraws the stored key\x27s grant', async () => {
  const node = fakeNode();
  const sent = [];
  const send = async (m) => { sent.push(m); if (m.tags.some((t) => t.value === 'Gas.Grant')) node.state.grant = { limit: 2000, spent: 0, expires: 0 }; };
  const storage = memory();
  const first = createReadSigner({ node: NODE, account: ACCOUNT, send, storage, fetch: node.fetch, grantWaitMs: 5000 });
  await first.headersFor(`${NODE}/${PID}~process@1.0/now/player-a`);
  const address = first.address();
  const reloaded = createReadSigner({ node: NODE, account: ACCOUNT, send, storage, fetch: node.fetch });
  await reloaded.revoke();
  const revoke = sent.find((m) => m.tags.some((t) => t.value === 'Gas.Revoke'));
  assert.ok(revoke, 'a Gas.Revoke was sent');
  assert.equal(revoke.tags.find((t) => t.name === 'Grantee').value, address);
  assert.equal(storage.getItem(`paralith-read-key:${NODE}:${ACCOUNT}`), null);
});
