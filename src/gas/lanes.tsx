/**
 * The gas planner in the wallet: PUSD on every ledger, and one flow that
 * gets gas funded on a node from wherever the wallet holds it -- a move (two
 * through L1 where it must), fuel for a source node that cannot pay for its
 * own move, the deposit, the desk's credit. The rules are
 * `client/lanes.mjs` (`nextGasStep`); the reads and writes are `../lanes`
 * (`createLanes`); this file polls, signs and shows them.
 *
 * One flow per wallet, saved, and re-planned from what is published on every
 * read, so a reload picks it up and a stalled step is planned around. It only
 * asks the wallet to sign while the gas dialog is open.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { GAS_CHANGED_EVENT, isGasRequired } from './client/gas.mjs';
import { formatUnits } from './client/gas-view.mjs';
import {
  STALL_MS, adoptMoves, freeWrite, inFlight, markApplied, markDone, needLine, needOf, nextGasStep, routeMove,
  type Accepts, type FlowState, type GasGoal, type GasStep, type NeedOffer, type PeerProtocol, type PublishedMove,
} from './client/lanes.mjs';
import { createLanes, type LaneState, type Ledger, type Signer } from '../lanes';
import { classify, messageOf } from '../errors';

export type { Ledger } from '../lanes';

export interface LanesConfig {
  /** Every ledger of the gas token a wallet may hold. */
  ledgers: Ledger[];
  /** The root whose `bridgeinfo` says which ledger takes moves from which. Absent: every ledger takes every other. */
  root?: { id: string; node: string };
  /** How peered ledgers settle (see `LanesOptions.peer`). Default 'auto': each destination tells by what it publishes. */
  peer?: PeerProtocol;
  /** Signs every write; default the connected AO wallet. */
  signer?: () => Signer | null;
}

/** A flow: what one click asked for, and what it has sent so far. */
export interface Flow {
  goal: GasGoal & { amount: string }; state: FlowState; for?: string[]; at: number;
  /** Goals still to run after this one (funding several nodes), in order. */
  queue?: Array<GasGoal & { amount: string }>;
}

export interface Lanes {
  config: LanesConfig;
  /** Atoms per ledger id; null where unreadable, absent while unread. */
  held: Record<string, bigint | null>;
  accepts: Accepts | null;
  /** This wallet's moves as published (read while watching or a flow runs). */
  moves: PublishedMove[];
  /** Gas per node as last read (while watching or a flow runs). */
  gas: LaneState['gas'];
  flow: Flow | null;
  step: GasStep | null;
  signing: boolean;
  /** Why the flow stopped; it waits for retry() or dismiss(). */
  error: string;
  /** The flow just finished: a gas top-up, or a move. */
  done: 'gas' | 'move' | null;
  /** What a flow for `goal` would do first, from what is read now. */
  preview(goal: GasGoal): GasStep | null;
  start(goal: GasGoal, forWallets?: string[]): void;
  /** Run `goals` one after another as one flow (fundNodes' goals). */
  startAll(goals: GasGoal[], forWallets?: string[]): void;
  /** Move `quantity` (default everything) from `from` to `to`; false when it cannot start (yet). */
  moveAll(from: string, to: string, quantity?: bigint): boolean;
  retry(): void;
  dismiss(): void;
  ledger(id: string): Ledger | undefined;
}

const IDLE_MS = 30_000;
const WATCH_MS = 5_000;
const DONE_MS = 6_000;
const EMPTY: LaneState = { held: {}, accepts: null, moves: [], gas: {}, info: {} };

const keyOf = (address: string) => `pwk:gas-flow:${address}`;
function loadFlow(address: string | null): Flow | null {
  if (!address) return null;
  try {
    const raw = window.localStorage.getItem(keyOf(address));
    const flow = raw ? JSON.parse(raw) as Flow : null;
    return flow?.goal && flow.state ? flow : null;
  } catch { return null; }
}
function saveFlow(address: string, flow: Flow | null) {
  try {
    if (flow) window.localStorage.setItem(keyOf(address), JSON.stringify(flow));
    else window.localStorage.removeItem(keyOf(address));
  } catch { /* private mode: the flow lives as long as the page */ }
}

/**
 * The wallet's lanes and its flow. `nodes`: gas nodes to read besides every
 * ledger's (the site's). `watch` (the dialog is open) reads often and lets
 * the flow sign; `deposit` is the site's own deposit, if it sends one.
 */
export function useLanes({ config, address, nodes, watch, deposit, noWelcome = {}, onRefused }: {
  config: LanesConfig | undefined; address: string | null; nodes: string[]; watch: boolean;
  deposit?: (node: string, amount: bigint, forWallets?: string[]) => Promise<unknown>;
  /** Nodes that refused this wallet a write: a welcome they have not granted is not counted there. */
  noWelcome?: Record<string, unknown>;
  onRefused?(node: string): void;
}): Lanes | null {
  // A config written inline is a new object every render: key it by what it names.
  const signer = useRef(config?.signer);
  signer.current = config?.signer;
  const configKey = config ? JSON.stringify({ ledgers: config.ledgers, root: config.root ?? null, peer: config.peer ?? 'auto' }) : '';
  const api = useMemo(() => (config ? createLanes({ ...config, signer: () => signer.current?.() ?? null }) : null), [configKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [state, setState] = useState<LaneState>(EMPTY);
  const [flow, setFlowState] = useState<Flow | null>(null);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<'gas' | 'move' | null>(null);
  const live = useRef(0);
  const nodeKey = nodes.join('|');
  const depositNode = flow?.goal.deposit?.node;

  const setFlow = useCallback((next: Flow | null) => {
    setFlowState(next);
    if (address) saveFlow(address, next);
  }, [address]);

  useEffect(() => { setFlowState(loadFlow(address)); setState(EMPTY); setError(''); setDone(null); }, [address]);
  const gas = useMemo(() => Object.fromEntries(Object.entries(state.gas)
    .map(([n, v]) => [n, v && noWelcome[n] ? { ...v, noWelcome: true } : v])), [state.gas, noWelcome]);

  const busy = Boolean(flow) || watch;
  const load = useCallback(async () => {
    if (!api || !address) return;
    const ticket = ++live.current;
    if (busy) {
      const next = await api.state(address, [...nodes, ...(depositNode ? [depositNode] : [])]);
      if (ticket === live.current) setState(next);
    } else {
      const [held, accepts] = await Promise.all([api.balances(address), api.accepts()]);
      if (ticket === live.current) setState((prev) => ({ ...prev, held, accepts }));
    }
  }, [api, address, busy, nodeKey, depositNode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!api || !address) return undefined;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, busy ? WATCH_MS : IDLE_MS);
    const again = () => { void load(); };
    window.addEventListener(GAS_CHANGED_EVENT, again);
    return () => { window.clearInterval(timer); window.removeEventListener(GAS_CHANGED_EVENT, again); };
  }, [api, address, busy, load]);

  const ledgers = useMemo(() => config?.ledgers ?? [], [configKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const via = useMemo(() => (config?.root ? [config.root] : []), [configKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const plan = useCallback((goal: GasGoal, sent: FlowState = {}) => nextGasStep({ goal, ledgers, via, flow: sent, ...state, gas }), [ledgers, via, state, gas]);
  const step = useMemo(() => (flow ? plan(flow.goal, flow.state) : null), [flow, plan]);

  // A hop the ledgers show credited stays done in the flow once it leaves their
  // windows (under the high-water protocol the destination's applied mark is
  // the receipt); one sent without an id (its reply timed out) keeps the id
  // its ledger now publishes for it.
  useEffect(() => {
    if (!flow) return;
    const next = markApplied(markDone(adoptMoves(flow.state, state.moves), state.moves), state.info, config?.peer);
    if (next !== flow.state) setFlow({ ...flow, state: next });
  }, [state.moves, state.info]); // eslint-disable-line react-hooks/exhaustive-deps

  // A sent move still without an id: re-read its slot; a refusal there means
  // nothing moved, so the entry is dropped and the flow stops with the reason.
  useEffect(() => {
    if (!api || !flow?.state.sent?.some((s) => s.id === undefined)) return undefined;
    let stale = false;
    void (async () => {
      try {
        const r = await api.resolve(flow.state);
        if (stale) return;
        if (r.flow !== flow.state) setFlow({ ...flow, state: r.flow });
        if (r.refused) setError(r.refused.reason);
      } catch { /* read again on the next poll */ }
    })();
    return () => { stale = true; };
  }, [api, flow, state.moves]); // eslint-disable-line react-hooks/exhaustive-deps

  // Done: the next queued goal, or say so for a moment, then forget the flow.
  useEffect(() => {
    if (step?.kind !== 'done') return undefined;
    const [next, ...rest] = flow?.queue ?? [];
    if (next) {
      setFlow({ goal: next, queue: rest, state: {}, for: flow?.for, at: Date.now() });
      window.dispatchEvent(new Event(GAS_CHANGED_EVENT));
      return undefined;
    }
    setDone(flow?.goal.deposit ? 'gas' : 'move');
    setFlow(null);
    window.dispatchEvent(new Event(GAS_CHANGED_EVENT));
    const t = window.setTimeout(() => setDone(null), DONE_MS);
    return () => window.clearTimeout(t);
  }, [step?.kind, setFlow]);

  // Sign what is planned, only while watched and not stopped by an error.
  const running = useRef(false);
  useEffect(() => {
    if (!api || !address || !flow || !step || !watch || error || running.current) return;
    if (step.kind !== 'move' && step.kind !== 'fuel' && step.kind !== 'deposit') return;
    running.current = true;
    setSigning(true);
    (async () => {
      try {
        const sent = await api.run(step, { address, flow: flow.state, deposit, forWallets: flow.for });
        setFlow({ ...flow, state: sent });
        window.dispatchEvent(new Event(GAS_CHANGED_EVENT));
      } catch (err) {
        // A node that refuses the first write it was expected to sponsor: re-plan without its welcome
        // (fuel it first). A second refusal there stops the flow.
        const node = 'node' in step ? step.node : null;
        if (isGasRequired(err) && node && !noWelcome[node]) {
          onRefused?.(node);
          return;
        }
        setError(classify(err) === 'rejected' ? 'Request declined.' : messageOf(err));
      } finally {
        running.current = false;
        setSigning(false);
      }
    })();
  }, [api, address, flow, step, watch, error, deposit, setFlow, noWelcome]);

  if (!config || !address) return null;
  const fixed = (goal: GasGoal) => ({ ...goal, amount: BigInt(goal.amount).toString() });
  const start = (goal: GasGoal, forWallets?: string[], first: FlowState = {}, queue: GasGoal[] = []) => {
    setError(''); setDone(null);
    setFlow({ goal: fixed(goal), queue: queue.map(fixed), state: first, for: forWallets, at: Date.now() });
  };
  return {
    config, held: state.held, accepts: state.accepts, moves: state.moves, gas, flow, step, signing, error, done, start,
    startAll: (goals, forWallets) => { if (goals.length) start(goals[0], forWallets, {}, goals.slice(1)); },
    preview: (goal) => (state.accepts ? plan(goal) : null),
    moveAll: (from, to, quantity) => {
      const atoms = quantity ?? state.held[from];
      if (flow || !atoms || atoms <= 0n || (state.held[from] ?? 0n) < atoms || !state.accepts) return false;
      // A move follows its own hops, not a balance on `to` that anything else can fill.
      const route = routeMove({ from, to, quantity: atoms, accepts: state.accepts, lanes: [...ledgers, ...via] });
      if (!route) return false;
      start({ ledger: to, amount: atoms, deposit: null, move: { from, all: quantity === undefined } }, undefined,
        { route: route.map((h) => ({ from: h.from, to: h.to, quantity: h.quantity.toString() })) });
      return true;
    },
    retry: () => { setError(''); void load(); },
    dismiss: () => { setError(''); setFlow(null); },
    ledger: (id) => ledgers.find((l) => l.id === id),
  };
}

const hostOf = (node: string) => { try { return new URL(node).host; } catch { return node; } };
/** An amount as the wallet is asked to sign it: at least two decimals, every one that is not zero ("25.00 PUSD", "0.004 PUSD"). */
export function money(q: bigint | string, decimals: number, symbol: string) {
  const [whole, frac = ''] = formatUnits(BigInt(q), decimals, decimals).split('.');
  return `${whole}.${frac.padEnd(2, '0')} ${symbol}`;
}
type Tone = 'good' | 'warn' | 'bad' | undefined;

/** What the gas row says while a flow runs, or null. */
export function flowLabel(lanes: Lanes | null): { text: string; tone?: 'warn' | 'bad' } | null {
  if (!lanes) return null;
  if (lanes.error) return { text: 'Stopped', tone: 'bad' };
  if (lanes.done) return { text: lanes.done === 'gas' ? 'Credited' : 'Moved' };
  const s = lanes.step;
  if (!s) return null;
  if (s.kind === 'failed' || s.kind === 'short') return { text: 'Stopped', tone: 'bad' };
  if (s.kind === 'move' || s.kind === 'fuel' || s.kind === 'deposit') return { text: lanes.signing ? 'Sign in wallet' : 'Ready', tone: 'warn' };
  if (s.kind === 'wait') return { text: s.stage === 'gas' ? 'Waiting for credit' : 'Moving PUSD', tone: 'warn' };
  return null;
}

/** This wallet's lane moves on their way to `to` that the running flow did not send. */
export function incoming(lanes: Lanes | null, to: string | null): PublishedMove[] {
  if (!lanes || !to) return [];
  const mine = new Set((lanes.flow?.state.sent ?? []).map((m) => `${m.from}|${m.id}`));
  return inFlight(lanes.moves).filter((m) => m.to === to && !mine.has(`${m.from}|${m.id}`));
}

const STAGE = { root: 'Waiting for the root', credit: 'Waiting for credit', done: 'Done', rejected: 'Refused' } as const;

/** The flow: one line per message it sent, and one for what comes next. */
export function FlowSteps({ lanes, decimals, symbol }: { lanes: Lanes; decimals: number; symbol: string }) {
  const { flow, step } = lanes;
  if (!flow) return lanes.done ? <div className="pwk-gas-done" role="status"><span>{lanes.done === 'gas' ? 'Gas credited' : `${symbol} moved`}</span></div> : null;
  const name = (id: string) => lanes.ledger(id)?.name ?? `${id.slice(0, 6)}…`;
  const amount = (q: bigint | string) => money(q, decimals, symbol);
  const moveLabel = (from: string, to: string, q: bigint | string) => `Move ${amount(q)} ${name(from)} → ${name(to)}`;
  const gasLabel = (node: string, q?: bigint | string) => `Gas ${q === undefined ? '' : `${amount(q)} `}on ${hostOf(node)}`;
  const waitingOn = (node: string) => step?.kind === 'wait' && step.stage === 'gas' && step.node === node ? step : null;
  const rows: Array<{ key: string; label: string; state: string; tone: Tone }> = [];
  for (const m of flow.state.sent ?? []) {
    const stage = m.done ? 'done' : lanes.moves.find((p) => p.from === m.from && p.id === m.id)?.stage ?? 'root';
    const slow = (stage === 'root' || stage === 'credit') && Date.now() - Number(m.at) > STALL_MS;
    rows.push({ key: `m${m.from}${m.id ?? `s${m.slot}`}`, label: moveLabel(m.from, m.to, m.quantity),
      state: slow ? `${STAGE[stage]} · slow` : STAGE[stage], tone: stage === 'done' ? 'good' : stage === 'rejected' ? 'bad' : 'warn' });
  }
  for (const node of Object.keys(flow.state.fuel ?? {})) {
    const w = waitingOn(node);
    rows.push({ key: `f${node}`, label: gasLabel(node, flow.state.fuel?.[node]?.amount),
      state: w ? (w.stalled ? 'Waiting for credit · slow' : 'Waiting for credit') : 'Done', tone: w ? 'warn' : 'good' });
  }
  if (flow.state.deposit && flow.goal.deposit) {
    const w = waitingOn(flow.goal.deposit.node);
    rows.push({ key: 'd', label: gasLabel(flow.goal.deposit.node, flow.goal.amount), state: w?.stalled ? 'Waiting for credit · slow' : 'Waiting for credit', tone: 'warn' });
  }
  const queued = (flow.queue ?? []).flatMap((g, i) => (g.deposit
    ? [{ key: `q${i}`, label: gasLabel(g.deposit.node, g.amount), state: 'Next' }] : []));
  const act = lanes.signing ? 'Sign in wallet' : lanes.error ? 'Stopped' : 'Ready';
  const actTone: Tone = lanes.error ? 'bad' : 'warn';
  let next: { label: string; state: string; tone: Tone } | null = null;
  // What the signature costs on its node: a desk deposit the price table lists free, else one action.
  const cost = (node: string, ledger: string) => {
    const prices = lanes.gas[node]?.prices;
    return prices && freeWrite(prices, { process: ledger, action: 'Transfer', recipient: prices.desk ?? null }) ? 'free' : '1 action';
  };
  if (step?.kind === 'move') next = { label: `${moveLabel(step.from, step.to, step.quantity)} · 1 action on ${hostOf(step.node)}`, state: act, tone: actTone };
  else if (step?.kind === 'fuel') next = { label: `${gasLabel(step.node, step.amount)} · ${cost(step.node, step.ledger)}`, state: act, tone: actTone };
  else if (step?.kind === 'deposit') next = { label: `${gasLabel(step.node, step.amount)} · ${cost(step.node, step.ledger)}`, state: act, tone: actTone };
  else if (step?.kind === 'wait' && (step.stage === 'root' || step.stage === 'credit') && !rows.length) {
    next = { label: `${symbol} on its way`, state: STAGE[step.stage], tone: 'warn' };
  } else if (step?.kind === 'short') {
    next = { label: symbol, state: step.reason === 'nothing' ? 'None to move' : step.reason === 'unpayable' ? 'Not payable' : 'Not enough', tone: 'bad' };
  }
  return (
    <div className="pwk-gas-flow" role="status" aria-live="polite">
      {rows.map((r) => (
        <div className="pwk-gas-row" key={r.key}><span>{r.label}</span><strong data-tone={r.tone}>{r.state}</strong></div>
      ))}
      {next && <div className="pwk-gas-row"><span>{next.label}</span><strong data-tone={next.tone}>{next.state}</strong></div>}
      {queued.map((r) => <div className="pwk-gas-row" key={r.key}><span>{r.label}</span><strong>{r.state}</strong></div>)}
      {lanes.error && (
        <div className="pwk-failure" role="alert"><span>{lanes.error}</span>
          <button type="button" className="pwk-link" onClick={lanes.retry}>Retry</button>
          <button type="button" className="pwk-link" onClick={lanes.dismiss}>Cancel</button></div>
      )}
      {(step?.kind === 'failed' || step?.kind === 'short') && !lanes.error && (
        <div className="pwk-failure" role="alert"><span>{step.kind === 'failed' ? 'The root refused the move.' : 'Stopped.'}</span>
          <button type="button" className="pwk-link" onClick={lanes.dismiss}>Close</button></div>
      )}
    </div>
  );
}

/** The wallet's lanes as `<WalletKit gas>` reads them, for hooks like `useNeed`. Provided by `Gas`. */
export const LanesContext = createContext<Lanes | null>(null);
export const useLanesContext = () => useContext(LanesContext);

/** What `useNeed` answers, from published state as last read. */
export interface UseNeed {
  /** null while the balances or the registry are unread. */
  ok: boolean | null;
  have: bigint | null;
  /** What is missing on `at`; 0n when covered. */
  short: bigint | null;
  /** The offer as one sentence ("You have 2 PUSD on L1 — move 1.50 to L3"), or what is missing; empty while unread or covered. */
  text: string;
  offer: NeedOffer | null;
  /** Start the offered move; its progress shows in the gas dialog's flow (`FlowSteps`). false when it cannot start (yet). */
  run(): boolean;
  /** A flow is already running (run() will refuse a second one). */
  running: boolean;
}

/**
 * Does the connected wallet have `amount` of the gas token on ledger `at`?
 * Derived from the lanes `<WalletKit gas={{ lanes }}>` already reads —
 * published balances and the root's registry, never stage state — and
 * re-answered as they re-read. `run()` starts the offered move through the
 * kit's own flow, so the gas dialog shows every step and a reload resumes it.
 */
export function useNeed({ at, amount, asset }: {
  at: string | null; amount: bigint | string | number | null;
  asset?: { symbol?: string; decimals?: number };
}): UseNeed {
  const lanes = useLanesContext();
  const idle: UseNeed = { ok: null, have: null, short: null, text: '', offer: null, run: () => false, running: false };
  if (!lanes || !at || amount === null || amount === undefined) return idle;
  const { held, accepts, config } = lanes;
  if (!accepts || held[at] === undefined) return { ...idle, running: Boolean(lanes.flow) };
  const unheld = config.root && (held[config.root.id] === null || held[config.root.id] === undefined) ? [config.root.id] : [];
  const need = needOf({ held, at, amount: BigInt(amount), accepts, unheld });
  const name = (id: string) => lanes.ledger(id)?.name ?? (config.root && id === config.root.id ? 'the root' : `${id.slice(0, 6)}…`);
  const text = needLine(need, { held, name, decimals: asset?.decimals ?? 6, symbol: asset?.symbol ?? 'PUSD' });
  const offer = need.ok ? null : need.offer;
  return {
    ok: need.ok, have: need.have, short: need.ok ? 0n : need.short, text, offer,
    run: () => (offer ? lanes.moveAll(offer.from, at, offer.quantity) : false),
    running: Boolean(lanes.flow),
  };
}

/** The wallet's PUSD on every ledger, with a move to `to` from each other one. */
export function LanesCard({ lanes, to, decimals, symbol }: { lanes: Lanes; to: string | null; decimals: number; symbol: string }) {
  const coming = incoming(lanes, to);
  return (
    <section className="pwk-gas-card pwk-gas-lanes">
      <h3>{symbol}</h3>
      {lanes.config.ledgers.map((l) => {
        const atoms = lanes.held[l.id];
        const here = l.id === to;
        // Never offer a move the registry does not accept (nothing leaves L3): the button only shows with a legal route.
        const legal = Boolean(to && atoms && atoms > 0n && lanes.accepts
          && routeMove({ from: l.id, to: to!, quantity: atoms, accepts: lanes.accepts, lanes: [...lanes.config.ledgers, ...(lanes.config.root ? [lanes.config.root] : [])] }));
        const can = Boolean(!here && legal && !lanes.flow);
        return (
          <div className="pwk-gas-row" key={l.id}>
            <span>{l.name}{here ? ' · gas' : ''}</span>
            <strong className="pwk-mono">
              {atoms === undefined ? '…' : atoms === null ? '—' : formatUnits(atoms, decimals, 2)}
              {can && <button type="button" className="pwk-link pwk-gas-move" onClick={() => to && lanes.moveAll(l.id, to)}>Move here</button>}
            </strong>
          </div>
        );
      })}
      {coming.map((m) => (
        <div className="pwk-gas-row" key={`${m.from}|${m.id}`}>
          <span>Move {money(m.quantity, decimals, symbol)} {lanes.ledger(m.from)?.name ?? 'Ledger'} → {lanes.ledger(m.to)?.name ?? 'here'}</span>
          <strong data-tone="warn">{STAGE[m.stage]}</strong>
        </div>
      ))}
      <FlowSteps lanes={lanes} decimals={decimals} symbol={symbol} />
    </section>
  );
}
