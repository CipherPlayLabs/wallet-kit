/** `to` takes moves from each ledger listed. */
export type Accepts = Record<string, string[]>;
export interface Hop { from: string; to: string; quantity: bigint }
export type MoveStage = 'root' | 'credit' | 'done' | 'rejected';
export interface PublishedMove { from: string; to: string; quantity: bigint; id: string; at: number; stage: MoveStage }
export interface FlowHop { from: string; to: string; quantity: string; id?: string; at?: number }
export interface Flow { to: string; hops: FlowHop[]; deposit: string | null; for?: string[]; paid?: string | null; at?: number }
export type FlowStep =
  | { kind: 'move'; hop: number }
  | { kind: 'wait'; hop: number; stage: 'root' | 'credit' }
  | { kind: 'deposit' }
  | { kind: 'wait'; stage: 'gas'; hop?: undefined }
  | { kind: 'failed'; hop: number; reason: 'rejected' }
  | { kind: 'done' };

export const UNPUBLISHED_MS: number;
export function readPublished(node: string, pid: string, key: string, options?: { fetch?: typeof fetch }): Promise<unknown>;
export function acceptsOf(bridgeinfo: unknown): Accepts | null;
export function routeMove(args: { from: string; to: string; quantity: bigint | string | number; accepts: Accepts | null; lanes: Array<string | { id: string }> }): Hop[] | null;
export function planMove(args: { held: Record<string, bigint>; to: string; need: bigint; accepts: Accepts | null }): { from: string; hops: Hop[] } | null;
export function movesOf(args: { address: string; moves?: Record<string, unknown>; root?: unknown; info?: Record<string, { moveCredit?: { floor: number; above: number[] } } | null | undefined> }): PublishedMove[];
export function inFlight(moves: PublishedMove[]): PublishedMove[];
export function paidIn(account: unknown, token: string): bigint;
export function flowStep(flow: Flow | null, ctx?: { moves?: PublishedMove[]; held?: Record<string, bigint> | null; account?: unknown; token?: string | null; now?: number }): FlowStep;
export function moveIdOf(reply: unknown): string;
export function ledgerMoveTags(args: { to: string; quantity: bigint | string | number }): Array<{ name: string; value: string }>;
