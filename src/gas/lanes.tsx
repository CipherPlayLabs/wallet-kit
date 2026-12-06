/**
 * PUSD on every ledger, and the one flow that brings it to the ledger this
 * node's gas is paid in: a `Ledger-Move` (two, through a ledger both ends
 * accept, when the destination does not take the source), then the gas
 * deposit once the credit lands, then the desk crediting it. The rules are
 * `client/lanes.mjs`'s; this file reads, signs and shows them.
 *
 * A flow is saved per wallet and ledger, and every stage is read back from
 * what the ledgers and the root publish, so a reload picks it up where it
 * was. It only signs while the gas dialog is open: nothing pops up unasked.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GAS_CHANGED_EVENT, readGasAccount } from './client/gas.mjs';
import { formatUnits } from './client/gas-view.mjs';
import {
  acceptsOf, flowStep, inFlight, moveIdOf, movesOf, paidIn, readPublished, routeMove,
  type Accepts, type Flow, type FlowHop, type FlowStep, type PublishedMove,
} from './client/lanes.mjs';
import { readHeldAtoms } from './client/token-placement.mjs';
import { classify, messageOf } from '../errors';

/** One ledger of the pay token, on the node that runs it. */
export interface Ledger { name: string; id: string; node: string }

export interface LanesConfig {
  /** Every ledger of the gas token a wallet may hold. */
  ledgers: Ledger[];
  /** The root whose `bridgeinfo` says which ledger takes moves from which. Absent: every ledger takes every other. */
  root?: { id: string; node: string };
  /**
   * Sign and send a `Ledger-Move` of `quantity` to ledger `to`, to ledger
   * `from` on its node (`ledgerMoveTags`), and resolve to its reply: the
   * ledger's `MoveId`, or its `error`.
   */
  move(from: Ledger, to: string, quantity: bigint): Promise<unknown>;
}

export interface Lanes {
  config: LanesConfig;
  /** Atoms per ledger id; null while unread or unreadable. */
  held: Record<string, bigint | null>;
  accepts: Accepts | null;
  /** This wallet's moves as published, newest first (read while watching). */
  moves: PublishedMove[];
  flow: Flow | null;
  step: FlowStep | null;
  /** A wallet prompt is open for the flow's next message. */
  signing: boolean;
  /** Why the flow stopped; it waits for retry() or dismiss(). */
  error: string;
  /** The flow just finished. */
  done: boolean;
  start(flow: Omit<Flow, 'at'>): void;
  /** Start moving `quantity` (default: everything) on `from` to `to`; false when there is no route (yet) or not enough. */
  moveAll(from: string, to: string, quantity?: bigint): boolean;
  retry(): void;
  dismiss(): void;
  ledger(id: string): Ledger | undefined;
}

const IDLE_MS = 30_000;
const WATCH_MS = 5_000;
const DONE_MS = 6_000;

const keyOf = (address: string, to: string) => `pwk:gas-flow:${address}:${to}`;

function loadFlow(address: string | null, to: string | null): Flow | null {
  if (!address || !to) return null;
  try {
    const raw = window.localStorage.getItem(keyOf(address, to));
    return raw ? JSON.parse(raw) as Flow : null;
  } catch { return null; }
}

function saveFlow(address: string, to: string, flow: Flow | null) {
  try {
    if (flow) window.localStorage.setItem(keyOf(address, to), JSON.stringify(flow));
    else window.localStorage.removeItem(keyOf(address, to));
  } catch { /* private mode: the flow lives as long as the page */ }
}

/** With no root named, every ledger takes every other. */
const everyone = (ledgers: Ledger[]): Accepts =>
  Object.fromEntries(ledgers.map((l) => [l.id, ledgers.filter((o) => o.id !== l.id).map((o) => o.id)]));

async function readHeld(ledger: Ledger, address: string): Promise<bigint | null> {
  try {
    const { atoms } = await readHeldAtoms('probe', (key) => readPublished(ledger.node, ledger.id, key), address);
    return atoms === null ? null : BigInt(atoms);
  } catch { return null; }
}

/**
 * The wallet's PUSD on every ledger, and the flow to `to` (the ledger gas is
 * paid in on `node`). `watch` (the dialog is open) reads often, reads the
 * moves, and lets the flow sign.
 */
export function useLanes({ config, address, node, to, watch, deposit }: {
  config: LanesConfig | undefined; address: string | null; node: string; to: string | null; watch: boolean;
  deposit(node: string, amount: bigint, forWallets?: string[]): Promise<unknown>;
}): Lanes | null {
  const [held, setHeld] = useState<Record<string, bigint | null>>({});
  const [accepts, setAccepts] = useState<Accepts | null>(null);
  const [moves, setMoves] = useState<PublishedMove[]>([]);
  const [account, setAccount] = useState<unknown>(null);
  const [flow, setFlowState] = useState<Flow | null>(null);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [readAt, setReadAt] = useState(0);
  const ledgers = config?.ledgers ?? [];
  const live = useRef(0);

  const setFlow = useCallback((next: Flow | null) => {
    setFlowState(next);
    if (address && to) saveFlow(address, to, next);
  }, [address, to]);

  useEffect(() => {
    setFlowState(loadFlow(address, to));
    setHeld({}); setMoves([]); setError(''); setDone(false);
  }, [address, to]);

  const busy = Boolean(flow) || watch;
  const known = useRef<Accepts | null>(null);
  const load = useCallback(async () => {
    if (!config || !address) return;
    const ticket = ++live.current;
    const all = config.ledgers;
    const readAccepts = async () => (config.root
      ? acceptsOf(await readPublished(config.root.node, config.root.id, 'bridgeinfo').catch(() => null))
      : everyone(all));
    const [balances, graph, watched] = await Promise.all([
      Promise.all(all.map(async (l) => [l.id, await readHeld(l, address)] as const)),
      busy || !known.current ? readAccepts() : known.current,
      busy ? Promise.all([
        Promise.all(all.map(async (l) => [l.id, await readPublished(l.node, l.id, 'lanemoves').catch(() => null)] as const)),
        config.root ? readPublished(config.root.node, config.root.id, 'ledgermoves').catch(() => null) : [],
        Promise.all(all.map(async (l) => [l.id,
          await readPublished(l.node, l.id, 'laneinfo').catch(() => null) as { moveCredit?: { floor: number; above: number[] } } | null] as const)),
        to ? readGasAccount(node, address).catch(() => null) : null,
      ]) : null,
    ]);
    if (ticket !== live.current) return;
    if (graph) known.current = graph;
    setHeld(Object.fromEntries(balances));
    setAccepts(known.current);
    if (watched) {
      const [rows, root, info, gas] = watched;
      setMoves(movesOf({ address, moves: Object.fromEntries(rows), root: root ?? [], info: Object.fromEntries(info) }));
      setAccount(gas);
    }
    setReadAt(Date.now());
  }, [config, address, busy, node, to]);

  useEffect(() => {
    if (!config || !address) return undefined;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, busy ? WATCH_MS : IDLE_MS);
    const again = () => { void load(); };
    window.addEventListener(GAS_CHANGED_EVENT, again);
    return () => { window.clearInterval(timer); window.removeEventListener(GAS_CHANGED_EVENT, again); };
  }, [config, address, busy, load]);

  const step = useMemo<FlowStep | null>(() => (flow ? flowStep(flow, {
    moves, account, token: to,
    held: Object.fromEntries(Object.entries(held).map(([k, v]) => [k, v ?? 0n])),
  }) : null), [flow, moves, account, to, held, readAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Done: say so for a moment, then forget the flow.
  useEffect(() => {
    if (step?.kind !== 'done') return undefined;
    setDone(true);
    setFlow(null);
    window.dispatchEvent(new Event(GAS_CHANGED_EVENT));
    const t = window.setTimeout(() => setDone(false), DONE_MS);
    return () => window.clearTimeout(t);
  }, [step?.kind, setFlow]);

  // Sign the next message, only while watched and not stopped by an error.
  const running = useRef(false);
  useEffect(() => {
    if (!config || !address || !flow || !step || !watch || error || running.current) return;
    if (step.kind !== 'move' && step.kind !== 'deposit') return;
    running.current = true;
    setSigning(true);
    (async () => {
      try {
        if (step.kind === 'move') {
          const hop = flow.hops[step.hop];
          const from = config.ledgers.find((l) => l.id === hop.from);
          if (!from) throw new Error(`No ledger ${hop.from}`);
          const id = moveIdOf(await config.move(from, hop.to, BigInt(hop.quantity)));
          setFlow({ ...flow, hops: flow.hops.map((h, i) => (i === step.hop ? { ...h, id, at: Date.now() } : h)) });
        } else {
          const before = paidIn(await readGasAccount(node, address), to!);
          const reply = await deposit(node, BigInt(flow.deposit!), flow.for?.length ? flow.for : undefined);
          if (reply && typeof reply === 'object' && 'error' in reply && (reply as { error?: unknown }).error) {
            throw new Error(String((reply as { error?: unknown }).error));
          }
          setFlow({ ...flow, paid: before.toString() });
        }
        window.dispatchEvent(new Event(GAS_CHANGED_EVENT));
      } catch (err) {
        setError(classify(err) === 'rejected' ? 'Request declined.' : messageOf(err));
      } finally {
        running.current = false;
        setSigning(false);
      }
    })();
  }, [config, address, flow, step, watch, error, node, to, deposit, setFlow]);

  if (!config || !address) return null;
  const start = (next: Omit<Flow, 'at'>) => { setError(''); setDone(false); setFlow({ ...next, at: Date.now() }); };
  const lanes: Lanes = {
    config, held, accepts, moves, flow, step, signing, error, done, start,
    moveAll: (from, dest, quantity) => {
      const atoms = quantity ?? held[from];
      if (flow || !atoms || atoms <= 0n || (held[from] ?? 0n) < atoms) return false;
      const hops = routeHops(lanes, from, dest, atoms);
      if (hops) start({ to: dest, hops, deposit: null });
      return Boolean(hops);
    },
    retry: () => { setError(''); void load(); },
    dismiss: () => { setError(''); setFlow(null); },
    ledger: (id) => ledgers.find((l) => l.id === id),
  };
  return lanes;
}

const elapsed = (at?: number) => {
  if (!at) return '';
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

/** What the gas row says while a flow runs, or null. */
export function flowLabel(lanes: Lanes | null): { text: string; tone?: 'warn' | 'bad' } | null {
  if (!lanes) return null;
  if (lanes.error) return { text: 'Move stopped', tone: 'bad' };
  if (lanes.done) return { text: 'Credited' };
  const s = lanes.step;
  if (!s) return null;
  if (s.kind === 'failed') return { text: 'Move refused', tone: 'bad' };
  if (s.kind === 'move' || s.kind === 'deposit') return { text: lanes.signing ? 'Sign in wallet' : 'Continue', tone: 'warn' };
  if (s.kind === 'wait') return { text: s.stage === 'gas' ? 'Waiting for credit' : 'Moving PUSD', tone: 'warn' };
  return null;
}

/** This wallet's moves on their way to `to` that no flow here started. */
export function incoming(lanes: Lanes | null, to: string | null): PublishedMove[] {
  if (!lanes || !to) return [];
  const mine = new Set((lanes.flow?.hops ?? []).map((h) => `${h.from}|${h.id}`));
  return inFlight(lanes.moves).filter((m) => m.to === to && !mine.has(`${m.from}|${m.id}`));
}

const STAGE = { root: 'Waiting for the root', credit: 'Waiting for credit' } as const;

/** The flow, one line per message, each with where it stands. */
export function FlowSteps({ lanes, decimals, symbol }: { lanes: Lanes; decimals: number; symbol: string }) {
  const { flow, step } = lanes;
  if (!flow) {
    return lanes.done ? <div className="pwk-gas-done" role="status"><span>Gas credited</span></div> : null;
  }
  const name = (id: string) => lanes.ledger(id)?.name ?? `${id.slice(0, 6)}…`;
  const amount = (q: string) => `${formatUnits(BigInt(q), decimals, 2)} ${symbol}`;
  const at = step?.kind === 'move' || step?.kind === 'failed' || (step?.kind === 'wait' && step.stage !== 'gas') ? step.hop : null;
  const hopState = (i: number) => {
    const hop = flow.hops[i];
    if (at === null || i < at) return { text: 'Done', tone: 'good' as const };
    if (i > at) return { text: 'Next', tone: undefined };
    if (step?.kind === 'failed') return { text: `Refused, back on ${name(hop.from)}`, tone: 'bad' as const };
    if (step?.kind === 'move') return { text: lanes.signing ? 'Sign in wallet' : lanes.error ? 'Stopped' : 'Ready', tone: lanes.error ? 'bad' as const : 'warn' as const };
    if (step?.kind === 'wait' && step.stage !== 'gas') return { text: `${STAGE[step.stage]} · ${elapsed(hop.at)}`, tone: 'warn' as const };
    return { text: '…', tone: undefined };
  };
  const depositState = () => {
    if (!step || at !== null) return { text: 'Next', tone: undefined };
    if (step.kind === 'deposit') return { text: lanes.signing ? 'Sign in wallet' : lanes.error ? 'Stopped' : 'Ready', tone: lanes.error ? 'bad' as const : 'warn' as const };
    if (step.kind === 'wait') return { text: 'Waiting for credit', tone: 'warn' as const };
    return { text: 'Done', tone: 'good' as const };
  };
  const dep = depositState();
  return (
    <div className="pwk-gas-flow" role="status" aria-live="polite">
      {flow.hops.map((hop, i) => {
        const s = hopState(i);
        return (
          <div className="pwk-gas-row" key={i}>
            <span>{name(hop.from)} → {name(hop.to)} · {amount(hop.quantity)}</span>
            <strong data-tone={s.tone}>{s.text}</strong>
          </div>
        );
      })}
      {flow.deposit && (
        <div className="pwk-gas-row">
          <span>Gas deposit · {amount(flow.deposit)}</span>
          <strong data-tone={dep.tone}>{dep.text}</strong>
        </div>
      )}
      {lanes.error && (
        <div className="pwk-failure" role="alert"><span>{lanes.error}</span>
          <button type="button" className="pwk-link" onClick={lanes.retry}>Retry</button>
          <button type="button" className="pwk-link" onClick={lanes.dismiss}>Cancel</button></div>
      )}
      {step?.kind === 'failed' && (
        <div className="pwk-failure" role="alert"><span>The root refused the move.</span>
          <button type="button" className="pwk-link" onClick={lanes.dismiss}>Close</button></div>
      )}
    </div>
  );
}

/** The wallet's PUSD on every ledger, with a move to `to` from each other one. */
export function LanesCard({ lanes, to, decimals, symbol }: { lanes: Lanes; to: string | null; decimals: number; symbol: string }) {
  const coming = incoming(lanes, to);
  const blocked = Boolean(lanes.flow);
  return (
    <section className="pwk-gas-card pwk-gas-lanes">
      <h3>{symbol}</h3>
      {lanes.config.ledgers.map((l) => {
        const atoms = lanes.held[l.id];
        const here = l.id === to;
        const can = Boolean(!here && to && atoms && atoms > 0n && !blocked);
        const routed = can && to ? routeHops(lanes, l.id, to, atoms!) !== null : false;
        return (
          <div className="pwk-gas-row" key={l.id} data-here={here || undefined}>
            <span>{l.name}{here ? ' · gas' : ''}</span>
            <strong className="pwk-mono">
              {atoms === undefined ? '…' : atoms === null ? '—' : formatUnits(atoms, decimals, 2)}
              {can && (
                <button type="button" className="pwk-link pwk-gas-move" disabled={!routed} onClick={() => to && lanes.moveAll(l.id, to)}>Move here</button>
              )}
            </strong>
          </div>
        );
      })}
      {coming.map((m) => (
        <div className="pwk-gas-row" key={`${m.from}|${m.id}`}>
          <span>{lanes.ledger(m.from)?.name ?? 'Ledger'} → {lanes.ledger(m.to)?.name ?? 'here'} · {formatUnits(m.quantity, decimals, 2)}</span>
          <strong data-tone="warn">{STAGE[m.stage as 'root' | 'credit']}</strong>
        </div>
      ))}
      <FlowSteps lanes={lanes} decimals={decimals} symbol={symbol} />
    </section>
  );
}

/** The hops for a move of `quantity` from `from` to `to`, on the graph read so far; null while it is unread or there is no route. */
export function routeHops(lanes: Lanes, from: string, to: string, quantity: bigint): FlowHop[] | null {
  if (!lanes.accepts) return null;
  const route = routeMove({ from, to, quantity, accepts: lanes.accepts, lanes: lanes.config.ledgers.map((l) => l.id) });
  return route?.map((h) => ({ from: h.from, to: h.to, quantity: h.quantity.toString() })) ?? null;
}
