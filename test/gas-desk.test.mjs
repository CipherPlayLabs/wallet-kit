import test from 'node:test';
import assert from 'node:assert/strict';
import { depositGas, grantGas, revokeGas, setGasGraph } from '../src/gas/client/gas.mjs';

const id = (c) => c.repeat(43);
const PUSD = id('p');
const DESK = id('d');
const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
const node = async (url) => (url.endsWith('/prices')
  ? json({ prices: { 'pay-order': [PUSD], tokens: { [PUSD]: { symbol: 'PUSD', decimals: 6, rate: [1, 1] } }, classes: { write: 50 } }, desk: DESK })
  : new Response('', { status: 404 }));
const sent = () => { const out = []; return { out, send: async (m) => { out.push(m); return { ok: true }; } }; };

// The live order book deposits with only `node` and `amount`: no desk, no prices, no graph registered.
test('a deposit with no desk and no graph pays the desk the node names', async () => {
  setGasGraph(null);
  const s = sent();
  await depositGas({ node: 'https://n.test', amount: 1000000, send: s.send, fetch: node });
  assert.equal(s.out[0].process, PUSD);
  assert.equal(s.out[0].tags.find((t) => t.name === 'Recipient').value, DESK);
});

test('grant and revoke with no desk and no graph go to the desk the node names', async () => {
  setGasGraph(null);
  const s = sent();
  await grantGas({ node: 'https://n.test', grantee: id('g'), limit: 100, send: s.send, fetch: node });
  await revokeGas({ node: 'https://n.test', grantee: id('g'), send: s.send, fetch: node });
  assert.deepEqual(s.out.map((m) => m.process), [DESK, DESK]);
});

test('a node with no price table is still not live', async () => {
  setGasGraph(null);
  const none = async () => new Response('', { status: 404 });
  await assert.rejects(depositGas({ node: 'https://n.test', amount: 1, send: sent().send, fetch: none }), /not live/);
  await assert.rejects(grantGas({ node: 'https://n.test', grantee: id('g'), limit: 1, send: sent().send, fetch: none }), /not live/);
});

test('a graph desk the node does not name is still refused', async () => {
  setGasGraph({ gasDesks: [{ name: 'n', id: id('x'), node: 'https://n.test' }] });
  await assert.rejects(depositGas({ node: 'https://n.test', amount: 1, send: sent().send, fetch: node }), /refresh the graph/);
  setGasGraph(null);
});
