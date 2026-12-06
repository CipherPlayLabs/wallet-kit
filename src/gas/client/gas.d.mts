type HeaderBag = { get(name: string): string | null } | Record<string, string | undefined>;
type Tag = { name: string; value: string };
type Amount = number | bigint | string;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type ReadOptions = {
  fetch?: FetchLike; signal?: AbortSignal;
  /** Throw GasReadError on anything but 404, an empty body or HTML at 200, instead of reading it as absent. */
  strict?: boolean;
};

export const GAS_DEVICE: '~gas-ledger@1.0';
export const GAS_MAX_TAG_BYTES: number;
/** Most wallets one deposit can name (one ANS-104 tag value). */
export const GAS_MAX_FOR: number;
export const GAS_BASIS_POINTS: number;

export class GasRequiredError extends Error {
  constructor(fields?: {
    price?: number | null; balance?: number | null; node?: string | null;
    account?: string | null; process?: string | null; detail?: string;
    limit?: number | null; estimate?: number | null; held?: number | null; unpayable?: string[];
  });
  /** PUSD base units the write's whole chain needed held (`Gas-Limit`). */
  readonly limit: number | null;
  /** The node's estimate for the chain. */
  readonly estimate: number | null;
  /** What the account's chains in flight already hold. */
  readonly held: number | null;
  /** Nodes the chain reaches that do not take this gas. */
  readonly unpayable: string[];
  readonly status: 402;
  readonly scheduled: false;
  readonly gas: true;
  /** PUSD base units the write costs, when the node said. */
  readonly price: number | null;
  /** PUSD base units the payer holds, when the node said. */
  readonly balance: number | null;
  readonly node: string | null;
  readonly account: string | null;
  readonly process: string | null;
}
export function isGasRequired(err: unknown): err is GasRequiredError;
export const GAS_REQUIRED_EVENT: 'paralith:gas-required';
export const GAS_CHANGED_EVENT: 'paralith:gas-changed';
export function announceGasRequired<T>(err: T): T;
export function isGasRefusal(res: { status: number } | null | undefined): boolean;
export function gasInt(value: unknown): number | null;
export function parseGasRequired(
  res: { status: number; headers?: HeaderBag; body?: unknown },
  context?: { node?: string | null; account?: string | null; process?: string | null; body?: string | Uint8Array | null },
): GasRequiredError | null;
export function gasRequiredFrom(
  res: Response,
  context?: { node?: string | null; account?: string | null; process?: string | null },
): Promise<GasRequiredError | null>;

export type GasTokenBalance = { deposited: number; matched: number; spent: number; balance: number };
export type GasGrantReceived = {
  from?: string; granter?: string; limit?: number; spent?: number; used?: number; left?: number;
  expires?: number | null; token?: string;
  [key: string]: unknown;
};
export type GasAccount = {
  account: string;
  balances: Record<string, GasTokenBalance>;
  welcome: { granted: boolean | number; left: number };
  'grants-received': GasGrantReceived[];
  today: { writes: number; spent: number };
  mode: 'off' | 'shadow' | 'enforce';
  'prices-version': number;
  [key: string]: unknown;
};
export type GasPool = {
  node: string;
  pool: Record<string, { deposited: number; spent: number; balance: number }>;
  'welcome-issued': { today: number; total: number };
  'matched-total': number;
  'burn-24h': number;
  mode: 'off' | 'shadow' | 'enforce';
  [key: string]: unknown;
};
export type GasPrices = {
  version: number;
  tokens: Record<string, { symbol: string; decimals: number; rate: [number, number] }>;
  'pay-order': string[];
  classes: Record<string, number>;
  processes?: Record<string, number>;
  welcome?: {
    writes?: number; 'per-ip-day'?: number; 'per-v6-48-day'?: number; 'per-node-hour'?: number;
    'needs-key'?: { processes: string[]; key: string; actions?: string[] } | null;
    [key: string]: unknown;
  };
  match?: { percent: number; cap: number } | null;
  surcharge?: { start: number; 'bp-per-step': number; 'max-bp': number } | null;
  free?: Array<{ process: string; action: string; recipient?: string }>;
  desk?: string;
  'refreshed-at'?: number;
  [key: string]: unknown;
};

export class GasReadError extends Error {
  constructor(message: string, status?: number | null);
  readonly status: number | null;
}

export function readGasAccount(node: string, address: string, options?: ReadOptions): Promise<GasAccount | null>;
export function readGasPool(node: string, options?: ReadOptions): Promise<GasPool | null>;
export function readGasPrices(node: string, options?: ReadOptions): Promise<GasPrices | null>;
export type GasEstimate = {
  process: string; action: string; price: number; estimate: number;
  nodes: string[]; unpayable: string[]; mode: 'off' | 'shadow' | 'enforce';
};
export function readGasEstimate(node: string, process: string, action?: string | null, options?: ReadOptions): Promise<GasEstimate | null>;
export const GAS_LIMIT_MARGIN: number;
export function gasLimit(estimate: number, price?: number, margin?: number): number;
export function gasSpendable(
  account: GasAccount | null | undefined, prices: GasPrices | null | undefined,
  options?: { process?: string | null; now?: number },
): number | null;
export const GAS_LIMIT_READ_MS: number;
export function prepareGasLimit(args: {
  node: string; process: string; action?: string | null; account?: string | null; margin?: number;
} & ReadOptions): Promise<Tag | null>;

export type SignableItem = { target?: string; tags?: Tag[]; data?: unknown; [key: string]: unknown };
export function addGasLimit<T extends SignableItem>(item: T, args: {
  node: string; account?: string | null; margin?: number;
} & ReadOptions): Promise<T>;
export function gasLimitWallet<W extends { signDataItem(item: any, ...rest: any[]): Promise<any>; getActiveAddress?(): Promise<string> }>(
  wallet: W, args: { node: string; margin?: number } & ReadOptions,
): W;

export type GasDesk = { name: string; id: string; node: string };
export function setGasGraph(graph: unknown): void;
export function gasDesksOf(graph: unknown): GasDesk[];
export function gasDeskFor(node: string, graph?: unknown): string | null;

export function writePrice(prices: GasPrices | null | undefined, options?: { process?: string | null; kind?: string }): number | null;
export function inToken(prices: GasPrices | null | undefined, token: string, pusdUnits: number): number | null;
export type GasActions = { price: number; own: number; grants: number; welcome: number; held: number; total: number };
export function gasActions(
  account: GasAccount | null | undefined, prices: GasPrices | null | undefined,
  options?: { process?: string | null; now?: number },
): GasActions | null;
export function actionsLeft(
  account: GasAccount | null | undefined, prices: GasPrices | null | undefined,
  options?: { process?: string | null; now?: number },
): number | null;

export function gasAmount(value: Amount, what?: string): string;
export function splitGas(amount: Amount, count: number): bigint[];
export function gasDepositTags(args: {
  desk: string; amount: Amount; forWallets?: string[] | null; amounts?: Amount[] | null; pool?: boolean;
  minShare?: Amount | null;
}): Tag[];
export function gasMinShare(table: GasPrices | null | undefined, token: string): string | null;
export function gasGrantTags(args: { grantee: string; limit: Amount; expires?: Amount | null; token?: string | null }): Tag[];
export function gasRevokeTags(args: { grantee: string }): Tag[];

export type GasSend<R = unknown> = (message: { process: string; node: string; tags: Tag[] }) => Promise<R>;
export function depositGas<R = unknown>(args: {
  node: string; amount: Amount; forWallets?: string[] | null; amounts?: Amount[] | null; pool?: boolean;
  desk?: string | null; token?: string | null; prices?: GasPrices | null; graph?: unknown;
  send: GasSend<R>; fetch?: FetchLike;
}): Promise<R>;
export function grantGas<R = unknown>(args: {
  node: string; grantee: string; limit: Amount; expires?: Amount | null; token?: string | null;
  desk?: string | null; graph?: unknown; send: GasSend<R>;
}): Promise<R>;
export function revokeGas<R = unknown>(args: {
  node: string; grantee: string; desk?: string | null; graph?: unknown; send: GasSend<R>;
}): Promise<R>;
