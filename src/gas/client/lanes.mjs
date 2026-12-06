/**
 * PUSD on several ledgers ("lanes"), and getting it to the one a node's gas is
 * paid in.
 *
 * A hypertoken like PUSD keeps one ledger per node. A wallet may hold it on
 * any of them, but a node's gas desk is paid on exactly one: its price
 * table's `pay-order[0]`. Moving between ledgers is a `Ledger-Move` signed to
 * the ledger that holds the PUSD; the root settles it and credits the
 * destination. A destination only accepts moves from the ledgers the root's
 * `bridgeinfo.ledgers[to].accepts` names (L3 takes only L1), so a move from
 * anywhere else goes through a ledger both ends accept.
 *
 * Transport-free and pure but for `readPublished`, so the rules run under
 * `node --test`. Amounts are BigInt base units.
 */

const ADDRESS = /^[A-Za-z0-9_-]{43}$/;
const HTML = /^\s*(?:<!doctype\s+html|<html|<head|<body)/i;
const cleanNode = (node) => String(node ?? '').trim().replace(/\/+$/, '');

/**
 * A process's published key as a value: the node's `{ ao-result: body }`
 * envelope unwrapped and JSON parsed where it is JSON. null when absent (404,
 * or the node's HTML landing page at 200); a failed request throws.
 */
export async function readPublished(node, pid, key, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`${cleanNode(node)}/${pid}~process@1.0/now/${key}`, { headers: { accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${key}: HTTP ${res.status}`);
  const text = (await res.text()).trim();
  if (!text || HTML.test(text)) return null;
  let value;
  try { value = JSON.parse(text); } catch { return text; }
  if (value && value['ao-result'] === 'body' && 'body' in value) value = value.body;
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}

/** `{ [to]: [from, ...] }`: which ledgers each active ledger takes moves from, from the root's `bridgeinfo`. */
export function acceptsOf(bridgeinfo) {
  const ledgers = bridgeinfo?.ledgers;
  if (!ledgers || typeof ledgers !== 'object') return null;
  return Object.fromEntries(Object.entries(ledgers).map(([id, row]) => [id,
    (row?.status ?? 'active') === 'active' && Array.isArray(row?.accepts) ? row.accepts.filter((x) => typeof x === 'string') : []]));
}

const takes = (accepts, to, from) => (accepts?.[to] ?? []).includes(from);

/**
 * The `Ledger-Move`s that carry `quantity` from `from` to `to`: one when `to`
 * accepts `from`, else two through a ledger in `lanes` that both ends accept.
 * null when no such route exists (or `from` is `to`).
 */
export function routeMove({ from, to, quantity, accepts, lanes }) {
  if (!from || !to || from === to) return null;
  const q = BigInt(quantity);
  if (q <= 0n) return null;
  if (takes(accepts, to, from)) return [{ from, to, quantity: q }];
  const via = (lanes ?? []).map((l) => (typeof l === 'string' ? l : l.id))
    .find((id) => id !== from && id !== to && takes(accepts, to, id) && takes(accepts, id, from));
  return via ? [{ from, to: via, quantity: q }, { from: via, to, quantity: q }] : null;
}

/**
 * Where to bring `need` more onto `to` from: the route from a ledger holding
 * at least `need`, direct before through another ledger, the larger balance
 * first. null when no single ledger can, or `need` is not positive: nothing
 * to move.
 */
export function planMove({ held, to, need, accepts }) {
  const want = BigInt(need);
  if (want <= 0n) return null;
  const lanes = Object.keys(held ?? {});
  const sources = lanes
    .filter((id) => id !== to && BigInt(held[id] ?? 0n) >= want)
    .sort((a, b) => {
      const da = takes(accepts, to, a) ? 0 : 1;
      const db = takes(accepts, to, b) ? 0 : 1;
      if (da !== db) return da - db;
      const ha = BigInt(held[a]); const hb = BigInt(held[b]);
      return ha > hb ? -1 : ha < hb ? 1 : 0;
    });
  for (const from of sources) {
    const hops = routeMove({ from, to, quantity: want, accepts, lanes });
    if (hops) return { from, hops };
  }
  return null;
}

const list = (v) => (Array.isArray(v) ? v : []);
const covered = (mark, credit) => Boolean(mark) && (credit <= Number(mark.floor ?? 0)
  || list(mark.above).map(Number).includes(credit));

/**
 * `address`'s moves as the ledgers and the root publish them, newest first:
 * `{ from, to, quantity, id, at, stage }`, stage being
 *   'root'      locked on the source until the root decides;
 *   'credit'    accepted by the root, not yet credited on the destination;
 *   'done'      credited;
 *   'rejected'  refused by the root and refunded on the source.
 * `moves`: each source ledger's `lanemoves`; `root`: the root's
 * `ledgermoves`; `info`: each destination's `laneinfo` (its `moveCredit`).
 * A move whose receipt has left the root's window and that the source shows
 * as settled reads 'done'.
 */
export function movesOf({ address, moves = {}, root = [], info = {} }) {
  const receipts = new Map(list(root).filter((r) => r && typeof r.key === 'string').map((r) => [r.key, r]));
  const out = [];
  for (const [from, rows] of Object.entries(moves)) {
    for (const row of list(rows)) {
      if (!row || row.account !== address || typeof row.id !== 'string' || !ADDRESS.test(String(row.destination))) continue;
      const base = { from, to: row.destination, quantity: BigInt(String(row.quantity ?? '0')), id: row.id, at: Number(row.at ?? 0) };
      if (row.status === 'pending') { out.push({ ...base, stage: 'root' }); continue; }
      if (row.status === 'rejected') { out.push({ ...base, stage: 'rejected' }); continue; }
      const receipt = receipts.get(`${from}|${row.id}`);
      if (receipt?.status === 'rejected') { out.push({ ...base, stage: 'rejected' }); continue; }
      const credit = Number(receipt?.creditId);
      const mark = info[row.destination]?.moveCredit;
      const stage = receipt?.status === 'accepted' && Number.isFinite(credit) && mark && !covered(mark, credit) ? 'credit' : 'done';
      out.push({ ...base, stage });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Moves still on their way: locked on the source, or accepted and not yet credited. */
export const inFlight = (moves) => list(moves).filter((m) => m.stage === 'root' || m.stage === 'credit');

/** What a gas account has been paid in `token`, credits from others included: grows when a deposit lands. */
export function paidIn(account, token) {
  const row = account?.balances?.[token];
  const n = (v) => { const t = String(v ?? '0'); return /^\d+$/.test(t) ? BigInt(t) : 0n; };
  return n(row?.deposited) + n(row?.credited);
}

/** How long a sent move may stay unpublished on its source before it is looked for by balance. */
export const UNPUBLISHED_MS = 2 * 60_000;

/**
 * The next thing a flow does. A flow is what one click asked for, kept until
 * it is done:
 *
 *   { to, hops: [{ from, to, quantity, id?, at? }], deposit: string | null, paid?: string }
 *
 * `hops` are the `Ledger-Move`s (`id` and `at` once the source returned its MoveId),
 * `deposit` the gas deposit to make on `to` after them, `paid` what the gas
 * account had been paid before the deposit was sent (set once it was). Given
 * the moves as published (`movesOf`), the gas account and the token, returns
 *
 *   { kind: 'move', hop }               sign hop number `hop`
 *   { kind: 'wait', hop, stage }        hop `hop` is 'root' or 'credit'
 *   { kind: 'deposit' }                 sign the deposit
 *   { kind: 'wait', stage: 'gas' }      the deposit was sent; the desk has not credited it
 *   { kind: 'failed', hop, reason }     the root refused a hop (refunded on its source)
 *   { kind: 'done' }
 *
 * A hop is never signed while the one before it is on its way, so nothing is
 * moved out of a ledger before it arrived there.
 */
export function flowStep(flow, { moves = [], held = null, account = null, token = null, now = Date.now() } = {}) {
  const hops = list(flow?.hops);
  for (let i = 0; i < hops.length; i += 1) {
    const hop = hops[i];
    if (!hop.id) return { kind: 'move', hop: i };
    const seen = list(moves).find((m) => m.from === hop.from && m.id === hop.id);
    if (seen?.stage === 'rejected') return { kind: 'failed', hop: i, reason: 'rejected' };
    if (seen?.stage === 'root' || seen?.stage === 'credit') return { kind: 'wait', hop: i, stage: seen.stage };
    if (!seen) {
      // Just sent: the source has not published it yet.
      if (now - Number(hop.at ?? 0) < UNPUBLISHED_MS) return { kind: 'wait', hop: i, stage: 'root' };
      // Out of every window: credited if the destination shows it, else still coming.
      if (held && BigInt(held[hop.to] ?? 0n) < BigInt(hop.quantity)) return { kind: 'wait', hop: i, stage: 'credit' };
    }
  }
  if (!flow?.deposit) return { kind: 'done' };
  if (flow.paid === undefined || flow.paid === null) return { kind: 'deposit' };
  if (account && token && paidIn(account, token) > BigInt(flow.paid)) return { kind: 'done' };
  return { kind: 'wait', stage: 'gas' };
}

/** The MoveId a `Ledger-Move` reply carries, or a thrown reason (the ledger's own words when it refused). */
export function moveIdOf(reply) {
  const r = reply && typeof reply === 'object' ? reply : {};
  const data = typeof r.Data === 'string' && r.Data.trim().startsWith('{') ? (() => { try { return JSON.parse(r.Data); } catch { return {}; } })() : {};
  const error = r.error ?? r.Error ?? data.error;
  if (error) throw new Error(String(error));
  const id = r.MoveId ?? r.moveId ?? data.MoveId;
  if (typeof id !== 'string' && typeof id !== 'number') throw new Error('The ledger did not take the move.');
  return String(id);
}

/** The tags of a `Ledger-Move` of `quantity` to ledger `to`, signed to the ledger it leaves. */
export function ledgerMoveTags({ to, quantity }) {
  if (!ADDRESS.test(String(to ?? ''))) throw new Error(`Not a ledger: ${to}`);
  const q = BigInt(quantity);
  if (q <= 0n) throw new Error('Nothing to move');
  return [
    { name: 'Action', value: 'Ledger-Move' },
    { name: 'Destination', value: to },
    { name: 'Quantity', value: q.toString() },
  ];
}
