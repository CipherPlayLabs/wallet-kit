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

import { gasActions, gasMinShare, inToken, writePrice } from './gas.mjs';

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

/**
 * `{ [to]: [from, ...] }`: which ledgers each ledger takes moves from, from
 * the root's `bridgeinfo`. Only a ledger the root marks `active` takes
 * anything; one with no status is not assumed to.
 */
export function acceptsOf(bridgeinfo) {
  const ledgers = bridgeinfo?.ledgers;
  if (!ledgers || typeof ledgers !== 'object') return null;
  return Object.fromEntries(Object.entries(ledgers).map(([id, row]) => [id,
    row?.status === 'active' && Array.isArray(row?.accepts) ? row.accepts.filter((x) => typeof x === 'string') : []]));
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
 *
 * Only a credit id the destination's watermark covers is 'done': an accepted
 * receipt whose destination could not be read is still 'credit'. A move the
 * source has already trimmed is read from the root's receipt (it keeps more);
 * one whose receipt has left the root's window while the source still shows
 * it settled reads 'done'.
 */
export function movesOf({ address, moves = {}, root = [], info = {} }) {
  const receipts = list(root).filter((r) => r && typeof r.key === 'string');
  const byKey = new Map(receipts.map((r) => [r.key, r]));
  const out = [];
  const seen = new Set();
  const stageOf = (receipt, to) => {
    if (receipt.status === 'rejected') return 'rejected';
    if (receipt.status !== 'accepted') return 'root';
    const credit = Number(receipt.creditId);
    const mark = info[to]?.moveCredit;
    return Number.isFinite(credit) && covered(mark, credit) ? 'done' : 'credit';
  };
  for (const [from, rows] of Object.entries(moves)) {
    for (const row of list(rows)) {
      if (!row || row.account !== address || typeof row.id !== 'string' || !ADDRESS.test(String(row.destination))) continue;
      seen.add(`${from}|${row.id}`);
      const base = { from, to: row.destination, quantity: BigInt(String(row.quantity ?? '0')), id: row.id, at: Number(row.at ?? 0) };
      if (row.status === 'pending') { out.push({ ...base, stage: 'root' }); continue; }
      if (row.status === 'rejected') { out.push({ ...base, stage: 'rejected' }); continue; }
      const receipt = byKey.get(`${from}|${row.id}`);
      out.push({ ...base, stage: receipt ? stageOf(receipt, row.destination) : 'done' });
    }
  }
  for (const r of receipts) {
    if (r.account !== address || seen.has(r.key) || !ADDRESS.test(String(r.source)) || !ADDRESS.test(String(r.destination))) continue;
    const id = String(r.moveId ?? r.key.split('|')[1] ?? '');
    if (!id) continue;
    out.push({ from: r.source, to: r.destination, quantity: BigInt(String(r.quantity ?? '0')), id,
      at: Number(r.at ?? 0) < 1e12 ? Number(r.at ?? 0) * 1000 : Number(r.at), stage: stageOf(r, r.destination) });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** `flow` with every sent move the ledgers now show credited marked `done`, so it stays done once out of every window. */
export function markDone(flow, moves) {
  const sent = list(flow?.sent);
  if (!sent.some((s) => !s.done && list(moves).some((m) => m.from === s.from && m.id === s.id && m.stage === 'done'))) return flow;
  return { ...flow, sent: sent.map((s) => (s.done || !list(moves).some((m) => m.from === s.from && m.id === s.id && m.stage === 'done') ? s : { ...s, done: true })) };
}

/**
 * `flow` with every sent move recorded before its reply was read (it has no
 * MoveId) matched to the move its ledger now publishes: same source,
 * destination and quantity, no older than the signing (less clock slack
 * between the browser and the scheduler), and not claimed by another sent
 * entry. The newest such move is adopted, so a retry keeps following a move
 * whose reply never came instead of signing it again.
 */
export function adoptMoves(flow, moves) {
  const sent = list(flow?.sent);
  if (!sent.some((s) => s.id === undefined)) return flow;
  const claimed = new Set(sent.filter((s) => s.id !== undefined).map((s) => `${s.from}|${s.id}`));
  let changed = false;
  const next = sent.map((s) => {
    if (s.id !== undefined) return s;
    const m = list(moves).find((x) => x.from === s.from && x.to === s.to
      && String(x.quantity) === String(s.quantity)
      && Number(x.at) + UNPUBLISHED_MS >= Number(s.at)
      && !claimed.has(`${x.from}|${x.id}`));
    if (!m) return s;
    claimed.add(`${m.from}|${m.id}`);
    changed = true;
    return { ...s, id: m.id };
  });
  return changed ? { ...flow, sent: next } : flow;
}

/** Moves still on their way: locked on the source, or accepted and not yet credited. */
export const inFlight = (moves) => list(moves).filter((m) => m.stage === 'root' || m.stage === 'credit');

/** What a gas account has been paid in `token`, credits from others included: grows when a deposit lands. */
export function paidIn(account, token) {
  const row = account?.balances?.[token];
  const n = (v) => { const t = String(v ?? '0'); return /^\d+$/.test(t) ? BigInt(t) : 0n; };
  return n(row?.deposited) + n(row?.credited);
}

/** How long a sent move may stay unpublished on its source before it counts as lost. */
export const UNPUBLISHED_MS = 2 * 60_000;
/** A credit (a deposit at a desk) waited on longer than this is stalled: plan around it where another way exists. */
export const STALL_MS = 5 * 60_000;
/** Writes' worth a source node is fuelled with when it cannot pay for its move (never under the desk's min-share). */
export const FUEL_WRITES = 20;

/** The price table names this write free (a deposit to the node's own desk is). */
export function freeWrite(prices, { process, action, recipient = null }) {
  return list(prices?.free).some((f) => f && f.process === process && f.action === action
    && (f.recipient === undefined || f.recipient === null || f.recipient === recipient));
}

/**
 * Whether the wallet can pay for `writes` writes of `action` to `process` on a
 * node, from its gas there (`{ prices, account }`; null where the node charges
 * nothing). Welcome writes and grants count. undefined while unread.
 */
export function canWrite(view, { process, action, recipient = null, writes = 1 }) {
  if (view === undefined) return undefined;
  if (!view || !view.prices || !view.account || view.account.mode !== 'enforce') return true;
  if (freeWrite(view.prices, { process, action, recipient })) return true;
  const actions = gasActions(view.account, view.prices, { process, pending: !view.noWelcome });
  return !actions || actions.total >= writes;
}

/** A source node's fuel: FUEL_WRITES writes, never less than the desk's min-share, in `token`'s units. */
export function fuelAmount(prices, token) {
  const price = writePrice(prices, {}) ?? 0;
  const writes = BigInt(inToken(prices, token, price * FUEL_WRITES) ?? 0);
  const floor = BigInt(gasMinShare(prices, token) ?? '1');
  return writes > floor ? writes : floor;
}

const big = (v) => (v === null || v === undefined ? null : BigInt(v));

/**
 * The gas planner: the one next step that gets `goal.amount` of the token
 * onto ledger `goal.ledger`, then (with `goal.deposit`) pays it to that
 * node's gas desk and waits for the desk to credit it. Called again after
 * every step and every read, so it re-plans from what is published: a step
 * that stalls is planned around, and a reload starts where things stand.
 *
 *   goal    { ledger, amount, deposit: { node } | null, prefer?: ledger id }, or
 *           { ledger, amount, deposit: null, move: { from, all? } } for a move of
 *           `amount` from `from` that follows its own hops (`flow.route`);
 *           `all`: whatever `from` holds up to `amount`, less any fuel its node needs
 *   ledgers [{ id, node }]: every ledger of the token, on the node that runs it
 *   held    atoms per ledger id (undefined unread, null unreadable)
 *   accepts the root's graph (acceptsOf)
 *   gas     per node: { prices, account }, null where it charges nothing, undefined unread
 *   moves   this wallet's moves as published (movesOf)
 *   flow    what this flow already sent: { route?: [{ from, to, quantity }],
 *           sent: [{ from, to, quantity, id?, at, slot?, done? }] (hop i of a
 *           route is sent[i]; no `id` when the reply timed out — the move is
 *           scheduled at `slot` and is waited on, never resent),
 *           fuel: { [node]: { paid, at } }, deposit: { paid, at } | null }
 *
 * Returns one of
 *   { kind: 'move', from, to, quantity, node, via }   sign a Ledger-Move on `from`'s node
 *   { kind: 'fuel', node, ledger, amount }            deposit gas on a source node first, from that ledger
 *   { kind: 'deposit', node, ledger, amount }         the deposit the goal asked for
 *   { kind: 'wait', stage: 'root' | 'credit', move }  a move of this wallet is on its way
 *   { kind: 'wait', stage: 'gas', node, stalled }     a deposit was paid; the desk has not credited it
 *   { kind: 'wait', stage: 'read' }                   something needed is not read yet
 *   { kind: 'failed', move }                          the root refused a move this flow sent (refunded)
 *   { kind: 'short', reason: 'nothing' | 'insufficient' | 'unpayable', node? }
 *   { kind: 'done' }
 *
 * Every write it plans is payable when planned: a move only from a node where
 * the wallet can pay for it (else that node is fuelled from the same ledger
 * first, by its desk's free deposit), and a source must hold the move AND the
 * fuel. A route's later hops are paid the same way: what leaves the source
 * also carries the fuel their nodes will take (a route whose later node could
 * pay for nothing is not used), and on an explicit move a later hop's node
 * takes its fuel out of what passes through. Nothing moves while another move
 * of this wallet is on its way, so nothing leaves a ledger before it has
 * arrived there.
 */
export function nextGasStep({
  goal, ledgers, held = {}, accepts = null, gas = {}, moves = [], flow = {},
  now = Date.now(), stallMs = STALL_MS, moveWrites = 1,
}) {
  const T = goal.ledger;
  const amount = BigInt(goal.amount);
  const target = goal.deposit?.node ?? null;
  const nodeOf = (id) => ledgers.find((l) => l.id === id)?.node;
  // A sent move whose reply was never read carries no MoveId until the ledger
  // publishes it: adopt those first, so they match like any other.
  const sent = list(adoptMoves(flow, moves).sent);

  // Fuel for source ledger `S`'s node when the wallet cannot pay for its move
  // there: a step, a wait, 'stalled', or null when that node cannot be fuelled from `S`.
  const fuelFor = (S, node, view, need) => {
    const fuel = flow.fuel?.[node];
    if (fuel && !(view?.account && paidIn(view.account, S) > BigInt(fuel.paid))) {
      return now - Number(fuel.at) <= stallMs ? { kind: 'wait', stage: 'gas', node, stalled: false } : 'stalled';
    }
    if (view?.prices?.['pay-order']?.[0] !== S) return null;
    if (!canWrite(view, { process: S, action: 'Transfer', recipient: view.prices.desk ?? null })) return null;
    const fuelAtoms = fuelAmount(view.prices, S);
    if (held[S] === null || held[S] === undefined || big(held[S]) < need + fuelAtoms) return null;
    return { kind: 'fuel', node, ledger: S, amount: fuelAtoms };
  };

  // A move of a given quantity follows ITS OWN hops (flow.route), each sent
  // once the one before it is credited: nothing that lands on the
  // destination meanwhile can end it early and strand the rest on the way.
  if (goal.move) {
    const route = list(flow.route);
    const of = route.length;
    if (!of) return { kind: 'wait', stage: 'read' };
    for (let hop = 0; hop < of; hop += 1) {
      const h = route[hop];
      const s = sent[hop];
      if (!s) {
        const node = nodeOf(h.from);
        const view = gas[node];
        if (held[h.from] === undefined) return { kind: 'wait', stage: 'read' };
        const have = held[h.from] === null ? null : big(held[h.from]);
        // Hop 1 carries the quantity asked (with `all`, whatever the source holds, up to it, less any
        // fuel); every later hop carries what the hop before it actually sent, less any fuel its own
        // node took out of it on arrival.
        const asked = hop === 0 ? BigInt(h.quantity) : BigInt(sent[hop - 1].quantity);
        const taken = hop > 0 ? BigInt(flow.fuel?.[node]?.amount ?? '0') : 0n;
        const q = hop === 0 && goal.move.all && have !== null && have < asked ? have
          : taken > 0n && taken < asked ? asked - taken : asked;
        const ok = canWrite(view, { process: h.from, action: 'Ledger-Move', writes: moveWrites });
        if (ok === undefined) return { kind: 'wait', stage: 'read' };
        if (q <= 0n || (have !== null && have < q)) return { kind: 'short', reason: 'insufficient', hop, of };
        if (ok) return { kind: 'move', from: h.from, to: h.to, quantity: q, node, via: of > 1, hop, of };
        // A hop whose node cannot pay takes its fuel out of what passes through: an arrival that could
        // not pay for its own next move used to strand here.
        const fuelable = hop > 0 || Boolean(goal.move.all);
        const spare = fuelable && view?.prices && have !== null ? have - fuelAmount(view.prices, h.from) : q;
        const f = spare > 0n ? fuelFor(h.from, node, view, spare < q ? spare : q) : null;
        if (f === 'stalled') return { kind: 'wait', stage: 'gas', node, stalled: true, hop, of };
        return f ? { ...f, hop, of } : { kind: 'short', reason: 'unpayable', node, hop, of };
      }
      if (s.done) continue;
      const m = list(moves).find((x) => x.from === s.from && x.id === s.id);
      if (m?.stage === 'rejected') return { kind: 'failed', move: s, hop, of };
      if (m?.stage === 'done') continue;
      // Not credited, or not seen: never assumed done. One with no MoveId is
      // scheduled but unconfirmed, so it stays at the root however old it is:
      // it may still publish on a backlogged node, and it must never be resent.
      return { kind: 'wait', stage: m?.stage ?? (s.id === undefined || now - Number(s.at) < UNPUBLISHED_MS ? 'root' : 'credit'), move: m ?? s, hop, of };
    }
    return { kind: 'done' };
  }

  // The deposit is paid: done once the desk credits it, and nothing else to plan.
  if (target && flow.deposit) {
    const view = gas[target];
    const token = view?.prices?.['pay-order']?.[0] ?? T;
    if (view?.account && paidIn(view.account, token) > BigInt(flow.deposit.paid)) return { kind: 'done' };
    return { kind: 'wait', stage: 'gas', node: target, stalled: now - Number(flow.deposit.at) > stallMs };
  }

  const refused = sent.find((s) => list(moves).some((m) => m.from === s.from && m.id === s.id && m.stage === 'rejected'));
  if (refused) return { kind: 'failed', move: refused };
  const moving = inFlight(moves).filter((m) => nodeOf(m.to))[0]
    ?? sent.find((s) => !s.done && !list(moves).some((m) => m.from === s.from && m.id === s.id)
      && (s.id === undefined || now - Number(s.at) < UNPUBLISHED_MS));
  if (moving) return { kind: 'wait', stage: moving.stage ?? 'root', move: moving };

  if (!accepts || ledgers.some((l) => held[l.id] === undefined) || held[T] === null) return { kind: 'wait', stage: 'read' };
  const have = big(held[T]);

  if (have >= amount) {
    if (!target) return { kind: 'done' };
    const view = gas[target];
    const ok = canWrite(view, { process: T, action: 'Transfer', recipient: view?.prices?.desk ?? null });
    if (ok === undefined) return { kind: 'wait', stage: 'read' };
    return ok ? { kind: 'deposit', node: target, ledger: T, amount } : { kind: 'short', reason: 'unpayable', node: target };
  }

  const need = amount - have;
  const direct = (id) => (accepts[T] ?? []).includes(id);
  const sources = ledgers.map((l) => l.id)
    .filter((id) => id !== T && held[id] !== null && big(held[id]) >= need)
    .sort((a, b) => (a === goal.prefer ? -1 : b === goal.prefer ? 1 : 0)
      || Number(direct(b)) - Number(direct(a))
      || (big(held[b]) > big(held[a]) ? 1 : big(held[b]) < big(held[a]) ? -1 : 0));
  let stalled = null;
  let unread = false;
  for (const S of sources) {
    const route = routeMove({ from: S, to: T, quantity: need, accepts, lanes: ledgers });
    if (!route) continue;
    // Each hop is signed where the money will then be, so what leaves S must
    // also carry the fuel the later hops' nodes will take: an arrival that
    // cannot pay for its own next move is stranded (where a two-hop top-up
    // used to stop).
    let laterFuel = 0n;
    let blocked = false;
    for (const h of route.slice(1)) {
      const vView = gas[nodeOf(h.from)];
      const can = canWrite(vView, { process: h.from, action: 'Ledger-Move', writes: moveWrites });
      if (can === undefined) { unread = true; blocked = true; break; }
      if (can) continue;
      const payable = vView?.prices?.['pay-order']?.[0] === h.from
        && canWrite(vView, { process: h.from, action: 'Transfer', recipient: vView.prices.desk ?? null });
      if (!payable) { blocked = true; break; }
      laterFuel += fuelAmount(vView.prices, h.from);
    }
    if (blocked) continue;
    const carry = need + laterFuel;
    if (big(held[S]) < carry) continue;
    const node = nodeOf(S);
    const view = gas[node];
    const ok = canWrite(view, { process: S, action: 'Ledger-Move', writes: moveWrites });
    if (ok === undefined) { unread = true; continue; }
    if (ok) return { kind: 'move', from: S, to: route[0].to, quantity: carry, node, via: route.length > 1 };
    // This node cannot pay for the move: fuel it from the same ledger (its desk's deposit is free).
    const f = fuelFor(S, node, view, carry);
    if (f === 'stalled') { stalled = node; continue; }
    if (f) return f;
  }
  if (stalled) return { kind: 'wait', stage: 'gas', node: stalled, stalled: true };
  if (unread) return { kind: 'wait', stage: 'read' };
  const elsewhere = ledgers.reduce((sum, l) => (l.id === T || !held[l.id] ? sum : sum + big(held[l.id])), 0n);
  return { kind: 'short', reason: elsewhere > 0n ? 'insufficient' : 'nothing' };
}

/** The writes one session of a site's declared actions takes on a node (`{ Action: writes }`), or null when none are declared. */
export function sessionWrites(actions) {
  const n = Object.values(actions ?? {}).reduce((sum, w) => sum + Math.max(0, Math.trunc(Number(w) || 0)), 0);
  return n > 0 ? n : null;
}

/**
 * Funding every node a site writes to. `nodes`: [{ node, want }] where `want`
 * is the writes the wallet should have there (one session); `gas` per node as
 * nextGasStep takes it. A node is short when it charges and the wallet has
 * fewer than `want` writes left there. Each short node gets one goal: deposit
 * `amount` on it, in its own gas ledger. `first` (the node that refused a
 * write) goes first, then the emptiest. `covered`: the wallet's token on
 * every ledger adds up to every deposit (fuel for a source node aside, which
 * the planner finds per step). `total` is what it holds, `need` what they take.
 */
export function fundNodes({ nodes, gas = {}, held = {}, amount, first = null }) {
  const a = BigInt(amount);
  const short = [];
  for (const { node, want } of list(nodes)) {
    const view = gas[node];
    if (!view?.prices || !view.account || view.account.mode !== 'enforce') continue;
    const ledger = view.prices['pay-order']?.[0];
    if (!ledger) continue;
    const left = gasActions(view.account, view.prices, { pending: !view.noWelcome })?.total ?? 0;
    if (left < Math.max(1, Number(want) || 0)) short.push({ node, ledger, left });
  }
  short.sort((x, y) => (x.node === first ? -1 : y.node === first ? 1 : x.left - y.left));
  const total = Object.values(held).reduce((sum, v) => (typeof v === 'bigint' ? sum + v : sum), 0n);
  const need = a * BigInt(short.length);
  return {
    goals: short.map((s) => ({ ledger: s.ledger, amount: a, deposit: { node: s.node } })),
    short: short.map((s) => s.node), need, total, covered: short.length > 0 && total >= need,
  };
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
