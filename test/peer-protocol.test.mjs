// The two lane peer protocols, side by side.
//
//   answers    the root settles each move (`ledgermoves` receipts) and the
//              destination acknowledges a credit window (`laneinfo.moveCredit`).
//   high-water trusted peers credit immediately; there are no answers and no
//              window. The destination publishes `laneinfo.applied[<source>]`,
//              its highest applied move id, and the source re-sends anything
//              above it until it is passed.
//
// The kit tells them apart per DESTINATION by what it publishes, so one
// federation can run either, or both mid-migration. Under high-water the
// mark is the only receipt: a re-sent credit changes nothing the kit sees,
// and a move stays 'credit' — never assumed done — until the mark covers it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adoptMoves, appliedMark, markApplied, markDone, movesOf, nextGasStep,
} from '../src/gas/client/lanes.mjs';

const L1 = '1'.repeat(43), L2 = '2'.repeat(43), L3 = '3'.repeat(43);
const ME = 'M'.repeat(43), YOU = 'Y'.repeat(43);
const ACCEPTS = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const P = 1_000_000n;
const row = (id, extra = {}) => ({ id, account: ME, destination: L3, quantity: '5000000', at: 1000 + Number(id), ...extra });

test('high-water: a move is done exactly when the destination\'s applied mark covers its id', () => {
  const info = { [L3]: { applied: { [L1]: 8 } } };
  const moves = movesOf({ address: ME, moves: { [L1]: [row('7'), row('8'), row('9')] }, info });
  assert.deepEqual(Object.fromEntries(moves.map((m) => [m.id, m.stage])), { 7: 'done', 8: 'done', 9: 'credit' });
});

test('high-water: no answers — a row needs no status, and a source the mark has never seen counts from nothing', () => {
  const info = { [L3]: { applied: { [L2]: 3 } } };
  assert.equal(appliedMark(info, L3, L2), 3);
  assert.equal(appliedMark(info, L3, L1), -1); // publishes applied, nothing from L1 yet
  assert.equal(appliedMark(info, L2, L1), null); // L2 does not publish applied: answers protocol
  // L1 -> L3 with nothing applied from L1: on its way, not done, however the row is worded.
  const moves = movesOf({ address: ME, moves: { [L1]: [row('1', { status: 'accepted' })] }, info });
  assert.deepEqual(moves.map((m) => m.stage), ['credit']);
});

test('high-water: a re-sent credit is idempotent — the mark only grows, and done stays done', () => {
  const rows = { [L1]: [row('8')] };
  const before = movesOf({ address: ME, moves: rows, info: { [L3]: { applied: { [L1]: 7 } } } });
  assert.equal(before[0].stage, 'credit');
  // The source re-sends move 8; the destination applies it once, the mark passes it, and every later
  // re-send (and every later read) answers the same: done. Nothing counts twice.
  const after = movesOf({ address: ME, moves: rows, info: { [L3]: { applied: { [L1]: 8 } } } });
  assert.equal(after[0].stage, 'done');
  assert.equal(movesOf({ address: ME, moves: rows, info: { [L3]: { applied: { [L1]: 8 } } } })[0].stage, 'done');
});

test('mixed federation: an answers destination and a high-water destination read side by side', () => {
  const info = {
    [L3]: { applied: { [L1]: 10 } }, // migrated
    [L1]: { moveCredit: { floor: 41, above: [] } }, // still answering through the root
  };
  const moves = movesOf({
    address: ME,
    moves: { [L1]: [row('10')], [L2]: [row('5', { destination: L1, status: 'accepted' })] },
    root: [{ key: `${L2}|5`, status: 'accepted', creditId: '41' }],
    info,
  });
  const by = Object.fromEntries(moves.map((m) => [`${m.from}|${m.id}`, m.stage]));
  assert.deepEqual(by, { [`${L1}|10`]: 'done', [`${L2}|5`]: 'done' });
});

test('forced modes: highwater never trusts an answer; answers never reads a mark', () => {
  const rows = { [L1]: [row('8', { status: 'accepted' })] };
  // Forced high-water with the destination's mark unreadable: still on its way. The old protocol
  // would have called this done (accepted, no receipt kept) — that assumption is exactly what v2 removes.
  assert.equal(movesOf({ address: ME, moves: rows, info: {}, peer: 'highwater' })[0].stage, 'credit');
  // Forced answers ignores a published mark and keeps the receipt reading.
  const v1 = movesOf({ address: ME, moves: rows, info: { [L3]: { applied: { [L1]: 8 } } }, peer: 'answers' });
  assert.equal(v1[0].stage, 'done'); // accepted with no receipt in the window: settled long ago
  // A rejection is a rejection under any reading.
  assert.equal(movesOf({ address: ME, moves: { [L1]: [row('9', { status: 'rejected' })] }, info: { [L3]: { applied: { [L1]: 9 } } } })[0].stage, 'rejected');
});

test('markApplied: the mark is the receipt — a sent move the source trimmed still completes', () => {
  const flow = { sent: [{ from: L1, to: L3, quantity: String(P), id: '12', at: 1000 }] };
  // The source's lanemoves window no longer shows move 12, but the destination's mark passed it.
  const done = markApplied(flow, { [L3]: { applied: { [L1]: 12 } } });
  assert.equal(done.sent[0].done, true);
  // Below the mark: untouched (same object back, no churn).
  assert.equal(markApplied(flow, { [L3]: { applied: { [L1]: 11 } } }), flow);
  assert.equal(markApplied(flow, {}), flow);
  assert.equal(markApplied(flow, { [L3]: { applied: { [L1]: 12 } } }, 'answers'), flow);
  // One sent without an id yet (reply timed out) is never marked by the mark alone.
  const noId = { sent: [{ from: L1, to: L3, quantity: String(P), at: 1000, slot: 4 }] };
  assert.equal(markApplied(noId, { [L3]: { applied: { [L1]: 99 } } }), noId);
});

// The planner on the new path: same safe-retry rules, stages now fed by the mark.
const N1 = 'https://n1', N2 = 'https://n2', N3 = 'https://n3';
const LEDGERS = [{ id: L1, node: N1 }, { id: L2, node: N2 }, { id: L3, node: N3 }];
const DESK = (n) => n.slice(-1).repeat(43);
const prices = (token, node) => ({
  classes: { write: 50 }, 'min-share': 50000, 'pay-order': [token], desk: DESK(node),
  tokens: { [token]: { decimals: 6, rate: [1, 1], symbol: 'PUSD' } },
  free: [{ action: 'Transfer', process: token, recipient: DESK(node) }],
});
const gasOf = (welcome = {}) => Object.fromEntries(LEDGERS.map((l) => [l.node, {
  prices: prices(l.id, l.node),
  account: { mode: 'enforce', balances: {}, welcome: { granted: 100, left: welcome[l.node] ?? 0 }, 'grants-received': [] },
}]));
const held = (h) => ({ [L1]: 0n, [L2]: 0n, [L3]: 0n, ...h });
const GOAL = { ledger: L3, amount: P, deposit: { node: N3 } };
const step = (over) => nextGasStep({ goal: GOAL, ledgers: LEDGERS, accepts: ACCEPTS, moves: [], flow: {}, now: 1e9, ...over });

test('new path, timed-out reply: the move keeps its slot, adopts the published row, and the mark finishes it', () => {
  const sent = [{ from: L1, to: L3, quantity: String(P), at: 1e9 - 10 * 60_000, slot: 42 }];
  // Unpublished and unconfirmed: waited on forever, never re-signed (0.4.2's rule, unchanged).
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ [N1]: 100 }), flow: { sent } }),
    { kind: 'wait', stage: 'root', move: sent[0] });
  // The ledger then publishes it (high-water staging): adopted by source, destination, quantity, recency.
  const info = { [L3]: { applied: { [L1]: 30 } } };
  const published = movesOf({ address: ME, moves: { [L1]: [{ ...row('31'), quantity: String(P), at: 1e9 - 9 * 60_000 }] }, info });
  const adopted = adoptMoves({ sent }, published);
  assert.equal(adopted.sent[0].id, '31');
  // Still under the mark: the planner waits on the adopted move, no duplicate signature.
  const waiting = step({ held: held({ [L1]: 5n * P }), gas: gasOf({ [N1]: 100 }), flow: adopted, moves: published });
  assert.equal(waiting.kind, 'wait');
  assert.equal(waiting.move.id, '31');
  // Mark passes 31: done — the deposit is next, and the move is never offered again.
  const after = movesOf({ address: ME, moves: { [L1]: [{ ...row('31'), quantity: String(P), at: 1e9 - 9 * 60_000 }] }, info: { [L3]: { applied: { [L1]: 31 } } } });
  const finished = markDone(markApplied(adopted, { [L3]: { applied: { [L1]: 31 } } }), after);
  assert.equal(step({ held: held({ [L3]: P }), gas: gasOf(), flow: finished, moves: after }).kind, 'deposit');
});

test('new path, a route: hop 2 still waits for hop 1\'s mark, whatever else lands on the destination', () => {
  const ROUTE = [{ from: L2, to: L1, quantity: String(3n * P) }, { from: L1, to: L3, quantity: String(3n * P) }];
  const goal = { ledger: L3, amount: 3n * P, deposit: null, move: { from: L2 } };
  const sent = [{ from: L2, to: L1, quantity: String(3n * P), id: '4', at: 1e9 }];
  const infoAt = (mark) => ({ [L1]: { applied: { [L2]: mark } }, [L3]: { applied: {} } });
  const pub = (mark) => movesOf({ address: ME, moves: { [L2]: [{ ...row('4', { destination: L1, quantity: String(3n * P) }), at: 1e9 }] }, info: infoAt(mark) });
  // Hop 1 below L1's mark: wait (a payout landing on L3 meanwhile changes nothing).
  const s = nextGasStep({ goal, ledgers: LEDGERS, accepts: ACCEPTS, gas: gasOf({ [N1]: 100, [N2]: 100 }),
    held: held({ [L3]: 9n * P }), moves: pub(3), flow: { route: ROUTE, sent }, now: 1e9 });
  assert.deepEqual([s.kind, s.stage, s.hop], ['wait', 'credit', 0]);
  // Mark passes hop 1: hop 2 goes out from L1.
  const s2 = nextGasStep({ goal, ledgers: LEDGERS, accepts: ACCEPTS, gas: gasOf({ [N1]: 100, [N2]: 100 }),
    held: held({ [L1]: 3n * P, [L3]: 9n * P }), moves: pub(4), flow: { route: ROUTE, sent }, now: 1e9 });
  assert.deepEqual([s2.kind, s2.from, s2.to], ['move', L1, L3]);
});

test('someone else\'s rows never stage mine, under either protocol', () => {
  const info = { [L3]: { applied: { [L1]: 99 } } };
  const moves = movesOf({ address: ME, moves: { [L1]: [row('1', { account: YOU })] }, info });
  assert.equal(moves.length, 0);
});
