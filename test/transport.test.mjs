// Writing to a process's own node (src/gas/client/transport.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplyTimeoutError, parseReply, readReply, sendSigned } from '../src/gas/client/transport.mjs';

const PID = 'L'.repeat(43);
const signer = { signDataItem: async (item) => new TextEncoder().encode(JSON.stringify(item)).buffer };

test('a write is signed, carries its tags, and is scheduled on the node it names', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    if (String(url).includes('/estimate')) return new Response('', { status: 404 });
    return new Response('', { status: 200, headers: { slot: '42' } });
  };
  const slot = await sendSigned({ node: 'https://n1/', process: PID, tags: { Action: 'Ledger-Move', Quantity: '5' }, signer, fetch });
  assert.equal(slot, 42);
  const post = seen.find((s) => s.init?.method === 'POST');
  assert.equal(post.url, `https://n1/${PID}~process@1.0/schedule`);
  assert.equal(post.init.headers['content-type'], 'application/ans104');
  const item = JSON.parse(new TextDecoder().decode(post.init.body));
  assert.equal(item.target, PID);
  assert.deepEqual(item.tags, [{ name: 'Action', value: 'Ledger-Move' }, { name: 'Quantity', value: '5' }]);
});

test('a busy node is asked again; a gas refusal is a GasRequiredError; no wallet is refused before signing', async () => {
  let calls = 0;
  const busyThenOk = async (url, init) => {
    if (init?.method !== 'POST') return new Response('', { status: 404 });
    calls += 1;
    return calls === 1
      ? new Response('', { status: 503, headers: { 'hb-admission': 'busy', 'retry-after': '0' } })
      : new Response('', { status: 200, headers: { slot: '7' } });
  };
  assert.equal(await sendSigned({ node: 'https://n', process: PID, tags: {}, signer, fetch: busyThenOk }), 7);
  const gas = async (url, init) => (init?.method === 'POST'
    ? new Response('', { status: 402, headers: { price: '50', balance: '0' } }) : new Response('', { status: 404 }));
  await assert.rejects(sendSigned({ node: 'https://n', process: PID, tags: {}, signer, fetch: gas }), (err) => err.name === 'GasRequiredError' && err.price === 50);
  await assert.rejects(sendSigned({ node: 'https://n', process: PID, tags: {}, signer: null }), /Connect a wallet/);
});

test('a slot reply is read through the node envelope', async () => {
  assert.deepEqual(parseReply(JSON.stringify({ 'ao-result': 'body', body: '{"MoveId":"3"}' })), { MoveId: '3' });
  assert.equal(parseReply('<html></html>'), null);
  const fetch = async () => new Response(JSON.stringify({ Action: 'Ledger-Move-Success', MoveId: '9' }), { status: 200 });
  assert.equal((await readReply('https://n', PID, 1, { fetch })).MoveId, '9');
});

test('a reply that never comes is a ReplyTimeoutError carrying the slot: scheduled, just unread', async () => {
  const fetch = async () => new Response('', { status: 404 });
  await assert.rejects(readReply('https://n', PID, 9, { fetch, timeoutMs: 1 }),
    (err) => err instanceof ReplyTimeoutError && err.name === 'ReplyTimeoutError' && err.slot === 9);
});
