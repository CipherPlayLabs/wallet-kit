// Bringing PUSD to the ledger a node's gas is paid in (src/gas/client/lanes.mjs),
// on the accepts graph live on 2026-12-06: L1 <-> L2, L1 -> L3, nothing out of L3.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptsOf, flowStep, inFlight, ledgerMoveTags, moveIdOf, movesOf, paidIn, planMove, readPublished, routeMove,
} from '../src/gas/client/lanes.mjs';

const L1 = '1'.repeat(43), L2 = '2'.repeat(43), L3 = '3'.repeat(43);
const ME = 'M'.repeat(43), YOU = 'Y'.repeat(43);
const LANES = [L1, L2, L3];
const ACCEPTS = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const P = 1_000_000n;

test('the accepts graph comes from the root, and a ledger that is not active takes nothing', () => {
  assert.deepEqual(acceptsOf({ ledgers: {
    [L1]: { accepts: [L2], status: 'active' }, [L2]: { accepts: [L1], status: 'draining' }, [L3]: { accepts: [L1] },
  } }), { [L1]: [L2], [L2]: [], [L3]: [L1] });
  assert.equal(acceptsOf(null), null);
});

test('routing: direct when the destination accepts the source', () => {
  assert.deepEqual(routeMove({ from: L1, to: L3, quantity: 5n * P, accepts: ACCEPTS, lanes: LANES }),
    [{ from: L1, to: L3, quantity: 5n * P }]);
});

test('routing: through L1 when the destination does not accept the source', () => {
  assert.deepEqual(routeMove({ from: L2, to: L3, quantity: 5n * P, accepts: ACCEPTS, lanes: LANES }),
    [{ from: L2, to: L1, quantity: 5n * P }, { from: L1, to: L3, quantity: 5n * P }]);
  // Nothing leaves L3, and no ledger takes from it on its behalf.
  assert.equal(routeMove({ from: L3, to: L2, quantity: P, accepts: ACCEPTS, lanes: LANES }), null);
});

test('planning: the direct source first, else the largest that can route, else nothing to move', () => {
  // Both hold enough: L1 is one move, L2 is two.
  assert.deepEqual(planMove({ held: { [L1]: 2n * P, [L2]: 50n * P, [L3]: 0n }, to: L3, need: P, accepts: ACCEPTS }),
    { from: L1, hops: [{ from: L1, to: L3, quantity: P }] });
  // Only L2 holds enough: through L1.
  assert.deepEqual(planMove({ held: { [L1]: 0n, [L2]: 50n * P, [L3]: 0n }, to: L3, need: P, accepts: ACCEPTS }),
    { from: L2, hops: [{ from: L2, to: L1, quantity: P }, { from: L1, to: L3, quantity: P }] });
  // Nothing anywhere else, or not enough in any one ledger, or nothing needed.
  assert.equal(planMove({ held: { [L1]: 0n, [L2]: 0n, [L3]: 0n }, to: L3, need: P, accepts: ACCEPTS }), null);
  assert.equal(planMove({ held: { [L1]: P / 2n, [L2]: P / 2n, [L3]: 0n }, to: L3, need: P, accepts: ACCEPTS }), null);
  assert.equal(planMove({ held: { [L1]: 9n * P, [L3]: 0n }, to: L3, need: 0n, accepts: ACCEPTS }), null);
});

const row = (id, status, extra = {}) => ({ id, account: ME, destination: L3, quantity: '5000000', status, at: 1000 + Number(id), ...extra });

test('a move in flight: locked on its source, then accepted but not yet credited, then credited', () => {
  const info = { [L3]: { moveCredit: { floor: 40, above: [42] } } };
  const moves = movesOf({
    address: ME,
    moves: { [L1]: [row('7', 'pending'), row('8', 'accepted'), row('9', 'accepted'), row('10', 'accepted'), row('11', 'rejected'), { ...row('12', 'pending'), account: YOU }] },
    root: [
      { key: `${L1}|8`, status: 'accepted', creditId: '41' },
      { key: `${L1}|9`, status: 'accepted', creditId: '42' },
      { key: `${L1}|10`, status: 'accepted', creditId: '40' },
    ],
    info,
  });
  const stage = Object.fromEntries(moves.map((m) => [m.id, m.stage]));
  assert.deepEqual(stage, { 7: 'root', 8: 'credit', 9: 'done', 10: 'done', 11: 'rejected' });
  assert.deepEqual(inFlight(moves).map((m) => m.id).sort(), ['7', '8']);
  // Someone else's move is not mine.
  assert.ok(!moves.some((m) => m.id === '12'));
});

const flow = (hops, deposit = String(P)) => ({ to: L3, hops, deposit });

test('gas flow: each hop is signed only after the one before it was credited, then the deposit', () => {
  const now = 10_000_000;
  const f = flow([{ from: L2, to: L1, quantity: String(P) }, { from: L1, to: L3, quantity: String(P) }]);
  assert.deepEqual(flowStep(f, { now }), { kind: 'move', hop: 0 });
  // Hop 0 sent; the source has not published it yet.
  f.hops[0] = { ...f.hops[0], id: '5', at: now };
  assert.deepEqual(flowStep(f, { now, held: { [L1]: 0n } }), { kind: 'wait', hop: 0, stage: 'root' });
  const published = (stage) => [{ from: L2, to: L1, quantity: P, id: '5', at: now, stage }];
  assert.deepEqual(flowStep(f, { now, moves: published('root') }), { kind: 'wait', hop: 0, stage: 'root' });
  assert.deepEqual(flowStep(f, { now, moves: published('credit') }), { kind: 'wait', hop: 0, stage: 'credit' });
  assert.deepEqual(flowStep(f, { now, moves: published('done') }), { kind: 'move', hop: 1 });
  f.hops[1] = { ...f.hops[1], id: '9', at: now };
  const both = [...published('done'), { from: L1, to: L3, quantity: P, id: '9', at: now, stage: 'done' }];
  assert.deepEqual(flowStep(f, { now, moves: both }), { kind: 'deposit' });
  // Deposit sent: waiting for the desk to credit it, honestly, until the account shows it.
  f.paid = '50000';
  const account = (deposited) => ({ balances: { [L3]: { deposited, credited: 0 } } });
  assert.deepEqual(flowStep(f, { now, moves: both, account: account(50000), token: L3 }), { kind: 'wait', stage: 'gas' });
  assert.deepEqual(flowStep(f, { now, moves: both, account: account(1050000), token: L3 }), { kind: 'done' });
});

test('gas flow: a hop the root refused fails the flow instead of moving on', () => {
  const f = flow([{ from: L1, to: L3, quantity: String(P), id: '3', at: 0 }]);
  assert.deepEqual(flowStep(f, { moves: [{ from: L1, to: L3, quantity: P, id: '3', at: 0, stage: 'rejected' }] }),
    { kind: 'failed', hop: 0, reason: 'rejected' });
});

test('gas flow: a hop that left every window counts by the destination balance', () => {
  const f = flow([{ from: L1, to: L3, quantity: String(P), id: '3', at: 0 }], null);
  assert.deepEqual(flowStep(f, { now: 1e9, held: { [L3]: 0n } }), { kind: 'wait', hop: 0, stage: 'credit' });
  assert.deepEqual(flowStep(f, { now: 1e9, held: { [L3]: P } }), { kind: 'done' });
});

test('gas flow: with enough on the gas ledger already, it is just the deposit', () => {
  assert.deepEqual(flowStep(flow([])), { kind: 'deposit' });
  assert.equal(paidIn({ balances: { [L3]: { deposited: 7, credited: '3' } } }, L3), 10n);
});

test('a Ledger-Move: its tags, its MoveId, and the ledger refusing it in its own words', () => {
  assert.deepEqual(ledgerMoveTags({ to: L3, quantity: 5n * P }), [
    { name: 'Action', value: 'Ledger-Move' }, { name: 'Destination', value: L3 }, { name: 'Quantity', value: '5000000' },
  ]);
  assert.throws(() => ledgerMoveTags({ to: L3, quantity: 0n }), /Nothing to move/);
  assert.equal(moveIdOf({ Action: 'Ledger-Move-Success', MoveId: '2745' }), '2745');
  assert.equal(moveIdOf({ Data: JSON.stringify({ MoveId: '12' }) }), '12');
  assert.throws(() => moveIdOf({ error: 'Ledger moves are full: 100 are waiting for the root; try again later' }), /moves are full/);
  assert.throws(() => moveIdOf({}), /did not take the move/);
});

test('published reads unwrap the node envelope and read the landing page as absent', async () => {
  const at = (body, status = 200) => async () => new Response(body, { status });
  assert.deepEqual(await readPublished('https://n', L1, 'laneinfo', { fetch: at(JSON.stringify({ 'ao-result': 'body', body: '{"root":"x"}' })) }), { root: 'x' });
  assert.equal(await readPublished('https://n', L1, 'x', { fetch: at('<!DOCTYPE html><html></html>') }), null);
  assert.equal(await readPublished('https://n', L1, 'x', { fetch: at('', 404) }), null);
  await assert.rejects(readPublished('https://n', L1, 'x', { fetch: at('', 502) }), /502/);
});
