// Bringing PUSD to the ledger a node's gas is paid in (src/gas/client/lanes.mjs),
// on the accepts graph live on 2026-12-06: L1 <-> L2, L1 -> L3, nothing out of L3.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STALL_MS, acceptsOf, adoptMoves, fuelAmount, fundNodes, sessionWrites, inFlight, markDone, ledgerMoveTags, moveIdOf, movesOf, nextGasStep, paidIn, planMove, readPublished, routeMove,
} from '../src/gas/client/lanes.mjs';

const L1 = '1'.repeat(43), L2 = '2'.repeat(43), L3 = '3'.repeat(43);
const ME = 'M'.repeat(43), YOU = 'Y'.repeat(43);
const LANES = [L1, L2, L3];
const ACCEPTS = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const P = 1_000_000n;

test('the accepts graph comes from the root, and only a ledger marked active takes anything', () => {
  assert.deepEqual(acceptsOf({ ledgers: {
    [L1]: { accepts: [L2], status: 'active' }, [L2]: { accepts: [L1], status: 'draining' }, [L3]: { accepts: [L1] },
  } }), { [L1]: [L2], [L2]: [], [L3]: [] });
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

test('a credit is done only when the destination shows it; a trimmed move is read from the root', () => {
  const rows = { [L1]: [row('8', 'accepted')] };
  const receipt = { key: `${L1}|8`, account: ME, source: L1, destination: L3, moveId: '8', quantity: '5000000', status: 'accepted', creditId: '41', at: 1000 };
  // The destination's laneinfo could not be read: not done.
  assert.equal(movesOf({ address: ME, moves: rows, root: [receipt], info: {} })[0].stage, 'credit');
  assert.equal(movesOf({ address: ME, moves: rows, root: [receipt], info: { [L3]: null } })[0].stage, 'credit');
  // Gone from the source's window: the root's receipt still says where it stands.
  const fromRoot = movesOf({ address: ME, moves: { [L1]: [] }, root: [receipt], info: { [L3]: { moveCredit: { floor: 50, above: [] } } } });
  assert.deepEqual(fromRoot.map((m) => [m.from, m.to, m.id, m.stage]), [[L1, L3, '8', 'done']]);
  assert.equal(movesOf({ address: YOU, moves: {}, root: [receipt] }).length, 0);
});

// The gas planner (nextGasStep): three nodes, each paid in its own lane, as live.
const N1 = 'https://n1', N2 = 'https://n2', N3 = 'https://n3';
const LEDGERS = [{ id: L1, node: N1 }, { id: L2, node: N2 }, { id: L3, node: N3 }];
const DESK = (n) => n.slice(-1).repeat(43);
const prices = (token, node) => ({
  classes: { write: 50 }, 'min-share': 50000, 'pay-order': [token], desk: DESK(node),
  tokens: { [token]: { decimals: 6, rate: [1, 1], symbol: 'PUSD' } },
  free: [{ action: 'Transfer', process: token, recipient: DESK(node) }],
});
const account = (token, { balance = 0, deposited = 0, welcome = 0 } = {}) => ({
  mode: 'enforce', balances: { [token]: { balance, deposited, credited: 0 } }, welcome: { granted: 100, left: welcome }, 'grants-received': [],
});
/** Gas on every node: `w` the welcome writes left on each, `b` the gas balance on each. */
const gasOf = ({ w = {}, b = {}, d = {} } = {}) => Object.fromEntries(LEDGERS.map((l) => [l.node,
  { prices: prices(l.id, l.node), account: account(l.id, { welcome: w[l.node] ?? 0, balance: b[l.node] ?? 0, deposited: d[l.node] ?? 0 }) }]));
const GOAL = { ledger: L3, amount: P, deposit: { node: N3 } };
const step = (over) => nextGasStep({ goal: GOAL, ledgers: LEDGERS, accepts: ACCEPTS, moves: [], flow: {}, now: 1e9, ...over });
const held = (h) => ({ [L1]: 0n, [L2]: 0n, [L3]: 0n, ...h });

test('planner: no PUSD anywhere is short, and says so', () => {
  assert.deepEqual(step({ held: held({}), gas: gasOf() }), { kind: 'short', reason: 'nothing' });
  assert.deepEqual(step({ held: held({ [L1]: P / 2n }), gas: gasOf() }), { kind: 'short', reason: 'insufficient' });
});

test('planner: enough on the gas ledger is just the free deposit, even with no gas at all', () => {
  assert.deepEqual(step({ held: held({ [L3]: 2n * P }), gas: gasOf() }), { kind: 'deposit', node: N3, ledger: L3, amount: P });
});

test('planner: PUSD on L1 with welcome writes on L1\'s node moves straight to L3', () => {
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }) }),
    { kind: 'move', from: L1, to: L3, quantity: P, node: N1, via: false });
});

test('planner: PUSD only on L2 goes through L1, each hop payable on its own node', () => {
  // L2 -> L1 first (signed on L2's node).
  assert.deepEqual(step({ held: held({ [L2]: 5n * P }), gas: gasOf({ w: { [N1]: 100, [N2]: 100 } }) }),
    { kind: 'move', from: L2, to: L1, quantity: P, node: N2, via: true });
  // Once it is on L1, the second hop goes from L1's node.
  assert.deepEqual(step({ held: held({ [L1]: P, [L2]: 4n * P }), gas: gasOf({ w: { [N1]: 100, [N2]: 100 } }) }),
    { kind: 'move', from: L1, to: L3, quantity: P, node: N1, via: false });
});

test('planner: a source node that cannot pay for the move is fuelled first, from the same ledger', () => {
  const s = step({ held: held({ [L2]: 5n * P }), gas: gasOf() });
  assert.equal(s.kind, 'fuel');
  assert.equal(s.node, N2);
  assert.equal(s.ledger, L2);
  assert.equal(s.amount, 50000n); // the desk's min-share beats 20 writes (1,000 atoms)
  // A source that cannot cover the move AND the fuel is not used.
  assert.deepEqual(step({ held: held({ [L2]: P }), gas: gasOf() }), { kind: 'short', reason: 'insufficient' });
  // With the fuel credited, the move.
  assert.equal(step({ held: held({ [L2]: 5n * P - 50000n }), gas: gasOf({ b: { [N2]: 50000 }, d: { [N2]: 50000 } }),
    flow: { fuel: { [N2]: { paid: '0', at: 1e9 } } } }).kind, 'move');
});

test('planner: a desk slow to credit is waited on, and planned around once it stalls', () => {
  const both = held({ [L1]: 5n * P, [L2]: 5n * P });
  // L1's node has no gas, L2's does: L1 is direct, so it is fuelled first...
  assert.equal(step({ held: both, gas: gasOf({ w: { [N2]: 100 } }) }).kind, 'fuel');
  // ...the fuel is waited on while it is fresh...
  const flow = { fuel: { [N1]: { paid: '0', at: 1e9 - 60_000 } } };
  assert.deepEqual(step({ held: both, gas: gasOf({ w: { [N2]: 100 } }), flow }), { kind: 'wait', stage: 'gas', node: N1, stalled: false });
  // ...and once stalled, the plan goes the other way: L2 -> L1 on L2's node, which can pay,
  // carrying the fuel L1's node will take from the arrival (its desk is the stalled one).
  assert.deepEqual(step({ held: both, gas: gasOf({ w: { [N2]: 100 } }), flow, now: 1e9 + STALL_MS }),
    { kind: 'move', from: L2, to: L1, quantity: P + 50000n, node: N2, via: true });
  // Stalled with no other way: still waiting, marked stalled.
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf(), flow, now: 1e9 + STALL_MS }),
    { kind: 'wait', stage: 'gas', node: N1, stalled: true });
  // The target deposit itself waits until the desk shows it, and says when that is slow.
  const paid = { deposit: { paid: '0', at: 1e9 } };
  assert.deepEqual(step({ held: held({}), gas: gasOf(), flow: paid }), { kind: 'wait', stage: 'gas', node: N3, stalled: false });
  assert.deepEqual(step({ held: held({}), gas: gasOf(), flow: paid, now: 1e9 + STALL_MS + 1 }), { kind: 'wait', stage: 'gas', node: N3, stalled: true });
  assert.deepEqual(step({ held: held({}), gas: gasOf({ d: { [N3]: Number(P) } }), flow: paid }), { kind: 'done' });
});

test('planner: a move in flight is waited on, never doubled', () => {
  const moving = [{ from: L1, to: L3, quantity: P, id: '9', at: 0, stage: 'credit' }];
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), moves: moving }),
    { kind: 'wait', stage: 'credit', move: moving[0] });
  // Sent by this flow, not published yet.
  const sent = { from: L1, to: L3, quantity: String(P), id: '10', at: 1e9 - 1000 };
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), flow: { sent: [sent] } }),
    { kind: 'wait', stage: 'root', move: sent });
  // An exit to the root is not a lane move and does not hold the plan up.
  const exit = [{ from: L1, to: 'R'.repeat(43), quantity: P, id: '11', at: 0, stage: 'root' }];
  assert.equal(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), moves: exit }).kind, 'move');
  // A move the root refused fails the flow.
  const refused = [{ from: L1, to: L3, quantity: P, id: '10', at: 0, stage: 'rejected' }];
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), moves: refused, flow: { sent: [sent] } }),
    { kind: 'failed', move: sent });
});

// A move whose reply timed out: recorded with its slot and no MoveId. The slot
// was assigned, so the move IS scheduled; it must be followed, never resent.
test('a sent move with no id is waited on however old it is, never signed again', () => {
  const sent = { from: L1, to: L3, quantity: String(P), at: 1e9 - 10 * 60_000, slot: 42 };
  // Well past UNPUBLISHED_MS and still not published: the plan is to wait, not a second move.
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), flow: { sent: [sent] } }),
    { kind: 'wait', stage: 'root', move: sent });
  // The same on a route it follows hop by hop.
  const route = [{ from: L1, to: L3, quantity: String(P) }];
  const s = nextGasStep({ goal: { ledger: L3, amount: P, deposit: null, move: { from: L1 } }, ledgers: LEDGERS,
    accepts: ACCEPTS, gas: gasOf({ w: { [N1]: 100 } }), held: held({}), moves: [], flow: { route, sent: [sent] }, now: 1e9 });
  assert.deepEqual(s, { kind: 'wait', stage: 'root', move: sent, hop: 0, of: 1 });
});

test('an id-less sent move adopts the move its ledger publishes: source, destination, quantity, recency', () => {
  const sent = [{ from: L1, to: L3, quantity: String(P), at: 1e9, slot: 42 }];
  const published = [{ from: L1, to: L3, quantity: P, id: '31', at: 1e9 + 5000, stage: 'root' }];
  assert.equal(adoptMoves({ sent }, published).sent[0].id, '31');
  // An identical move from long before the signing is not it.
  const old = [{ from: L1, to: L3, quantity: P, id: '2', at: 1e9 - 10 * 60_000, stage: 'done' }];
  const flow = { sent };
  assert.equal(adoptMoves(flow, old), flow);
  // One another sent entry already claims is not adopted twice.
  const two = adoptMoves({ sent: [{ ...sent[0], id: '31' }, sent[0]] }, published);
  assert.equal(two.sent[1].id, undefined);
  // A different quantity or destination is not it either.
  assert.equal(adoptMoves(flow, [{ ...published[0], quantity: 2n * P }]), flow);
  assert.equal(adoptMoves(flow, [{ ...published[0], to: L2 }]), flow);
});

test('timeout then published: the flow follows the adopted move to done or failed, no duplicate step', () => {
  const sent = [{ from: L1, to: L3, quantity: String(P), at: 1e9 - 10 * 60_000, slot: 42 }];
  const pub = (stage) => [{ from: L1, to: L3, quantity: P, id: '31', at: 1e9 - 9 * 60_000, stage }];
  // On its way: wait on the adopted move, not a second signature.
  const waiting = step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), flow: { sent }, moves: pub('credit') });
  assert.equal(waiting.kind, 'wait');
  assert.equal(waiting.move.id, '31');
  // Credited: the goal's deposit is next -- the move is not offered again.
  assert.equal(step({ held: held({ [L3]: P }), gas: gasOf(), flow: { sent }, moves: pub('done') }).kind, 'deposit');
  // The root refused it: the flow fails (refunded on the source), it is not resent blindly.
  const failed = step({ held: held({ [L1]: 5n * P }), gas: gasOf({ w: { [N1]: 100 } }), flow: { sent }, moves: pub('rejected') });
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.move.id, '31');
});

test('planner: a move with no deposit (Move here) is done once it arrives, from the ledger asked for', () => {
  const goal = { ledger: L3, amount: 3n * P, deposit: null, prefer: L2 };
  const h = held({ [L1]: 9n * P, [L2]: 3n * P });
  assert.deepEqual(step({ goal, held: h, gas: gasOf({ w: { [N1]: 100, [N2]: 100 } }) }),
    { kind: 'move', from: L2, to: L1, quantity: 3n * P, node: N2, via: true });
  assert.deepEqual(step({ goal, held: held({ [L3]: 3n * P }), gas: gasOf() }), { kind: 'done' });
});

// A move of a given quantity (Move here, the bank's lane -> lane) follows its own hops.
const MOVE = { ledger: L3, amount: 3n * P, deposit: null, move: { from: L2 } };
const ROUTE = [{ from: L2, to: L1, quantity: String(3n * P) }, { from: L1, to: L3, quantity: String(3n * P) }];
const follow = (over) => step({ goal: MOVE, gas: gasOf({ w: { [N1]: 100, [N2]: 100 } }), ...over });

test('route: hop 2 is sent only once hop 1 is credited, whatever else lands on the destination', () => {
  assert.deepEqual(follow({ held: held({ [L2]: 5n * P }), flow: { route: ROUTE } }),
    { kind: 'move', from: L2, to: L1, quantity: 3n * P, node: N2, via: true, hop: 0, of: 2 });
  const sent = [{ from: L2, to: L1, quantity: String(3n * P), id: '4', at: 1e9 }];
  const m = (stage) => [{ from: L2, to: L1, quantity: 3n * P, id: '4', at: 1e9, stage }];
  // A casino payout puts 9 PUSD on L3 while hop 1 is on its way: still waiting on hop 1, not done.
  assert.deepEqual(follow({ held: held({ [L3]: 9n * P }), flow: { route: ROUTE, sent }, moves: m('credit') }),
    { kind: 'wait', stage: 'credit', move: m('credit')[0], hop: 0, of: 2 });
  // Credited: hop 2 from L1, still sent although L3 already holds more than the amount.
  assert.deepEqual(follow({ held: held({ [L1]: 3n * P, [L3]: 9n * P }), flow: { route: ROUTE, sent }, moves: m('done') }),
    { kind: 'move', from: L1, to: L3, quantity: 3n * P, node: N1, via: true, hop: 1, of: 2 });
  // Both credited: done.
  const both = [...sent, { from: L1, to: L3, quantity: String(3n * P), id: '6', at: 1e9 }];
  assert.deepEqual(follow({ held: held({}), flow: { route: ROUTE, sent: both },
    moves: [...m('done'), { from: L1, to: L3, quantity: 3n * P, id: '6', at: 1e9, stage: 'done' }] }), { kind: 'done' });
});

test('route: a hop never seen is not assumed done; one marked done stays done out of every window', () => {
  const sent = [{ from: L2, to: L1, quantity: String(3n * P), id: '4', at: 1e9 - 10 * 60_000 }];
  assert.deepEqual(follow({ held: held({ [L1]: 3n * P }), flow: { route: ROUTE, sent } }),
    { kind: 'wait', stage: 'credit', move: sent[0], hop: 0, of: 2 });
  const marked = markDone({ route: ROUTE, sent }, [{ from: L2, to: L1, quantity: 3n * P, id: '4', at: 0, stage: 'done' }]);
  assert.equal(marked.sent[0].done, true);
  assert.equal(follow({ held: held({ [L1]: 3n * P }), flow: marked }).kind, 'move');
  assert.equal(markDone(marked, []), marked);
});

test('route: a refused hop fails; a source node that cannot pay is fuelled first; no route read waits', () => {
  const sent = [{ from: L2, to: L1, quantity: String(3n * P), id: '4', at: 1e9 }];
  assert.deepEqual(follow({ held: held({}), flow: { route: ROUTE, sent }, moves: [{ from: L2, to: L1, quantity: 3n * P, id: '4', at: 0, stage: 'rejected' }] }),
    { kind: 'failed', move: sent[0], hop: 0, of: 2 });
  assert.deepEqual(step({ goal: MOVE, gas: gasOf(), held: held({ [L2]: 5n * P }), flow: { route: ROUTE } }),
    { kind: 'fuel', node: N2, ledger: L2, amount: 50000n, hop: 0, of: 2 });
  assert.deepEqual(follow({ held: held({ [L2]: 5n * P }), flow: {} }), { kind: 'wait', stage: 'read' });
});

test('route: moving everything keeps back the fuel the source node needs, and hop 2 carries what hop 1 sent', () => {
  const all = { ...MOVE, amount: 12n * P, move: { from: L2, all: true } };
  const route = [{ from: L2, to: L1, quantity: String(12n * P) }, { from: L1, to: L3, quantity: String(12n * P) }];
  assert.deepEqual(step({ goal: all, gas: gasOf(), held: held({ [L2]: 12n * P }), flow: { route } }),
    { kind: 'fuel', node: N2, ledger: L2, amount: 50000n, hop: 0, of: 2 });
  const fuelled = { route, fuel: { [N2]: { paid: '0', at: 1e9 } } };
  const gas = gasOf({ b: { [N2]: 50000 }, d: { [N2]: 50000 }, w: { [N1]: 100 } });
  assert.deepEqual(step({ goal: all, gas, held: held({ [L2]: 12n * P - 50000n }), flow: fuelled }),
    { kind: 'move', from: L2, to: L1, quantity: 12n * P - 50000n, node: N2, via: true, hop: 0, of: 2 });
  const sent = [{ from: L2, to: L1, quantity: String(12n * P - 50000n), id: '1', at: 1e9, done: true }];
  assert.equal(step({ goal: all, gas, held: held({ [L1]: 12n * P - 50000n }), flow: { ...fuelled, sent } }).quantity, 12n * P - 50000n);
});

test('planner: a node in shadow or without gas charges nothing; unread gas waits', () => {
  const shadow = gasOf();
  shadow[N1].account.mode = 'shadow';
  assert.equal(step({ held: held({ [L1]: 5n * P }), gas: shadow }).kind, 'move');
  assert.equal(step({ held: held({ [L1]: 5n * P }), gas: { ...gasOf(), [N1]: null } }).kind, 'move');
  assert.deepEqual(step({ held: held({ [L1]: 5n * P }), gas: { [N3]: gasOf()[N3] } }), { kind: 'wait', stage: 'read' });
  assert.equal(fuelAmount(prices(L1, N1), L1), 50000n);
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

// A site on several nodes (fundNodes): which are short of a session, in what order, and whether the wallet covers them.
test('several nodes: only those short of a session are funded, the refused one first, then the emptiest', () => {
  assert.equal(sessionWrites({ Bet: 10, Cashout: 1 }), 11);
  assert.equal(sessionWrites({}), null);
  // 50 atoms a write: N1 has 30 writes, N2 has 2, N3 has none.
  const gas = gasOf({ b: { [N1]: 1500, [N2]: 100, [N3]: 0 } });
  const nodes = [{ node: N1, want: 20 }, { node: N2, want: 20 }, { node: N3, want: 5 }];
  const plan = fundNodes({ nodes, gas, held: held({ [L1]: 5n * P }), amount: P });
  assert.deepEqual(plan.short, [N3, N2]);
  assert.deepEqual(plan.goals, [{ ledger: L3, amount: P, deposit: { node: N3 } }, { ledger: L2, amount: P, deposit: { node: N2 } }]);
  assert.equal(plan.need, 2n * P);
  assert.equal(plan.covered, true);
  // The node that refused a write goes first.
  assert.deepEqual(fundNodes({ nodes, gas, held: held({ [L1]: 5n * P }), amount: P, first: N2 }).short, [N2, N3]);
});

test('several nodes: PUSD across every ledger short of every deposit is not covered', () => {
  const gas = gasOf();
  const nodes = [{ node: N2, want: 1 }, { node: N3, want: 1 }];
  const plan = fundNodes({ nodes, gas, held: held({ [L1]: P, [L2]: P / 2n }), amount: P });
  assert.equal(plan.need, 2n * P);
  assert.equal(plan.total, P + P / 2n);
  assert.equal(plan.covered, false);
  assert.equal(fundNodes({ nodes, gas, held: held(), amount: P }).total, 0n);
});

test('several nodes: a node that charges nothing, or is unread, is never short', () => {
  const gas = { ...gasOf(), [N1]: null, [N2]: undefined };
  const plan = fundNodes({ nodes: [{ node: N1, want: 20 }, { node: N2, want: 20 }, { node: N3, want: 20 }], gas, held: held({ [L1]: 9n * P }), amount: P });
  assert.deepEqual(plan.short, [N3]);
  assert.equal(fundNodes({ nodes: [{ node: N1, want: 20 }], gas, held: held(), amount: P }).covered, false);
});

test('a wallet the node has not granted its welcome yet counts the welcome writes it gets at its first write', async () => {
  const { gasActions } = await import('../src/gas/client/gas.mjs');
  const p = { ...prices(L3, N3), welcome: { writes: 100 } };
  assert.equal(gasActions({ mode: 'enforce', balances: {}, welcome: { granted: 0, left: 0 } }, p).total, 100);
  assert.equal(gasActions({ mode: 'enforce', balances: {}, welcome: { granted: 100, left: 0 } }, p).total, 0);
  assert.equal(gasActions({ mode: 'enforce', balances: {}, welcome: { granted: 100, left: 7 } }, p).total, 7);
});

test('a node that refused the wallet a write: its welcome not yet granted counts for nothing, and the planner fuels it', async () => {
  const { gasActions } = await import('../src/gas/client/gas.mjs');
  const p = { ...prices(L1, N1), welcome: { writes: 100 } };
  const fresh = { mode: 'enforce', balances: {}, welcome: { granted: 0, left: 0 }, 'grants-received': [] };
  assert.equal(gasActions(fresh, p, { pending: false }).total, 0);
  // PUSD on L1, a node that has not granted its welcome: the move goes straight out, until the node refuses it.
  const gas = { ...gasOf(), [N1]: { prices: p, account: fresh } };
  assert.equal(step({ held: held({ [L1]: 5n * P }), gas }).kind, 'move');
  const after = step({ held: held({ [L1]: 5n * P }), gas: { ...gas, [N1]: { ...gas[N1], noWelcome: true } } });
  assert.equal(after.kind, 'fuel');
  assert.equal(after.node, N1);
});

test('live graph (2026-12-06): L1 -> L3 is one Ledger-Move straight to L3, and the planner plans just that', () => {
  // The root's bridgeinfo as read live: L1 <- L2, L2 <- L1, L3 <- L1.
  const live = acceptsOf({ ledgers: {
    [L1]: { accepts: [L2], status: 'active' }, [L2]: { accepts: [L1], status: 'active' }, [L3]: { accepts: [L1], status: 'active' },
  } });
  assert.deepEqual(routeMove({ from: L1, to: L3, quantity: 25n * P, accepts: live, lanes: LANES }), [{ from: L1, to: L3, quantity: 25n * P }]);
  const s = step({ accepts: live, held: held({ [L1]: 30n * P }), gas: gasOf({ w: { [N1]: 100 } }) });
  assert.equal(s.kind, 'move');
  assert.equal(s.from, L1);
  assert.equal(s.to, L3);
  assert.equal(s.via, false);
  assert.deepEqual(ledgerMoveTags({ to: s.to, quantity: s.quantity }).find((t) => t.name === 'Destination').value, L3);
});

test('a two-hop top-up carries the via node\'s fuel, and skips a source that cannot', () => {
  // PUSD only on L2, welcome only on L2's node: what leaves L2 carries L1's fuel.
  assert.deepEqual(step({ held: held({ [L2]: 5n * P }), gas: gasOf({ w: { [N2]: 100 } }) }),
    { kind: 'move', from: L2, to: L1, quantity: P + 50000n, node: N2, via: true });
  // Arrived on L1 with the fuel: L1's node is fuelled from it, then the move of the need alone.
  assert.deepEqual(step({ held: held({ [L1]: P + 50000n }), gas: gasOf() }),
    { kind: 'fuel', node: N1, ledger: L1, amount: 50000n });
  assert.equal(step({ held: held({ [L1]: P }), gas: gasOf({ b: { [N1]: 50000 }, d: { [N1]: 50000 } }),
    flow: { fuel: { [N1]: { paid: '0', at: 1e9 } } } }).quantity, P);
  // A source that covers the need but not the via node's fuel is not used: nothing strands mid-route.
  assert.deepEqual(step({ held: held({ [L2]: P }), gas: gasOf({ w: { [N2]: 100 } }) }),
    { kind: 'short', reason: 'insufficient' });
});

test('route: a later hop\'s node takes its fuel out of what passes through', () => {
  const sent = [{ from: L2, to: L1, quantity: String(3n * P), id: '4', at: 1e9, done: true }];
  // Arrived on L1 with no welcome there: hop 2's node is fuelled from the arrival itself.
  assert.deepEqual(step({ goal: MOVE, gas: gasOf({ w: { [N2]: 100 } }), held: held({ [L1]: 3n * P }), flow: { route: ROUTE, sent } }),
    { kind: 'fuel', node: N1, ledger: L1, amount: 50000n, hop: 1, of: 2 });
  // Fuelled: hop 2 sends the remainder.
  const flow = { route: ROUTE, sent, fuel: { [N1]: { paid: '0', at: 1e9, amount: '50000' } } };
  assert.deepEqual(step({ goal: MOVE, gas: gasOf({ w: { [N2]: 100 }, b: { [N1]: 50000 }, d: { [N1]: 50000 } }),
    held: held({ [L1]: 3n * P - 50000n }), flow }),
    { kind: 'move', from: L1, to: L3, quantity: 3n * P - 50000n, node: N1, via: true, hop: 1, of: 2 });
});
