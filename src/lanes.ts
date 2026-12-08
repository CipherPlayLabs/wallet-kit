/**
 * @paralith/wallet-kit/lanes -- a token on several ledgers ("lanes"), one per
 * node, and getting it where it has to be. No React.
 *
 *   const lanes = createLanes({ ledgers, root });
 *   await lanes.balances(address)                      // atoms on every ledger
 *   lanes.route(from, to, quantity, await lanes.accepts())  // one hop, or two through L1
 *   await lanes.move({ from, to, quantity })           // ONE Ledger-Move, signed here, sent to `from`'s own node
 *   await lanes.moves(address)                         // every move, with where it stands
 *   await lanes.fund({ address, goal })                // the gas planner, driven to the end
 *   await lanes.fundAll({ address, goals })            // every short node (fundNodes), one after another
 *
 * Writes are signed by the connected AO wallet (`getWallet`) unless a
 * `signer` is given, and scheduled on the node that runs the process --
 * whichever node the site itself is on.
 */
import { getWallet } from './ao-wallet';
import { depositGas, readGasAccount, readGasPrices } from './gas/client/gas.mjs';
import {
  acceptsOf, adoptMoves, ledgerMoveTags, markApplied, markDone, moveIdOf, movesOf, needLine, needOf, nextGasStep, paidIn, readPublished, routeMove,
  type Accepts, type FlowState, type GasGoal, type GasStep, type GasView, type Hop, type LaneInfo, type MoveStage, type Need, type NeedOffer, type PeerProtocol, type PublishedMove, type SentMove,
} from './gas/client/lanes.mjs';
import { ReplyTimeoutError, readReply, sendAndReply, sendSigned } from './gas/client/transport.mjs';
import { readHeldAtoms } from './gas/client/token-placement.mjs';

export * from './gas/client/lanes.mjs';
export { ReplyTimeoutError, readReply, sendAndReply, sendSigned, scheduleSigned, parseReply } from './gas/client/transport.mjs';

/** One ledger of the token, on the node that runs it. */
export interface Ledger { name: string; id: string; node: string }
/** Anything that signs an ANS-104 item as ArConnect does. */
export interface Signer { signDataItem(item: { data: string | Uint8Array; target?: string; tags?: Array<{ name: string; value: string }> }): Promise<ArrayBuffer> }

export interface LanesOptions {
  ledgers: Ledger[];
  /** The root whose `bridgeinfo` says which ledger takes moves from which. Absent: every ledger takes every other. */
  root?: { id: string; node: string };
  /**
   * How peered ledgers settle: 'answers' (the root answers each move and the
   * destination keeps a credit window) or 'highwater' (trusted peers credit
   * immediately; the destination publishes its applied mark and the source
   * re-sends until it is passed). Default 'auto': each destination tells by
   * what it publishes, so a federation can be either or mid-migration.
   */
  peer?: PeerProtocol;
  /** Signs every write; default the connected AO wallet. */
  signer?: () => Signer | null;
  fetch?: typeof fetch;
}

/** Where one hop of `send` stands. */
export interface SendStep {
  hop: number;
  of: number;
  /** signing: the wallet is asked; fuel / gas: the source node is being fuelled and credited; root / credit: on its way; done: credited. */
  stage: 'signing' | 'fuel' | 'gas' | 'root' | 'credit' | 'done';
  move?: SentMove | PublishedMove;
  node?: string;
}

/** Everything `nextGasStep` reads, but the flow. */
export interface LaneState {
  held: Record<string, bigint | null>;
  accepts: Accepts | null;
  moves: PublishedMove[];
  gas: Record<string, GasView | null | undefined>;
  /** Each ledger's `laneinfo` as read: the applied mark under the high-water protocol (`markApplied`). */
  info: LaneInfo;
}

/** What `need` answers: covered, or the shortfall and the one legal move that fills it (with `run` to carry it out). */
export type NeedResult = Need & {
  /** The offer (or the shortfall) as one sentence; empty when covered. */
  text: string;
  /** Drive the offered move to its end (`send`). Only present with an offer. */
  run?: (options?: { onStep?: (step: SendStep) => void; signal?: AbortSignal; signer?: Signer; everyMs?: number }) => Promise<{ hops: SentMove[] }>;
};

const ACCEPTS_MS = 5 * 60_000;
const FUND_MS = 5_000;
const clean = (node: string) => node.trim().replace(/\/+$/, '');
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

export function createLanes(options: LanesOptions) {
  const ledgers = options.ledgers.map((l) => ({ ...l, node: clean(l.node) }));
  const root = options.root ? { ...options.root, node: clean(options.root.node) } : undefined;
  /** Moves may pass through the root where the registry accepts it, but auto top-ups never start there. */
  const via = root ? [{ id: root.id, node: root.node }] : [];
  const peer = options.peer ?? 'auto';
  const f = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const signerOf = (given?: Signer | null) => {
    const s = given ?? options.signer?.() ?? getWallet();
    if (!s) throw new Error('Connect a wallet first.');
    return s as Signer;
  };
  const addressOf = async (given?: string | null) => {
    const who = given ?? await (getWallet()?.getActiveAddress() ?? Promise.resolve(null));
    if (!who) throw new Error('Connect a wallet first.');
    return who;
  };
  const ledger = (id: string) => ledgers.find((l) => l.id === id);
  /** A ledger a move may be signed on: a lane, or the root. */
  const anyLedger = (id: string) => ledger(id) ?? via.find((v) => v.id === id);
  const read = (node: string, pid: string, key: string) => readPublished(node, pid, key, { fetch: f });
  let graph: { at: number; value: Accepts | null } | null = null;

  const api = {
    ledgers,
    ledger,

    /**
     * Atoms `address` (default: the connected wallet) holds on every ledger
     * and on the root, keyed by ledger id: null where one cannot be read.
     * From published state only, never from stage state.
     */
    async balances(address?: string): Promise<Record<string, bigint | null>> {
      const who = await addressOf(address);
      const places = root ? [...ledgers, { id: root.id, node: root.node }] : ledgers;
      return Object.fromEntries(await Promise.all(places.map(async (l) => {
        try {
          const { atoms } = await readHeldAtoms('probe', (key) => read(l.node, l.id, key), who);
          return [l.id, atoms === null ? null : BigInt(atoms)] as const;
        } catch { return [l.id, null] as const; }
      })));
    },

    /** Which ledger takes moves from which (the root's `bridgeinfo`), read at most every few minutes. */
    async accepts(fresh = false): Promise<Accepts | null> {
      if (!root) return Object.fromEntries(ledgers.map((l) => [l.id, ledgers.filter((o) => o.id !== l.id).map((o) => o.id)]));
      if (!fresh && graph && Date.now() - graph.at < ACCEPTS_MS && graph.value) return graph.value;
      const value = acceptsOf(await read(root.node, root.id, 'bridgeinfo').catch(() => null));
      graph = { at: Date.now(), value: value ?? graph?.value ?? null };
      return graph.value;
    },

    /** The Ledger-Moves that carry `quantity` from `from` to `to`: one, or two through a ledger (or the root) both ends accept. */
    route(from: string, to: string, quantity: bigint, accepts: Accepts | null) {
      return accepts ? routeMove({ from, to, quantity, accepts, lanes: [...ledgers, ...via] }) : null;
    },

    /**
     * The legal hops from `from` to `to`, by the root's registry alone: [] when
     * they are the same ledger, one direct hop where the registry accepts it,
     * two through a ledger (or the root) both ends accept, or null — a pair
     * the registry does not connect is never offered.
     */
    async routes(from: string, to: string): Promise<Array<{ from: string; to: string }> | null> {
      if (from === to) return [];
      const hops = routeMove({ from, to, quantity: 1n, accepts: await api.accepts(), lanes: [...ledgers, ...via] });
      return hops ? hops.map((h: Hop) => ({ from: h.from, to: h.to })) : null;
    },

    /** Every ledger's `lanemoves` and `laneinfo` (the root's too: a hop may pass through it), and the root's receipts, in one read. */
    async readMoves(address: string): Promise<{ moves: PublishedMove[]; info: LaneInfo }> {
      const places = [...ledgers, ...via];
      const [rows, receipts, info] = await Promise.all([
        Promise.all(places.map(async (l) => [l.id, await read(l.node, l.id, 'lanemoves').catch(() => null)] as const)),
        root ? read(root.node, root.id, 'ledgermoves').catch(() => null) : [],
        Promise.all(places.map(async (l) => [l.id, await read(l.node, l.id, 'laneinfo').catch(() => null)] as const)),
      ]);
      const laneInfo = Object.fromEntries(info) as LaneInfo;
      return { moves: movesOf({ address, moves: Object.fromEntries(rows), root: receipts ?? [], info: laneInfo, peer }), info: laneInfo };
    },

    /** `address`'s moves as the ledgers and the root publish them, each with its stage. */
    async moves(address: string): Promise<PublishedMove[]> {
      return (await api.readMoves(address)).moves;
    },

    /** Where one move stands, or null when it is not (or no longer) published. */
    async follow(move: { from: string; id: string }, address: string): Promise<MoveStage | null> {
      return (await api.moves(address)).find((m) => m.from === move.from && m.id === move.id)?.stage ?? null;
    },

    /** The wallet's gas on `node`: null where the node charges nothing, undefined when it cannot be read. */
    async gas(node: string, address: string): Promise<GasView | null | undefined> {
      try {
        const [prices, account] = await Promise.all([readGasPrices(node, { fetch: f }), readGasAccount(node, address, { fetch: f })]);
        return prices ? { prices, account } : null;
      } catch { return undefined; }
    },

    /** Everything the planner reads, for `address` (gas on every ledger's node, the root's, and `also`). */
    async state(address: string, also: string[] = []): Promise<LaneState> {
      const nodes = [...new Set([...ledgers.map((l) => clean(l.node)), ...via.map((v) => v.node), ...also.map(clean)])];
      const [held, accepts, read, gas] = await Promise.all([
        api.balances(address), api.accepts(), api.readMoves(address),
        Promise.all(nodes.map(async (n) => [n, await api.gas(n, address)] as const)),
      ]);
      return { held, accepts, moves: read.moves, info: read.info, gas: Object.fromEntries(gas) };
    },

    /**
     * ONE Ledger-Move of `quantity` from ledger `from` to ledger `to`, signed
     * by the wallet and sent to `from`'s own node. Resolves once the ledger has
     * taken it (its MoveId); throws the ledger's own reason when it refuses.
     * A reply that never comes is NOT a refusal: the move is scheduled (it has
     * a slot), so it resolves without an id — record it and follow it, never
     * sign it again. Route first: a destination that does not accept `from`
     * refuses it at the root, which refunds it.
     */
    async move({ from, to, quantity, signer }: { from: string; to: string; quantity: bigint; signer?: Signer }): Promise<SentMove & { slot: number }> {
      const l = anyLedger(from);
      if (!l) throw new Error(`Not a ledger here: ${from}`);
      const slot = await sendSigned({ node: l.node, process: l.id, tags: ledgerMoveTags({ to, quantity }), signer: signerOf(signer), fetch: f });
      const at = Date.now();
      try {
        const reply = await readReply(l.node, l.id, slot, { fetch: f });
        return { from, to, quantity: quantity.toString(), id: moveIdOf(reply), at, slot };
      } catch (err) {
        if (!(err instanceof ReplyTimeoutError)) throw err;
        return { from, to, quantity: quantity.toString(), at, slot };
      }
    },

    /**
     * Fill in the MoveId of any sent move recorded before its reply arrived,
     * by re-reading its slot. One whose slot now answers a refusal never
     * moved anything: it is dropped from the flow and named in `refused`.
     */
    async resolve(flow: FlowState): Promise<{ flow: FlowState; refused?: { move: SentMove; reason: string } }> {
      const sent = flow.sent ?? [];
      if (!sent.some((s) => s.id === undefined && typeof s.slot === 'number')) return { flow };
      let refused: { move: SentMove; reason: string } | undefined;
      const next: SentMove[] = [];
      for (const s of sent) {
        const l = anyLedger(s.from);
        if (s.id !== undefined || typeof s.slot !== 'number' || !l) { next.push(s); continue; }
        try {
          const reply = await readReply(l.node, l.id, s.slot, { fetch: f, timeoutMs: 2_000 });
          next.push({ ...s, id: moveIdOf(reply) });
        } catch (err) {
          if (err instanceof ReplyTimeoutError) { next.push(s); continue; }
          refused = { move: s, reason: err instanceof Error ? err.message : String(err) };
        }
      }
      return { flow: { ...flow, sent: next }, refused };
    },

    /** A gas deposit on `node` (to the desk it names, in its pay token), signed by the wallet. */
    async deposit({ node, amount, forWallets, signer }: { node: string; amount: bigint; forWallets?: string[]; signer?: Signer }) {
      const s = signerOf(signer);
      const reply = await depositGas({
        node, amount, forWallets, fetch: f,
        send: async ({ process, node: to, tags }: { process: string; node: string; tags: Array<{ name: string; value: string }> }) =>
          (await sendAndReply({ node: to, process, tags, signer: s, fetch: f })).reply,
      });
      if (reply && typeof reply === 'object' && 'error' in reply && (reply as { error?: unknown }).error) {
        throw new Error(String((reply as { error?: unknown }).error));
      }
      return reply;
    },

    /**
     * Carry out one planner step; returns the flow with what was sent.
     * `deposit` replaces the kit's own deposit (a site that sends its own).
     */
    async run(step: GasStep, { address, flow = {}, signer, deposit, forWallets }: {
      address: string; flow?: FlowState; signer?: Signer; forWallets?: string[];
      deposit?: (node: string, amount: bigint, forWallets?: string[]) => Promise<unknown>;
    }): Promise<FlowState> {
      if (step.kind === 'move') {
        // The slot stays on the entry: it is how an unconfirmed move's id is resolved later.
        const sent = await api.move({ from: step.from, to: step.to, quantity: step.quantity, signer });
        return { ...flow, sent: [...(flow.sent ?? []), sent] };
      }
      if (step.kind === 'fuel' || step.kind === 'deposit') {
        const token = step.ledger;
        const before = paidIn(await readGasAccount(step.node, address, { fetch: f }), token).toString();
        const forThem = step.kind === 'deposit' ? forWallets : undefined;
        if (deposit && step.kind === 'deposit') {
          const reply = await deposit(step.node, step.amount, forThem);
          if (reply && typeof reply === 'object' && 'error' in reply && (reply as { error?: unknown }).error) {
            throw new Error(String((reply as { error?: unknown }).error));
          }
        } else {
          await api.deposit({ node: step.node, amount: step.amount, forWallets: forThem, signer });
        }
        const paid = { paid: before, at: Date.now(), amount: step.amount.toString() };
        return step.kind === 'fuel' ? { ...flow, fuel: { ...(flow.fuel ?? {}), [step.node]: paid } } : { ...flow, deposit: paid };
      }
      return flow;
    },

    /** The next step for `goal` from what is published now. */
    async plan({ address, goal, flow = {} }: { address: string; goal: GasGoal; flow?: FlowState }) {
      const g = goal.deposit ? { ...goal, deposit: { ...goal.deposit, node: clean(goal.deposit.node) } } : goal;
      const state = await api.state(address, g.deposit ? [g.deposit.node] : []);
      return { state, step: nextGasStep({ goal: g, ledgers, via, flow, ...state }) };
    },

    /**
     * Drive `goal` to its end: plan, sign what is planned, wait, re-plan.
     * Resolves with the last step: done, short or failed. `onStep` sees every
     * step and the flow so far (save it to resume after a reload).
     */
    async fund({ address, goal, flow = {}, onStep, signal, everyMs = FUND_MS, signer, deposit }: {
      address: string; goal: GasGoal; flow?: FlowState; signal?: AbortSignal; everyMs?: number; signer?: Signer;
      onStep?: (step: GasStep, flow: FlowState) => void;
      deposit?: (node: string, amount: bigint, forWallets?: string[]) => Promise<unknown>;
    }): Promise<{ step: GasStep; flow: FlowState }> {
      for (;;) {
        signal?.throwIfAborted();
        if ((flow.sent ?? []).some((s) => s.id === undefined)) {
          const r = await api.resolve(flow);
          flow = r.flow;
          if (r.refused) throw new Error(r.refused.reason);
        }
        const { state, step } = await api.plan({ address, goal, flow });
        flow = markApplied(markDone(adoptMoves(flow, state.moves), state.moves), state.info, peer);
        onStep?.(step, flow);
        if (step.kind === 'done' || step.kind === 'short' || step.kind === 'failed') return { step, flow };
        if (step.kind === 'move' || step.kind === 'fuel' || step.kind === 'deposit') {
          flow = await api.run(step, { address, flow, signer, deposit });
          onStep?.(step, flow);
          continue;
        }
        await sleep(everyMs, signal);
      }
    },

    /** Every goal in turn (fundNodes' order), each driven to its end; stops at the first that does not end done. */
    async fundAll({ goals, ...rest }: {
      address: string; goals: GasGoal[]; signal?: AbortSignal; everyMs?: number; signer?: Signer;
      onStep?: (step: GasStep, flow: FlowState) => void;
      deposit?: (node: string, amount: bigint, forWallets?: string[]) => Promise<unknown>;
    }): Promise<Array<{ step: GasStep; flow: FlowState }>> {
      const results: Array<{ step: GasStep; flow: FlowState }> = [];
      for (const goal of goals) {
        const r = await api.fund({ ...rest, goal });
        results.push(r);
        if (r.step.kind !== 'done') break;
      }
      return results;
    },

    /**
     * Move `quantity` from ledger `from` to ledger `to` and follow it to the
     * end: route it (through a ledger both ends accept where it must), sign
     * hop 1 on its source's own node, follow it until the destination shows
     * the credit, then hop 2, fuelling a source node first where the wallet
     * cannot pay for its write. Follows its OWN moves: nothing else landing
     * on `to` ends it. Resolves with every hop sent; throws when the root
     * refuses a hop (refunded on its source) or the wallet cannot pay.
     */
    async send({ from, to, quantity, address, onStep, signal, signer, everyMs = FUND_MS }: {
      from: string; to: string; quantity: bigint; address?: string; signal?: AbortSignal; everyMs?: number; signer?: Signer;
      onStep?: (step: SendStep) => void;
    }): Promise<{ hops: SentMove[] }> {
      const who = address ?? await (getWallet()?.getActiveAddress() ?? Promise.resolve(null));
      if (!who) throw new Error('Connect a wallet first.');
      const route = api.route(from, to, quantity, await api.accepts(true));
      if (!route) throw new Error(`No route from ${ledger(from)?.name ?? from} to ${ledger(to)?.name ?? to}.`);
      const goal: GasGoal = { ledger: to, amount: quantity, deposit: null, move: { from } };
      let flow: FlowState = { route: route.map((h) => ({ from: h.from, to: h.to, quantity: h.quantity.toString() })) };
      const of = route.length;
      const told = new Set<number>();
      for (;;) {
        signal?.throwIfAborted();
        if ((flow.sent ?? []).some((s) => s.id === undefined)) {
          const r = await api.resolve(flow);
          flow = r.flow;
          if (r.refused) throw new Error(r.refused.reason);
        }
        const { state, step } = await api.plan({ address: who, goal, flow });
        flow = markApplied(markDone(adoptMoves(flow, state.moves), state.moves), state.info, peer);
        (flow.sent ?? []).forEach((s, hop) => { if (s.done && !told.has(hop)) { told.add(hop); onStep?.({ hop, of, stage: 'done', move: s }); } });
        if (step.kind === 'done') return { hops: flow.sent ?? [] };
        if (step.kind === 'failed') throw new Error(`The root refused the move; it is back on ${ledger(step.move.from)?.name ?? 'its ledger'}.`);
        if (step.kind === 'short') {
          throw new Error(step.reason === 'unpayable' ? `Gas is needed on ${step.node ?? 'a node'} and cannot be paid from this ledger.` : 'Not enough to move.');
        }
        const hop = 'hop' in step && typeof step.hop === 'number' ? step.hop : (flow.sent ?? []).length;
        if (step.kind === 'move' || step.kind === 'fuel') {
          onStep?.({ hop, of, stage: step.kind === 'move' ? 'signing' : 'fuel', node: step.node });
          flow = await api.run(step, { address: who, flow, signer });
          continue;
        }
        if (step.kind === 'wait' && step.stage !== 'read') {
          onStep?.(step.stage === 'gas' ? { hop, of, stage: 'gas', node: step.node } : { hop, of, stage: step.stage, move: step.move });
        }
        await sleep(everyMs, signal);
      }
    },

    /**
     * Does the wallet have `amount` of the token on ledger `at`? Answered
     * from published state alone (balances and the root's registry), never
     * from stage state, so asking again after anything answers from where
     * things now stand.
     *
     *   const n = await lanes.need({ at: L3, amount: 1_500_000n });
     *   if (!n.ok) { show(n.text); await n.run?.({ onStep }); }
     *
     * `{ ok: true }` when covered. Otherwise the shortfall and, where one
     * ledger (the root included, when the wallet holds there) covers it, an
     * `offer` along registry-legal hops, said in `text` ("You have 2 PUSD on
     * L1 — move 1.50 to L3") with `run()` driving it to the end through
     * `send` (fuel, hops, re-reads — a timed-out reply is followed, never
     * re-signed). No offer and `run` means getting more of the token first.
     * `asset` names the token for `text` (default the gas token's PUSD
     * shape); the ledgers themselves are this instance's, so another token
     * is another `createLanes`.
     */
    async need({ at, amount, address, asset }: {
      at: string; amount: bigint | string; address?: string;
      asset?: { symbol?: string; decimals?: number };
    }): Promise<NeedResult> {
      const who = await addressOf(address);
      const [held, accepts] = await Promise.all([api.balances(who), api.accepts()]);
      // A root balance that could not be read may still carry a hop; it just cannot be offered as the source.
      const unheld = via.filter((v) => held[v.id] === null || held[v.id] === undefined).map((v) => v.id);
      const need = needOf({ held, at, amount, accepts, unheld });
      const name = (id: string) => ledger(id)?.name ?? (root && id === root.id ? 'the root' : `${id.slice(0, 6)}…`);
      const text = needLine(need, { held, name, decimals: asset?.decimals ?? 6, symbol: asset?.symbol ?? 'PUSD' });
      if (need.ok || !need.offer) return { ...need, text };
      const offer = need.offer;
      return {
        ...need, text,
        run: (options = {}) => api.send({ from: offer.from, to: at, quantity: offer.quantity, address: who, ...options }),
      };
    },
  };
  return api;
}

export type Lanes = ReturnType<typeof createLanes>;
