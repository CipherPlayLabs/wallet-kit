// The one question a site asks before an action: "does this wallet have
// `amount` on `at`?" — answered from published state alone, with the one
// legal move that fills a shortfall, said in a sentence a person can click.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needLine, needOf } from '../src/gas/client/lanes.mjs';

const L1 = '1'.repeat(43), L2 = '2'.repeat(43), L3 = '3'.repeat(43), R = 'r'.repeat(43);
const ACCEPTS = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const P = 1_000_000n;
const name = (id) => ({ [L1]: 'L1', [L2]: 'L2', [L3]: 'L3', [R]: 'the root' })[id] ?? id;

test('covered: ok, whatever the other lanes hold', () => {
  const need = needOf({ held: { [L1]: 0n, [L3]: 2n * P }, at: L3, amount: P, accepts: ACCEPTS });
  assert.deepEqual(need, { ok: true, at: L3, have: 2n * P });
  assert.equal(needLine(need), '');
});

test('short: the shortfall, the one source that covers it, and the sentence', () => {
  const held = { [L1]: 2n * P, [L2]: 0n, [L3]: P / 2n };
  const need = needOf({ held, at: L3, amount: 2n * P, accepts: ACCEPTS });
  assert.equal(need.ok, false);
  assert.equal(need.have, P / 2n);
  assert.equal(need.short, 3n * P / 2n);
  assert.deepEqual(need.offer, { from: L1, to: L3, quantity: 3n * P / 2n, hops: [{ from: L1, to: L3, quantity: 3n * P / 2n }] });
  assert.equal(needLine(need, { held, name }), 'You have 2 PUSD on L1 — move 1.50 to L3.');
});

test('short with only a two-hop source: the offer routes it, the sentence still names the source', () => {
  const held = { [L1]: 0n, [L2]: 5n * P, [L3]: 0n };
  const need = needOf({ held, at: L3, amount: P, accepts: ACCEPTS });
  assert.deepEqual(need.offer.hops, [{ from: L2, to: L1, quantity: P }, { from: L1, to: L3, quantity: P }]);
  assert.equal(needLine(need, { held, name }), 'You have 5 PUSD on L2 — move 1 to L3.');
});

test('short with no single source: no offer, and the sentence says what is missing', () => {
  const held = { [L1]: P / 2n, [L2]: P / 2n, [L3]: 0n };
  const need = needOf({ held, at: L3, amount: P, accepts: ACCEPTS });
  assert.equal(need.offer, null);
  assert.equal(needLine(need, { held, name }), 'You need 1 PUSD more on L3.');
  // Nothing anywhere reads the same way; an L3-only stash that cannot route is covered in route-legality.
  assert.equal(needOf({ held: {}, at: L3, amount: P, accepts: ACCEPTS }).offer, null);
});

test('an unreadable or unheld ledger may carry a hop, never start one', () => {
  // The wallet's root balance could not be read: the root stays a via candidate (L3 takes only the root here).
  const accepts = { [L3]: [R], [R]: [L2], [L1]: [], [L2]: [] };
  const held = { [L1]: 0n, [L2]: 5n * P, [L3]: 0n };
  const need = needOf({ held, at: L3, amount: P, accepts, unheld: [R] });
  assert.deepEqual(need.offer.hops, [{ from: L2, to: R, quantity: P }, { from: R, to: L3, quantity: P }]);
  // Held on the root and readable: the root may be the source itself when the registry takes it.
  const fromRoot = needOf({ held: { ...held, [L2]: 0n, [R]: 9n * P }, at: L3, amount: P, accepts });
  assert.equal(fromRoot.offer.from, R);
  // Null (unreadable) balances are never sources.
  assert.equal(needOf({ held: { [L1]: null, [L3]: 0n }, at: L3, amount: P, accepts: ACCEPTS }).offer, null);
});

test('amounts: strings and bigints, and an unread target counts as nothing there', () => {
  assert.equal(needOf({ held: { [L3]: '2000000' }, at: L3, amount: '1000000', accepts: ACCEPTS }).ok, true);
  const unread = needOf({ held: { [L1]: 2n * P }, at: L3, amount: P, accepts: ACCEPTS });
  assert.equal(unread.ok, false);
  assert.equal(unread.have, 0n);
  assert.equal(unread.short, P);
});

test('the sentence formats like money people read: whole numbers bare, cents when they matter', () => {
  const held = { [L1]: 2_250_000n, [L3]: 0n };
  const need = needOf({ held, at: L3, amount: 2_250_000n, accepts: ACCEPTS });
  assert.equal(needLine(need, { held, name }), 'You have 2.25 PUSD on L1 — move 2.25 to L3.');
  assert.equal(needLine(need, { held, name, symbol: 'RUNE', decimals: 6 }), 'You have 2.25 RUNE on L1 — move 2.25 to L3.');
});
