import test from 'node:test';
import assert from 'node:assert/strict';
import { GasRequiredError, addGasLimit, gasLimitWallet } from '../src/gas/client/gas.mjs';

const id = (c) => c.repeat(43);
const PUSD = id('p');
const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
const node = (balance, mode = 'enforce') => async (url) => {
  if (url.includes('/estimate?')) return json({ process: id('t'), action: 'Go', price: 50, estimate: 200, nodes: [], unpayable: [], mode });
  if (url.includes('/account?')) return json({ balances: { [PUSD]: { deposited: balance, matched: 0, spent: 0, balance } }, welcome: { granted: false, left: 0 }, 'grants-received': [], chain: { held: 0 } });
  if (url.endsWith('/prices')) return json({ prices: { 'pay-order': [PUSD], tokens: { [PUSD]: { symbol: 'PUSD', decimals: 6, rate: [1, 1] } }, classes: { write: 50 } }, desk: id('d') });
  return new Response('', { status: 404 });
};
const item = { target: id('t'), tags: [{ name: 'Action', value: 'Go' }], data: '' };

test('a write is signed with the Gas-Limit its chain holds, from /estimate', async () => {
  const out = await addGasLimit(item, { node: 'https://n.test/a', fetch: node(0, 'shadow') });
  assert.deepEqual(out.tags.at(-1), { name: 'Gas-Limit', value: '250' });
});

test('gasLimitWallet tags what it signs, and refuses before signing when the account cannot hold it', async () => {
  const signed = [];
  const inner = { getActiveAddress: async () => id('w'), signDataItem: async (i) => { signed.push(i); return new ArrayBuffer(1); } };
  await gasLimitWallet(inner, { node: 'https://n.test/b', fetch: node(1_000_000) }).signDataItem(item);
  assert.equal(signed[0].tags.find((t) => t.name === 'Gas-Limit').value, '250');
  await assert.rejects(gasLimitWallet(inner, { node: 'https://n.test/c', fetch: node(10) }).signDataItem(item), GasRequiredError);
  assert.equal(signed.length, 1);
});

test('a write is never blocked by its gas reads: a failed /estimate signs it with no Gas-Limit', async () => {
  const failing = async () => { throw new TypeError('fetch failed'); };
  assert.equal(await addGasLimit(item, { node: 'https://n.test/d', fetch: failing }), item);
  const signed = [];
  const inner = { getActiveAddress: async () => id('w'), signDataItem: async (i) => { signed.push(i); return new ArrayBuffer(1); } };
  await gasLimitWallet(inner, { node: 'https://n.test/e', fetch: failing }).signDataItem(item);
  assert.equal(signed.length, 1);
  assert.equal(signed[0].tags.some((t) => t.name === 'Gas-Limit'), false);
});
