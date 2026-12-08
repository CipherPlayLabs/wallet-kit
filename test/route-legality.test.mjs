// Every route comes from the root's registry (`bridgeinfo.ledgers[to].accepts`)
// and nowhere else: peer moves only between lanes that trust each other, a hop
// through the root where the registry says both ends accept it, and a hop the
// registry does not accept is NEVER offered — nothing leaves L3, whatever a
// caller asks for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptsOf, needOf, nextGasStep, planMove, readPublished, routeMove } from '../src/gas/client/lanes.mjs';

const L1 = '1'.repeat(43), L2 = '2'.repeat(43), L3 = '3'.repeat(43), R = 'r'.repeat(43);
const LANES = [L1, L2, L3];
const P = 1_000_000n;

test('a pair the registry does not connect is never offered, from any direction', () => {
  const accepts = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
  for (const to of [L1, L2]) {
    assert.equal(routeMove({ from: L3, to, quantity: P, accepts, lanes: LANES }), null);
  }
  // Not as a source for a top-up either.
  assert.equal(planMove({ held: { [L3]: 9n * P }, to: L1, need: P, accepts }), null);
  // And a need on L1 gets no offer from an L3-only wallet, however much sits there.
  const need = needOf({ held: { [L1]: 0n, [L2]: 0n, [L3]: 9n * P }, at: L1, amount: P, accepts });
  assert.equal(need.ok, false);
  assert.equal(need.offer, null);
});

test('a root hop is used exactly when the registry accepts it on both ends', () => {
  // L3 takes only the root; the root takes L2: L2 -> L3 goes through the root.
  const accepts = acceptsOf({ ledgers: {
    [L1]: { accepts: [L2], status: 'active' },
    [L2]: { accepts: [L1], status: 'active' },
    [L3]: { accepts: [R], status: 'active' },
    [R]: { accepts: [L1, L2], status: 'active' },
  } });
  assert.deepEqual(routeMove({ from: L2, to: L3, quantity: P, accepts, lanes: [...LANES, R] }),
    [{ from: L2, to: R, quantity: P }, { from: R, to: L3, quantity: P }]);
  // Without the root among the candidates there is no way: the registry alone is not enough.
  assert.equal(routeMove({ from: L2, to: L3, quantity: P, accepts, lanes: LANES }), null);
  // A root the registry marks inactive carries nothing.
  const drained = acceptsOf({ ledgers: {
    [L3]: { accepts: [R], status: 'active' }, [R]: { accepts: [L2], status: 'draining' },
  } });
  assert.equal(routeMove({ from: L2, to: L3, quantity: P, accepts: drained, lanes: [...LANES, R] }), null);
});

test('the planner routes through the root (via), and signs each hop on that ledger\'s own node', () => {
  const N1 = 'https://n1', N2 = 'https://n2', N3 = 'https://n3', NR = 'https://nr';
  const LEDGERS = [{ id: L1, node: N1 }, { id: L2, node: N2 }, { id: L3, node: N3 }];
  const accepts = { [L1]: [], [L2]: [], [L3]: [R], [R]: [L2] };
  const gas = Object.fromEntries([[N1, null], [N2, null], [N3, null], [NR, null]]);
  const s = nextGasStep({
    goal: { ledger: L3, amount: P, deposit: null }, ledgers: LEDGERS, via: [{ id: R, node: NR }],
    held: { [L1]: 0n, [L2]: 5n * P, [L3]: 0n }, accepts, gas, moves: [], flow: {}, now: 1e9,
  });
  assert.deepEqual(s, { kind: 'move', from: L2, to: R, quantity: P, node: N2, via: true });
  // The same with no via candidates: short, not an illegal hop.
  const none = nextGasStep({
    goal: { ledger: L3, amount: P, deposit: null }, ledgers: LEDGERS,
    held: { [L1]: 0n, [L2]: 5n * P, [L3]: 0n }, accepts, gas, moves: [], flow: {}, now: 1e9,
  });
  assert.equal(none.kind, 'short');
});

test('the registry read end to end: published bridgeinfo in, legal hops out, and nothing else', async () => {
  // What `routes(from, to)` does inside `createLanes`: read the root's
  // `bridgeinfo`, take only active ledgers' accepts, route among lanes + root.
  const bridgeinfo = { ledgers: {
    [L1]: { accepts: [L2], status: 'active' },
    [L2]: { accepts: [L1], status: 'active' },
    [L3]: { accepts: [L1], status: 'active' },
  } };
  const fetchStub = async (url) => (String(url).includes('bridgeinfo')
    ? new Response(JSON.stringify({ 'ao-result': 'body', body: JSON.stringify(bridgeinfo) }))
    : new Response('', { status: 404 }));
  const accepts = acceptsOf(await readPublished('https://nr', R, 'bridgeinfo', { fetch: fetchStub }));
  const routes = (from, to) => routeMove({ from, to, quantity: 1n, accepts, lanes: [...LANES, R] });
  assert.deepEqual(routes(L1, L3).map(({ from, to }) => ({ from, to })), [{ from: L1, to: L3 }]);
  assert.deepEqual(routes(L2, L3).map(({ from, to }) => ({ from, to })), [{ from: L2, to: L1 }, { from: L1, to: L3 }]);
  assert.equal(routes(L3, L1), null); // never offered, not even asked politely
  assert.equal(routes(L3, L2), null);
});
