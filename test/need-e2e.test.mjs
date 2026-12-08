// declare -> offer -> move, end to end and headless: the BUILT kit
// (dist/lanes.js, the module sites import) against a mock federation served
// through an injected fetch — no browser, no React. Run on BOTH peer
// protocols with an identical kit config: the kit tells them apart by what
// the ledgers publish.
import test from 'node:test';
import assert from 'node:assert/strict';

const kit = await import('../dist/lanes.js').catch(() => null);

const L1 = '1'.repeat(43), L2 = '2'.repeat(43), L3 = '3'.repeat(43), R = 'r'.repeat(43);
const ME = 'M'.repeat(43);
const N = { [L1]: 'https://n1.sim', [L2]: 'https://n2.sim', [L3]: 'https://n3.sim', [R]: 'https://nr.sim' };
const LEDGERS = [{ name: 'L1', id: L1, node: N[L1] }, { name: 'L2', id: L2, node: N[L2] }, { name: 'L3', id: L3, node: N[L3] }];
const ACCEPTS = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const P = 1_000_000n;

/** The federation in a box: free nodes, ledgers that credit after a beat, on either peer protocol. */
function federation(mode) {
  const held = { [L1]: 0n, [L2]: 12n * P, [L3]: 0n, [R]: 0n };
  const rows = { [L1]: [], [L2]: [], [L3]: [], [R]: [] };
  const receipts = [];
  const credit = { [L1]: 0, [L2]: 0, [L3]: 0 };
  const applied = { [L1]: {}, [L2]: {}, [L3]: {} };
  const replies = new Map();
  let seq = 0; let creditSeq = 0; let slot = 0;
  const json = (v, status = 200, headers = {}) => new Response(JSON.stringify(v), { status, headers });
  const body = (v) => json({ 'ao-result': 'body', body: JSON.stringify(v) });
  const schedule = (pid, item) => {
    const tag = (n) => item.tags?.find((t) => t.name === n)?.value;
    if (tag('Action') !== 'Ledger-Move') return json({ error: 'Unknown action' }, 400);
    const to = tag('Destination');
    const q = BigInt(tag('Quantity'));
    const n = ++slot;
    let reply;
    if (held[pid] < q) reply = { error: 'Insufficient balance' };
    else if (mode === 'highwater' && !ACCEPTS[to]?.includes(pid)) reply = { error: 'Not a peer' };
    else {
      held[pid] -= q;
      const id = String(++seq);
      if (mode === 'highwater') {
        rows[pid].unshift({ id, account: ME, destination: to, quantity: q.toString(), at: Date.now() });
        setTimeout(() => { held[to] += q; applied[to][pid] = Number(id); }, 30);
      } else {
        const row = { id, account: ME, destination: to, quantity: q.toString(), status: 'pending', at: Date.now() };
        rows[pid].unshift(row);
        setTimeout(() => {
          const ok = ACCEPTS[to]?.includes(pid);
          row.status = ok ? 'accepted' : 'rejected';
          const creditId = ok ? String(++creditSeq) : undefined;
          receipts.unshift({ key: `${pid}|${id}`, account: ME, source: pid, destination: to, moveId: id, quantity: q.toString(), status: row.status, creditId, at: Date.now() });
          if (ok) setTimeout(() => { held[to] += q; credit[to] = Number(creditId); }, 30);
          else held[pid] += q;
        }, 30);
      }
      reply = { Action: 'Ledger-Move-Success', MoveId: id };
    }
    replies.set(`${pid}/${n}`, reply);
    return new Response('', { status: 200, headers: { slot: String(n) } });
  };
  const fetchStub = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const sched = /^\/([A-Za-z0-9_-]{43})~process@1\.0\/schedule$/.exec(url.pathname);
    if (sched && init?.method === 'POST') return schedule(sched[1], JSON.parse(new TextDecoder().decode(init.body)));
    const computed = /^\/([A-Za-z0-9_-]{43})~process@1\.0\/compute&slot=(\d+)\/results\/output\/data$/.exec(url.pathname);
    if (computed) {
      const r = replies.get(`${computed[1]}/${computed[2]}`);
      return r === undefined ? new Response('', { status: 404 }) : json(r);
    }
    const now = /^\/([A-Za-z0-9_-]{43})~process@1\.0\/now\/(.+)$/.exec(url.pathname);
    if (!now) return new Response('', { status: 404 });
    const [, pid, key] = now;
    if (pid === R && key === 'bridgeinfo') {
      return body({ ledgers: Object.fromEntries(Object.entries(ACCEPTS).map(([id, a]) => [id, { accepts: a, status: 'active' }])) });
    }
    if (pid === R && key === 'ledgermoves') return mode === 'highwater' ? new Response('', { status: 404 }) : body(receipts);
    if (!(pid in held)) return new Response('', { status: 404 });
    if (key.startsWith('balances')) return body({ [ME]: held[pid].toString() });
    if (key === 'lanemoves') return body(rows[pid]);
    if (key === 'laneinfo') return body(mode === 'highwater' ? { applied: applied[pid] ?? {} } : { moveCredit: { floor: credit[pid], above: [] } });
    return new Response('', { status: 404 });
  };
  return { fetchStub, held };
}

const signer = () => ({
  async signDataItem(item) { return new TextEncoder().encode(JSON.stringify(item)).buffer; },
});

for (const mode of ['answers', 'highwater']) {
  test(`declare -> offer -> move on the ${mode} protocol, same kit config`, { skip: !kit && 'dist/ not built (npm run build first)' }, async () => {
    const { fetchStub, held } = federation(mode);
    const lanes = kit.createLanes({ ledgers: LEDGERS, root: { id: R, node: N[R] }, signer, fetch: fetchStub });
    // Declare: the table wants 1.50 PUSD on L3; the wallet holds 12 on L2.
    const need = await lanes.need({ at: L3, amount: 3n * P / 2n, address: ME });
    assert.equal(need.ok, false);
    assert.equal(need.text, 'You have 12 PUSD on L2 — move 1.50 to L3.');
    assert.deepEqual(need.offer.hops.map(({ from, to }) => ({ from, to })), [{ from: L2, to: L1 }, { from: L1, to: L3 }]);
    // One click: the offered move, driven to the end (hops signed on their own nodes, credits waited on).
    const stages = [];
    const { hops } = await need.run({ everyMs: 25, onStep: (s) => stages.push(s.stage) });
    assert.equal(hops.length, 2);
    assert.equal(held[L3], 3n * P / 2n);
    assert.ok(stages.includes('signing'));
    assert.ok(stages.includes('done'));
    // Asked again, from published state: covered.
    const after = await lanes.need({ at: L3, amount: 3n * P / 2n, address: ME });
    assert.equal(after.ok, true);
    assert.equal(after.text, '');
  });
}
