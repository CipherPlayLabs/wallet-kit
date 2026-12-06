/**
 * A pretend PUSD federation for the lanes demo: three ledgers on three
 * "nodes", a root that settles moves after a few seconds, and a gas desk that
 * credits a deposit a few seconds after it is paid. Served by intercepting
 * fetch for the `.sim` hosts, in the shapes the live nodes publish, so the kit
 * reads it exactly as it reads the real thing. Nothing is signed.
 */
export const L1 = 'UF5rrQhCR-xRAsHDlCqYzCFAW5t9G0JIUkNNsR0ngVU';
export const L2 = 'vQyd-HyY0pIEGwunnebgRA0lDWeZYtHaMDdKeV5VNro';
export const L3 = 'VBK2xRZgmG3UXWimvljkjL6OJJ3iCr7dBRzTLC6vyuU';
export const ROOT = 'ADMVpQCVrPTdN7oc0WsO31ZwRmBZlRqNp7GClkIvmZY';
const DESK = 'JAOSiQcS9v7GPqbxe0VwHxwBHp9LxZ2pKkbRQ9ZklXg';
export const NODES = { [L1]: 'https://l1.sim', [L2]: 'https://l2.sim', [L3]: 'https://l3.sim' } as Record<string, string>;
export const GAS_NODE = NODES[L3];
export const LEDGERS = [{ name: 'L1', id: L1, node: NODES[L1] }, { name: 'L2', id: L2, node: NODES[L2] }, { name: 'L3', id: L3, node: NODES[L3] }];
const ACCEPTS: Record<string, string[]> = { [L1]: [L2], [L2]: [L1], [L3]: [L1] };
const ROOT_MS = 6_000;
const CREDIT_MS = 4_000;
const DESK_MS = 8_000;
const P = 1_000_000n;

type Row = { id: string; account: string; destination: string; quantity: string; status: string; at: number };
const held: Record<string, bigint> = { [L1]: 0n, [L2]: 12n * P, [L3]: 0n };
const moves: Record<string, Row[]> = { [L1]: [], [L2]: [], [L3]: [] };
const receipts: Array<{ key: string; account: string; source: string; destination: string; quantity: string; status: string; creditId?: string; at: number }> = [];
const credit: Record<string, number> = { [L1]: 0, [L2]: 0, [L3]: 0 };
let seq = 0;
let creditSeq = 0;
const gas = { balance: 0, deposited: 0, credited: 0, spent: 0 };
let who = '';

export const setAddress = (address: string | null) => { who = address ?? ''; };

/** `Ledger-Move` as the source ledger answers it; the root and the destination follow on their own. */
export async function move(from: string, to: string, quantity: bigint) {
  await new Promise((r) => setTimeout(r, 900));
  if (held[from] < quantity) return { error: `Insufficient balance: you hold ${held[from]}` };
  held[from] -= quantity;
  const id = String(++seq);
  const row: Row = { id, account: who, destination: to, quantity: quantity.toString(), status: 'pending', at: Date.now() };
  moves[from].unshift(row);
  setTimeout(() => {
    const ok = ACCEPTS[to]?.includes(from);
    const creditId = ok ? String(++creditSeq) : undefined;
    row.status = ok ? 'accepted' : 'rejected';
    receipts.unshift({ key: `${from}|${id}`, account: who, source: from, destination: to, quantity: row.quantity, status: row.status, creditId, at: Date.now() });
    if (!ok) { held[from] += quantity; return; }
    setTimeout(() => { held[to] += quantity; credit[to] = Number(creditId); }, CREDIT_MS);
  }, ROOT_MS);
  return { Action: 'Ledger-Move-Success', MoveId: id };
}

/** A gas deposit: the Transfer lands at once, the desk credits it later. */
export async function deposit(_node: string, amount: bigint) {
  await new Promise((r) => setTimeout(r, 900));
  if (held[L3] < amount) return { error: 'Insufficient balance' };
  held[L3] -= amount;
  setTimeout(() => { gas.balance += Number(amount); gas.deposited += Number(amount); }, DESK_MS);
  return { Action: 'Debit-Notice' };
}

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
const body = (v: unknown) => json({ 'ao-result': 'body', body: JSON.stringify(v) });

function answer(url: URL): Response {
  if (url.pathname.startsWith('/~gas-ledger@1.0/')) {
    if (url.host !== 'l3.sim') return new Response('', { status: 404 });
    const path = url.pathname.slice('/~gas-ledger@1.0/'.length);
    if (path === 'prices') {
      return json({ desk: DESK, prices: { classes: { write: 50, read: 0 }, 'min-share': 50000, 'pay-order': [L3], processes: {},
        tokens: { [L3]: { decimals: 6, rate: [1, 1], symbol: 'PUSD' } }, welcome: { writes: 100 } } });
    }
    if (path === 'account') {
      return json({ account: url.searchParams.get('account'), mode: 'enforce', balances: { [L3]: { ...gas, matched: 0 } },
        welcome: { granted: 100, left: 0 }, 'grants-received': [], today: { writes: 100, spent: 0 }, chain: { held: 0, mode: 'shadow' } });
    }
    return new Response('', { status: 404 });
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
  if (key === 'laneinfo') return body({ moveCredit: { floor: credit[pid], above: [] }, root: ROOT });
  return new Response('', { status: 404 });
}

const real = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host.endsWith('.sim')) {
    await new Promise((r) => setTimeout(r, 120));
    return answer(url);
  }
  return real(input, init);
};
