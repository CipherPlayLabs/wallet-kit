/**
 * A pretend PUSD federation for the lanes demo: three ledgers, each on its
 * own "node" that charges gas in that ledger, a root that settles moves after
 * a few seconds, and desks that credit a deposit a few seconds after it is
 * paid. Served by intercepting fetch for the `.sim` hosts in the shapes the
 * live nodes use -- published keys, the gas device, `/schedule` and the slot
 * replies -- so the kit's own transport and planner run exactly as they do
 * against the real thing. Items are "signed" by `demoSigner` (JSON, no key).
 *
 * The wallet starts with 12 PUSD on L2 and no gas anywhere but 100 welcome
 * writes on L1's node, so a top-up on L3 has to fuel L2's node, move
 * L2 -> L1 -> L3 (L3 only takes L1), then deposit.
 */
// Pretend ids: the real federation's come from the site's config, never from code.
export const L1 = 'SIM1'.padEnd(43, '1');
export const L2 = 'SIM2'.padEnd(43, '2');
export const L3 = 'SIM3'.padEnd(43, '3');
export const ROOT = 'SIMROOT'.padEnd(43, '0');
const HOST: Record<string, string> = { [L1]: 'l1.sim', [L2]: 'l2.sim', [L3]: 'l3.sim' };
const LEDGER_OF: Record<string, string> = Object.fromEntries(Object.entries(HOST).map(([id, h]) => [h, id]));
const DESK: Record<string, string> = { [L1]: 'D'.repeat(42) + '1', [L2]: 'D'.repeat(42) + '2', [L3]: 'D'.repeat(42) + '3' };
export const NODES = Object.fromEntries(Object.entries(HOST).map(([id, h]) => [id, `https://${h}`])) as Record<string, string>;
export const GAS_NODE = NODES[L3];
export const LEDGERS = [{ name: 'L1', id: L1, node: NODES[L1] }, { name: 'L2', id: L2, node: NODES[L2] }, { name: 'L3', id: L3, node: NODES[L3] }];
const ACCEPTS: Record<string, string[]> = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const ROOT_MS = 6_000;
const CREDIT_MS = 4_000;
const DESK_MS = 7_000;
const WRITE = 50;
const P = 1_000_000n;

type Row = { id: string; account: string; destination: string; quantity: string; status?: string; at: number };
const held: Record<string, bigint> = { [L1]: 0n, [L2]: 12n * P, [L3]: 0n };
const moves: Record<string, Row[]> = { [L1]: [], [L2]: [], [L3]: [] };
const receipts: Array<{ key: string; status: string; creditId?: string }> = [];
const credit: Record<string, number> = { [L1]: 0, [L2]: 0, [L3]: 0 };
/** High-water protocol state: each destination's applied mark per source. */
const applied: Record<string, Record<string, number>> = { [L1]: {}, [L2]: {}, [L3]: {} };
/** 'answers': the root settles and the destination keeps a window. 'highwater': peers credit immediately and publish `applied`. */
let peerMode: 'answers' | 'highwater' = 'answers';
export const setPeerMode = (mode: 'answers' | 'highwater') => { peerMode = mode; };
/** Gas per node (keyed by its ledger): balance and deposited in atoms, welcome writes left. */
const gas: Record<string, { balance: number; deposited: number; welcome: number }> = {
  [L1]: { balance: 0, deposited: 0, welcome: 100 }, [L2]: { balance: 0, deposited: 0, welcome: 0 }, [L3]: { balance: 0, deposited: 0, welcome: 0 },
};
const replies = new Map<string, unknown>();
let seq = 0;
let creditSeq = 0;
let slot = 0;
let who = '';

export const setAddress = (address: string | null) => { who = address ?? ''; };

/** Signs nothing: the item as JSON, which the pretend nodes read back. */
export const demoSigner = () => ({
  async signDataItem(item: { target?: string; tags?: Array<{ name: string; value: string }> }) {
    await new Promise((r) => setTimeout(r, 700));
    return new TextEncoder().encode(JSON.stringify(item)).buffer as ArrayBuffer;
  },
});

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } });
const body = (v: unknown) => json({ 'ao-result': 'body', body: JSON.stringify(v) });

function prices(ledger: string) {
  return { desk: DESK[ledger], prices: {
    classes: { write: WRITE, read: 0 }, 'min-share': 50000, 'pay-order': [ledger], processes: {},
    tokens: { [ledger]: { decimals: 6, rate: [1, 1], symbol: 'PUSD' } }, welcome: { writes: 100 },
    free: [{ action: 'Transfer', process: ledger, recipient: DESK[ledger] }],
  } };
}

/** One write on `ledger`'s node: free when listed, else welcome first, then balance; false when it cannot be paid. */
function charge(ledger: string, free: boolean) {
  if (free) return true;
  const g = gas[ledger];
  if (g.welcome > 0) { g.welcome -= 1; return true; }
  if (g.balance >= WRITE) { g.balance -= WRITE; return true; }
  return false;
}

function schedule(nodeLedger: string, pid: string, item: { tags?: Array<{ name: string; value: string }> }): Response {
  const tag = (n: string) => item.tags?.find((t) => t.name === n)?.value;
  const action = tag('Action');
  const free = action === 'Transfer' && tag('Recipient') === DESK[nodeLedger];
  if (!charge(nodeLedger, free)) return json({ price: WRITE, balance: gas[nodeLedger].balance }, 402, { price: String(WRITE), balance: String(gas[nodeLedger].balance) });
  const n = ++slot;
  let reply: unknown = { error: 'Unknown action' };
  if (action === 'Ledger-Move' && pid in held) {
    const to = tag('Destination')!;
    const q = BigInt(tag('Quantity')!);
    if (held[pid] < q) reply = { error: `Insufficient balance: you hold ${held[pid]}` };
    else if (peerMode === 'highwater' && !ACCEPTS[to]?.includes(pid)) {
      // No answers: a source knows its peers and refuses an illegal move on the spot.
      reply = { error: `Not a peer of ${to.slice(0, 6)}` };
    } else if (peerMode === 'highwater') {
      // Trusted peers credit immediately: no root settle, no window. The destination applies
      // in order and publishes its mark; the source re-sends anything above it until passed.
      held[pid] -= q;
      const id = String(++seq);
      moves[pid].unshift({ id, account: who, destination: to, quantity: q.toString(), at: Date.now() });
      setTimeout(() => { held[to] += q; applied[to][pid] = Number(id); }, CREDIT_MS);
      reply = { Action: 'Ledger-Move-Success', MoveId: id };
    } else {
      held[pid] -= q;
      const id = String(++seq);
      const row: Row = { id, account: who, destination: to, quantity: q.toString(), status: 'pending', at: Date.now() };
      moves[pid].unshift(row);
      setTimeout(() => {
        const ok = ACCEPTS[to]?.includes(pid);
        const creditId = ok ? String(++creditSeq) : undefined;
        row.status = ok ? 'accepted' : 'rejected';
        receipts.unshift({ key: `${pid}|${id}`, status: row.status, creditId });
        if (!ok) { held[pid] += q; return; }
        setTimeout(() => { held[to] += q; credit[to] = Number(creditId); }, CREDIT_MS);
      }, ROOT_MS);
      reply = { Action: 'Ledger-Move-Success', MoveId: id };
    }
  } else if (action === 'Transfer' && pid in held) {
    const q = BigInt(tag('Quantity')!);
    if (held[pid] < q) reply = { error: 'Insufficient balance' };
    else {
      held[pid] -= q;
      if (tag('Recipient') === DESK[pid]) setTimeout(() => { gas[pid].balance += Number(q); gas[pid].deposited += Number(q); }, DESK_MS);
      reply = { Action: 'Debit-Notice', Quantity: q.toString() };
    }
  }
  replies.set(`${pid}/${n}`, reply);
  return new Response('', { status: 200, headers: { slot: String(n) } });
}

function answer(url: URL, init?: RequestInit): Response {
  const nodeLedger = LEDGER_OF[url.host];
  if (url.pathname.startsWith('/~gas-ledger@1.0/')) {
    const path = url.pathname.slice('/~gas-ledger@1.0/'.length);
    if (path === 'prices') return json(prices(nodeLedger));
    if (path === 'account') {
      const g = gas[nodeLedger];
      return json({ account: url.searchParams.get('account'), mode: 'enforce',
        balances: { [nodeLedger]: { balance: g.balance, deposited: g.deposited, credited: 0, matched: 0 } },
        welcome: { granted: 100, left: g.welcome }, 'grants-received': [], today: { writes: 0, spent: 0 }, chain: { held: 0, mode: 'shadow' } });
    }
    return new Response('', { status: 404 });
  }
  const sched = /^\/([A-Za-z0-9_-]{43})~process@1\.0\/schedule$/.exec(url.pathname);
  if (sched && init?.method === 'POST') {
    const item = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
    return schedule(nodeLedger, sched[1], item);
  }
  const computed = /^\/([A-Za-z0-9_-]{43})~process@1\.0\/compute&slot=(\d+)\/results\/output\/data$/.exec(url.pathname);
  if (computed) {
    const r = replies.get(`${computed[1]}/${computed[2]}`);
    return r === undefined ? new Response('', { status: 404 }) : json(r);
  }
  const m = /^\/([A-Za-z0-9_-]{43})~process@1\.0\/now\/(.+)$/.exec(url.pathname);
  if (!m) return new Response('', { status: 404 });
  const [, pid, key] = m;
  if (pid === ROOT) {
    if (key === 'bridgeinfo') return body({ ledgers: Object.fromEntries(Object.entries(ACCEPTS).map(([id, a]) => [id, { accepts: a, status: 'active' }])) });
    if (key === 'ledgermoves') return body(receipts);
    return new Response('', { status: 404 });
  }
  if (!(pid in held)) return new Response('', { status: 404 });
  if (key.startsWith('balances')) return body({ [who]: held[pid].toString() });
  if (key === 'lanemoves') return body(moves[pid]);
  if (key === 'laneinfo') {
    return body(peerMode === 'highwater'
      ? { applied: applied[pid], root: ROOT }
      : { moveCredit: { floor: credit[pid], above: [] }, root: ROOT });
  }
  return new Response('', { status: 404 });
}

const real = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host.endsWith('.sim')) {
    await new Promise((r) => setTimeout(r, 120));
    return answer(url, init);
  }
  return real(input, init);
};
