/** `to` takes moves from each ledger listed. */
export type Accepts = Record<string, string[]>;
export interface Hop { from: string; to: string; quantity: bigint }
export type MoveStage = 'root' | 'credit' | 'done' | 'rejected';
export interface PublishedMove { from: string; to: string; quantity: bigint; id: string; at: number; stage: MoveStage }
/** A node's gas for a wallet; `noWelcome`: the node refused it a write, so a welcome not yet granted is not counted. */
export interface GasView { prices: any; account: any; noWelcome?: boolean }
/** No `id` when the reply timed out: the move is scheduled at `slot`, unconfirmed, and waited on. */
export interface SentMove { from: string; to: string; quantity: string; id?: string; at: number; slot?: number; done?: boolean }
/** What a flow already sent; kept between steps (and across a reload). */
export interface FlowState { route?: Array<{ from: string; to: string; quantity: string }>; sent?: SentMove[]; fuel?: Record<string, { paid: string; at: number; amount?: string }>; deposit?: { paid: string; at: number; amount?: string } | null }
export interface GasGoal { ledger: string; amount: bigint | string; deposit: { node: string } | null; prefer?: string; move?: { from: string; all?: boolean } }
/** Which hop of a route a step is about. */
type Hop = { hop?: number; of?: number };
export type GasStep =
  | ({ kind: 'move'; from: string; to: string; quantity: bigint; node: string; via: boolean } & Hop)
  | ({ kind: 'fuel'; node: string; ledger: string; amount: bigint } & Hop)
  | { kind: 'deposit'; node: string; ledger: string; amount: bigint }
  | ({ kind: 'wait'; stage: 'root' | 'credit'; move: PublishedMove | SentMove } & Hop)
  | ({ kind: 'wait'; stage: 'gas'; node: string; stalled: boolean } & Hop)
  | { kind: 'wait'; stage: 'read' }
  | ({ kind: 'failed'; move: SentMove } & Hop)
  | ({ kind: 'short'; reason: 'nothing' | 'insufficient' | 'unpayable'; node?: string } & Hop)
  | { kind: 'done' };

export const UNPUBLISHED_MS: number;
export const STALL_MS: number;
export const FUEL_WRITES: number;
export function freeWrite(prices: unknown, write: { process: string; action: string; recipient?: string | null }): boolean;
export function canWrite(view: GasView | null | undefined, write: { process: string; action: string; recipient?: string | null; writes?: number }): boolean | undefined;
export function fuelAmount(prices: unknown, token: string): bigint;
export function nextGasStep(input: {
  goal: GasGoal; ledgers: Array<{ id: string; node: string }>; held?: Record<string, bigint | null | undefined>;
  accepts?: Accepts | null; gas?: Record<string, GasView | null | undefined>; moves?: PublishedMove[]; flow?: FlowState;
  now?: number; stallMs?: number; moveWrites?: number;
}): GasStep;
export function sessionWrites(actions: Record<string, number> | null | undefined): number | null;
export function fundNodes(args: {
  nodes: Array<{ node: string; want: number }>; gas?: Record<string, GasView | null | undefined>;
  held?: Record<string, bigint | null | undefined>; amount: bigint | string | number; first?: string | null;
}): { goals: GasGoal[]; short: string[]; need: bigint; total: bigint; covered: boolean };
export function readPublished(node: string, pid: string, key: string, options?: { fetch?: typeof fetch }): Promise<unknown>;
export function acceptsOf(bridgeinfo: unknown): Accepts | null;
export function routeMove(args: { from: string; to: string; quantity: bigint | string | number; accepts: Accepts | null; lanes: Array<string | { id: string }> }): Hop[] | null;
export function planMove(args: { held: Record<string, bigint>; to: string; need: bigint; accepts: Accepts | null }): { from: string; hops: Hop[] } | null;
export function movesOf(args: { address: string; moves?: Record<string, unknown>; root?: unknown; info?: Record<string, { moveCredit?: { floor: number; above: number[] } } | null | undefined> }): PublishedMove[];
export function inFlight(moves: PublishedMove[]): PublishedMove[];
export function markDone<T extends FlowState>(flow: T, moves: PublishedMove[]): T;
export function adoptMoves<T extends FlowState>(flow: T, moves: PublishedMove[]): T;
export function paidIn(account: unknown, token: string): bigint;
export function moveIdOf(reply: unknown): string;
export function ledgerMoveTags(args: { to: string; quantity: bigint | string | number }): Array<{ name: string; value: string }>;
