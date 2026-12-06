/**
 * Gas: what a client needs to pay for its writes (docs/GAS_INTERFACE.md, D).
 *
 * Every write to a node running `gas-ledger@1.0` costs gas, paid in PUSD. A
 * write the payer cannot cover is answered by stock `p4@1.0` with `402`,
 * `price` and `balance`, before it is scheduled: nothing was accepted, so the
 * same signed item may be sent again -- but only after a top-up, so a 402 is
 * never retried blindly. Every write path turns it into `GasRequiredError`.
 *
 * Reads come from the device's own JSON endpoints, which cost nothing. A node
 * without the device (or answering its HTML landing page at 200) reads as
 * absent: no gas there, no gas UI, no error.
 *
 * This file is transport-free so the browser copies, the Node clients, the
 * swarm and the MCP share ONE copy of the rules. The writes (`depositGas`,
 * `grantGas`, `revokeGas`) take the caller's `send`.
 *
 * Amounts are integers in the token's base units (PUSD: 6 decimals). Never a
 * float: an amount is a safe integer Number, a BigInt or a digit string.
 */

/** The device every read endpoint lives under. */
export const GAS_DEVICE = '~gas-ledger@1.0';

/**
 * Most addresses one deposit can name. The desk accepts 500, but `X-Gas-For`
 * is one tag, and an ANS-104 tag value is at most 3,072 bytes
 * (HyperBEAM `ar.hrl` MAX_TAG_VALUE_SIZE): 69 addresses with their commas.
 * A browser wallet can only sign ANS-104, so this is the client rule.
 */
export const GAS_MAX_TAG_BYTES = 3072;
export const GAS_MAX_FOR = Math.floor((GAS_MAX_TAG_BYTES + 1) / 44);

/** A price multiplier of 10,000 basis points is 1x. */
export const GAS_BASIS_POINTS = 10_000;

const ADDRESS = /^[A-Za-z0-9_-]{43}$/;
const HTML = /^\s*(?:<!doctype\s+html|<html|<head|<body)/i;

/** The node refused the write for gas: top up (or be granted gas), then send again. */
export class GasRequiredError extends Error {
  constructor({
    price = null, balance = null, node = null, account = null, process = null, detail = '',
    limit = null, estimate = null, held = null, unpayable = [],
  } = {}) {
    const need = price === null ? '' : ` It costs ${price}`;
    const have = balance === null ? '' : `${need ? ';' : ' The'} balance is ${balance}`;
    super(`Gas required${node ? ` on ${node}` : ''}.${need}${have}${need || have ? ' (PUSD base units).' : ''}`
      + ' Nothing was scheduled. Deposit gas, then send it again.'
      + (detail ? ` (${detail})` : ''));
    this.name = 'GasRequiredError';
    this.status = 402;
    /** Never accepted: the item was refused before it was scheduled. */
    this.scheduled = false;
    this.gas = true;
    this.price = price;
    this.balance = balance;
    this.node = node;
    this.account = account;
    this.process = process;
    /** What the write's whole chain needed held (`Gas-Limit`), and the node's estimate for it. */
    this.limit = limit;
    this.estimate = estimate;
    /** What the account's chains in flight already hold. */
    this.held = held;
    /** Nodes the chain reaches that do not take this gas: a top-up does not help. */
    this.unpayable = Array.isArray(unpayable) ? unpayable : [];
  }
}

/** `err` is a gas refusal from any transport (matched by name, so bundles and copies agree). */
export function isGasRequired(err) {
  return Boolean(err) && (err instanceof GasRequiredError || err.name === 'GasRequiredError');
}

/** Dispatched on window once per GasRequiredError a browser write meets; the wallet opens its gas panel on it. */
export const GAS_REQUIRED_EVENT = 'paralith:gas-required';
/** Dispatched on window after a gas deposit lands, so every gas reading refreshes. */
export const GAS_CHANGED_EVENT = 'paralith:gas-changed';

const announced = new WeakSet();

/** Dispatch GAS_REQUIRED_EVENT for `err` once (a no-op outside a browser); returns `err`. */
export function announceGasRequired(err) {
  if (isGasRequired(err) && !announced.has(err) && typeof globalThis.dispatchEvent === 'function'
    && typeof globalThis.CustomEvent === 'function') {
    announced.add(err);
    globalThis.dispatchEvent(new CustomEvent(GAS_REQUIRED_EVENT, { detail: err }));
  }
  return err;
}

/** `res` (a fetch Response or `{ status }`) is p4's refusal for gas. */
export function isGasRefusal(res) {
  return res?.status === 402;
}

function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()] ?? null;
}

/** A signed integer from a number, BigInt or digit string; null when it is not one. */
export function gasInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= -BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  const text = String(value ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!/^-?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * The `GasRequiredError` for a 402, or null for anything else. `price` and
 * `balance` come from p4's headers, else from a JSON body; `body` is the text
 * already read (a Buffer or string), since a fetch body can be read once.
 */
export function parseGasRequired(res, { node = null, account = null, process = null, body = null } = {}) {
  if (!isGasRefusal(res)) return null;
  const fields = {};
  for (const name of ['price', 'balance', 'limit', 'estimate', 'held']) fields[name] = gasInt(header(res.headers, name));
  let unpayable = String(header(res.headers, 'unpayable') ?? '').split(/[\s,"()]+/).filter((n) => /^https?:/.test(n));
  const text = body === null || body === undefined ? (typeof res.body === 'string' || res.body instanceof Uint8Array ? res.body : '') : body;
  const str = typeof text === 'string' ? text : new TextDecoder().decode(text);
  let message = str;
  if (/^\s*\{/.test(str)) {
    try {
      const json = JSON.parse(str);
      for (const name of Object.keys(fields)) if (fields[name] === null) fields[name] = gasInt(json?.[name]);
      if (!unpayable.length && Array.isArray(json?.unpayable)) unpayable = json.unpayable.filter((n) => typeof n === 'string');
      if (typeof json?.body === 'string') message = json.body;
    } catch { /* the headers are the contract; a body is a bonus */ }
  }
  const detail = HTML.test(message) ? '' : message.trim().slice(0, 120);
  return new GasRequiredError({
    ...fields, unpayable, node, account, process, detail: detail === 'Insufficient funds' ? '' : detail,
  });
}

/** As `parseGasRequired`, reading a fetch Response's body. */
export async function gasRequiredFrom(res, context = {}) {
  if (!isGasRefusal(res)) return null;
  let body = '';
  try { body = await res.text(); } catch { /* the headers carry the numbers */ }
  return parseGasRequired(res, { ...context, body });
}

const cleanNode = (node) => String(node ?? '').trim().replace(/\/+$/, '');

// ---------------------------------------------------------------------------
// Reads: the device's JSON endpoints.

/** A strict gas read got an answer that is neither gas nor "no gas here" (see `readGas`). */
export class GasReadError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'GasReadError';
    this.status = status;
  }
}

/**
 * GET one gas endpoint. null when the node has no gas: anything but a 2xx
 * JSON object (404, the HTML landing page at 200, a device error). A request
 * that never got a response still throws.
 *
 * `strict: true` is for a caller that acts on null as "zero" (the swarm
 * funder pays for it): only 404, an empty body or the HTML landing page at
 * 200 read as absent, and anything else -- a 5xx, junk at 200 -- throws
 * `GasReadError`.
 */
async function readGas(node, path, { fetch: fetchImpl = globalThis.fetch, signal, strict = false } = {}) {
  const res = await fetchImpl(`${cleanNode(node)}/${GAS_DEVICE}/${path}`, {
    headers: { accept: 'application/json' }, ...(signal ? { signal } : {}),
  });
  const failed = (why) => {
    if (strict) throw new GasReadError(`${cleanNode(node)}/${GAS_DEVICE}/${path}: ${why}`, res.status ?? null);
    return null;
  };
  if (!res.ok) {
    try { await res.arrayBuffer?.(); } catch { /* nothing to release */ }
    return res.status === 404 ? null : failed(`HTTP ${res.status}`);
  }
  const text = (await res.text()).trim();
  if (!text || HTML.test(text)) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return failed('not JSON');
  }
  return value && typeof value === 'object' ? value : failed('not a JSON object');
}

/** `{ account, balances, welcome, grants-received, today, mode, prices-version }`, or null. */
export function readGasAccount(node, address, options = {}) {
  if (!ADDRESS.test(String(address ?? ''))) throw new Error(`Not an address: ${address}`);
  return readGas(node, `account?account=${encodeURIComponent(address)}`, options);
}

/** `{ node, pool, welcome-issued, matched-total, burn-24h, mode }`, or null. */
export function readGasPool(node, options = {}) {
  return readGas(node, 'pool', options);
}

/**
 * The price table in force, plus `desk` and `refreshed-at`, or null. The
 * device answers `{ prices, desk, refreshed-at }` (gas-ledger@1.0 spec 7);
 * callers read the table's own fields (`pay-order`, `tokens`) at the top, so
 * it is flattened here. No table yet (`prices: null`) is null.
 */
export async function readGasPrices(node, options = {}) {
  const value = await readGas(node, 'prices', options);
  if (!value || !Object.hasOwn(value, 'prices')) return value;
  if (!value.prices || typeof value.prices !== 'object') return null;
  return { ...value.prices, desk: value.desk ?? null, 'refreshed-at': value['refreshed-at'] ?? null };
}

/**
 * What a write of `action` to `process` holds by default for its whole chain
 * (GAS_CHAIN_BILLING.md): `{ process, action, price, estimate, nodes,
 * unpayable, mode }`, or null when the node bills no chains (an older node
 * answers this path with no JSON object).
 */
export async function readGasEstimate(node, process, action = null, options = {}) {
  if (!ADDRESS.test(String(process ?? ''))) throw new Error(`Not a process: ${process}`);
  const query = `process=${encodeURIComponent(process)}${action ? `&action=${encodeURIComponent(action)}` : ''}`;
  const value = await readGas(node, `estimate?${query}`, options);
  return value && gasInt(value.estimate) !== null && typeof value.mode === 'string' ? value : null;
}

/** The share of the estimate a write holds above it, and never less than one write. */
export const GAS_LIMIT_MARGIN = 0.25;

// What `prepareGasLimit` read lately, so a write does not wait on three reads:
// estimates and prices for a minute, an account (its holds move with every
// write) for a few seconds, and nothing past a deposit.
const ESTIMATE_MS = 60_000;
const ACCOUNT_MS = 3_000;
/** The longest a write waits on the gas reads before it is signed without them. */
export const GAS_LIMIT_READ_MS = 3_000;
const reads = new Map();
async function recently(key, ttl, read) {
  const hit = reads.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await read();
  reads.set(key, { value, until: Date.now() + ttl });
  return value;
}
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('paralith:gas-changed', () => reads.clear());
}

/** The `Gas-Limit` for an estimate: the estimate plus the margin, in PUSD units. */
export function gasLimit(estimate, price = 0, margin = GAS_LIMIT_MARGIN) {
  const est = gasInt(estimate) ?? 0;
  return est + Math.max(gasInt(price) ?? 0, Math.ceil(est * margin));
}

/**
 * Before a write is signed: the `Gas-Limit` tag it should carry -- what the
 * node learned its process and `Action` cost, plus the margin -- or null, to
 * sign as before and let the node hold its own default. Null too when the
 * node has learned nothing past one write for it (a process it has not seen
 * run, or one that costs a single write), so another node's guess never
 * lowers what the right node would hold.
 *
 * It never refuses a write: whether the account can hold the limit is the
 * node's decision, answered with a 402 before anything is assigned (a wallet
 * with no gas still pays in, and a new one still gets its welcome writes).
 * And the reads never block one: a failed or slow read (`GAS_LIMIT_READ_MS`)
 * is null.
 */
export async function prepareGasLimit({ node, process, action = null, margin = GAS_LIMIT_MARGIN, ...options }) {
  const timeout = AbortSignal.timeout(GAS_LIMIT_READ_MS);
  const signal = options.signal && AbortSignal.any ? AbortSignal.any([options.signal, timeout]) : timeout;
  let estimate;
  try {
    estimate = await recently(`e|${cleanNode(node)}|${process}|${action ?? ''}`, ESTIMATE_MS,
      () => readGasEstimate(node, process, action, { ...options, signal }));
  } catch {
    return null;
  }
  if (!estimate || estimate.mode === 'off') return null;
  const est = gasInt(estimate.estimate);
  const price = gasInt(estimate.price) ?? 0;
  if (est === null || est <= price) return null;
  return { name: 'Gas-Limit', value: String(gasLimit(est, price, margin)) };
}

/**
 * `item` (a data item to sign: `target`, `tags`) with the `Gas-Limit` its
 * write should hold (`prepareGasLimit` for its target and `Action`). An item
 * with no target, one that already carries a `Gas-Limit`, or one the node has
 * no estimate for is returned as it is. It never refuses and never waits long.
 */
export async function addGasLimit(item, { node, margin = GAS_LIMIT_MARGIN, ...options }) {
  const tags = Array.isArray(item?.tags) ? item.tags : [];
  if (!ADDRESS.test(String(item?.target ?? '')) || tags.some((t) => String(t.name).toLowerCase() === 'gas-limit')) {
    return item;
  }
  const action = tags.find((t) => t.name === 'Action')?.value ?? null;
  const tag = await prepareGasLimit({ node, process: item.target, action, margin, ...options });
  return tag ? { ...item, tags: [...tags, tag] } : item;
}

/**
 * `wallet` (ArConnect-compatible) with a `signDataItem` that adds each
 * write's `Gas-Limit` from `node` (`addGasLimit`). Everything else is the
 * wallet's own, called on the wallet itself.
 */
export function gasLimitWallet(wallet, { node, ...options }) {
  const signDataItem = async (item, ...rest) => wallet.signDataItem(await addGasLimit(item, { node, ...options }), ...rest);
  return new Proxy(wallet, {
    get(target, key) {
      if (key === 'signDataItem') return signDataItem;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// ---------------------------------------------------------------------------
// Where the desk is: the live graph (`processes.gasDesks`, graph-sync.mjs).

let registeredGraph = null;

/** The live graph `gasDeskFor` reads by default (the app's graph.json). */
export function setGasGraph(graph) {
  registeredGraph = graph ?? null;
}

/** Every `{ name, id, node }` desk a graph names (app shape or resolved live graph). */
export function gasDesksOf(graph) {
  const rows = graph?.processes?.gasDesks ?? graph?.gasDesks;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => row && ADDRESS.test(String(row.id ?? '')));
}

/**
 * The gas desk process on `node` (its URL or its name in infra/nodes), or
 * null when gas is not live there.
 */
export function gasDeskFor(node, graph = registeredGraph) {
  const want = cleanNode(node).toLowerCase();
  if (!want) return null;
  const row = gasDesksOf(graph).find((desk) => cleanNode(desk.node).toLowerCase() === want
    || String(desk.name ?? '').toLowerCase() === want);
  return row ? row.id : null;
}

// ---------------------------------------------------------------------------
// Prices and what a balance buys.

/** PUSD units one write to `process` costs (class `write` x the process multiplier). */
export function writePrice(prices, { process = null, kind = 'write' } = {}) {
  const base = gasInt(prices?.classes?.[kind]);
  if (base === null || base < 0) return null;
  const bp = gasInt(process ? prices?.processes?.[process] : null) ?? GAS_BASIS_POINTS;
  return Math.ceil((base * bp) / GAS_BASIS_POINTS);
}

/** `pusdUnits` in `token`'s units: `ceil(pusd * num / den)` (the table's rate). */
export function inToken(prices, token, pusdUnits) {
  const rate = prices?.tokens?.[token]?.rate;
  const num = gasInt(Array.isArray(rate) ? rate[0] : 1) ?? 1;
  const den = gasInt(Array.isArray(rate) ? rate[1] : 1) ?? 1;
  if (num <= 0 || den <= 0) return null;
  return Math.ceil((pusdUnits * num) / den);
}

const left = (grant) => {
  const explicit = gasInt(grant?.left ?? grant?.remaining ?? grant?.balance);
  if (explicit !== null) return explicit;
  const limit = gasInt(grant?.limit);
  return limit === null ? 0 : limit - (gasInt(grant?.spent ?? grant?.used) ?? 0);
};

/**
 * What an account's gas buys, in writes to `process`:
 * `{ price, own, grants, welcome, total }`. `own` counts each token in
 * `pay-order` separately (a charge comes whole from one token), `grants` the
 * unexpired grants' remaining limits in PUSD units, `welcome` the welcome
 * writes left (the node's whole welcome for a wallet it has not granted yet,
 * unless `pending: false`: the node has refused this wallet a write). Infinity when writes are free (`mode: off`, or price 0); null
 * with no account or no prices (gas is not live there).
 */
export function gasActions(account, prices, { process = null, now = Date.now(), pending = true } = {}) {
  if (!account || !prices) return null;
  const price = writePrice(prices, { process });
  if (price === null) return null;
  if (price === 0 || account.mode === 'off') {
    return { price, own: Infinity, grants: Infinity, welcome: Infinity, held: 0, total: Infinity };
  }
  const order = Array.isArray(prices['pay-order']) ? prices['pay-order'] : Object.keys(prices.tokens ?? {});
  let own = 0;
  for (const token of order) {
    const each = inToken(prices, token, price);
    const balance = gasInt(account.balances?.[token]?.balance) ?? 0;
    if (each && balance > 0) own += Math.floor(balance / each);
  }
  let grantUnits = 0;
  for (const grant of Array.isArray(account['grants-received']) ? account['grants-received'] : []) {
    const expires = gasInt(grant?.expires);
    if (expires !== null && expires > 0 && (expires < 1e12 ? expires * 1000 : expires) <= now) continue;
    grantUnits += Math.max(0, left(grant));
  }
  const grants = Math.floor(grantUnits / price);
  // A wallet the node has never granted its welcome writes is offered them at its first write
  // (`pending`); the node may still refuse (its per-IP and per-hour limits), and once it has,
  // the caller passes pending: false.
  const granted = gasInt(account.welcome?.granted) ?? 0;
  const welcome = granted > 0 ? Math.max(0, gasInt(account.welcome?.left) ?? 0)
    : pending ? Math.max(0, gasInt(prices.welcome?.writes) ?? 0) : 0;
  // What the account's chains in flight hold is not spendable (GAS_CHAIN_BILLING.md),
  // once chains are what the node charges; a shadow hold touches no balance.
  const held = account.chain?.mode === 'enforce'
    ? Math.ceil(Math.max(0, gasInt(account.chain?.held) ?? 0) / price) : 0;
  return { price, own, grants, welcome, held, total: Math.max(0, own + grants + welcome - held) };
}

/** Writes left for `account` at `prices` (own + grants + welcome); see `gasActions`. */
export function actionsLeft(account, prices, options = {}) {
  return gasActions(account, prices, options)?.total ?? null;
}

// ---------------------------------------------------------------------------
// Writes: tags, validation, and the messages.

/** An amount in base units as a positive decimal string, or a thrown reason. */
export function gasAmount(value, what = 'amount') {
  let text;
  if (typeof value === 'bigint') text = value.toString();
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`${what} must be a whole number of base units`);
    text = String(value);
  } else text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) throw new Error(`${what} must be a whole number of base units`);
  if (/^0\d/.test(text)) throw new Error(`${what} must be written without leading zeros`);
  if (BigInt(text) <= 0n) throw new Error(`${what} must be positive`);
  if (BigInt(text) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} is out of range`);
  return text;
}

/**
 * The desk's split of `amount` over `count` wallets (GAS_INTERFACE C): equal
 * shares, the remainder to the first. BigInt, so the sum is exact.
 */
export function splitGas(amount, count) {
  const total = BigInt(gasAmount(amount));
  const n = BigInt(count);
  if (n <= 0n) throw new Error('splitGas needs at least one wallet');
  const share = total / n;
  const out = Array.from({ length: Number(n) }, () => share);
  out[0] += total - share * n;
  return out;
}

/**
 * The PUSD `Transfer` tags that deposit `amount` with the desk:
 * - no `forWallets`, no `pool`: credits the sender;
 * - `forWallets` (1..GAS_MAX_FOR addresses): split equally, remainder to the
 *   first, or exactly by `amounts` (one per wallet, summing to `amount`);
 * - `pool: true`: the node's sponsor pool.
 * `minShare` (the table's `min-share` in this token's units, see
 * `gasMinShare`): every wallet's share, or a deposit for yourself, must reach it.
 * Throws on anything the desk would refund.
 */
export function gasDepositTags({ desk, amount, forWallets = null, amounts = null, pool = false, minShare = null }) {
  if (!ADDRESS.test(String(desk ?? ''))) throw new Error('No gas desk to pay: gas is not live on this node');
  const quantity = gasAmount(amount);
  const tags = [
    { name: 'Action', value: 'Transfer' },
    { name: 'Recipient', value: desk },
    { name: 'Quantity', value: quantity },
  ];
  const wallets = forWallets === null || forWallets === undefined ? null : [...forWallets];
  if (pool && wallets) throw new Error('A deposit goes to the pool or to wallets, not both');
  if (amounts !== null && amounts !== undefined && !wallets) throw new Error('amounts needs forWallets');
  if (pool) {
    tags.push({ name: 'X-Gas-Pool', value: '1' });
    return tags;
  }
  const floor = minShare === null || minShare === undefined ? 1n : BigInt(gasAmount(minShare, 'minShare'));
  const short = (value) => BigInt(value) < floor;
  if (!wallets) {
    if (short(quantity)) throw new Error(`A deposit must be at least ${floor} units`);
    return tags;
  }
  if (wallets.length === 0) throw new Error('forWallets is empty');
  if (wallets.length > GAS_MAX_FOR) throw new Error(`At most ${GAS_MAX_FOR} wallets per deposit`);
  const seen = new Set();
  for (const address of wallets) {
    if (!ADDRESS.test(String(address))) throw new Error(`Not an address: ${address}`);
    if (seen.has(address)) throw new Error(`${address} is named twice`);
    seen.add(address);
  }
  if (BigInt(quantity) < BigInt(wallets.length)) throw new Error('amount is less than one unit per wallet');
  if ((amounts === null || amounts === undefined) && short(BigInt(quantity) / BigInt(wallets.length))) {
    throw new Error(`Every share must be at least ${floor} units: deposit at least ${floor * BigInt(wallets.length)}`);
  }
  tags.push({ name: 'X-Gas-For', value: wallets.join(',') });
  if (amounts !== null && amounts !== undefined) {
    if (!Array.isArray(amounts) || amounts.length !== wallets.length) {
      throw new Error('amounts must list one amount per wallet');
    }
    const each = amounts.map((value, i) => gasAmount(value, `amounts[${i}]`));
    const sum = each.reduce((total, value) => total + BigInt(value), 0n);
    if (sum !== BigInt(quantity)) throw new Error(`amounts sum to ${sum}, not ${quantity}`);
    if (each.some(short)) throw new Error(`Every share must be at least ${floor} units`);
    const value = each.join(',');
    if (value.length > GAS_MAX_TAG_BYTES) throw new Error('amounts is too long for one tag');
    tags.push({ name: 'X-Gas-For-Amounts', value });
  }
  return tags;
}

/**
 * The table's `min-share` (PUSD units) in `token`'s units, rounded up by the
 * token's `rate` as the desk does; null when the table names none.
 */
export function gasMinShare(table, token) {
  const pusd = table?.['min-share'];
  if (pusd === null || pusd === undefined) return null;
  const rate = table?.tokens?.[token]?.rate;
  const [num, den] = Array.isArray(rate) && rate.length === 2 ? rate.map((v) => BigInt(v)) : [1n, 1n];
  return ((BigInt(gasAmount(pusd, 'min-share')) * num + den - 1n) / den).toString();
}

/** `Gas.Grant` tags: `grantee` may spend up to `limit` of the signer's gas, until `expires` (ms). */
export function gasGrantTags({ grantee, limit, expires = null, token = null }) {
  if (!ADDRESS.test(String(grantee ?? ''))) throw new Error(`Not an address: ${grantee}`);
  const tags = [
    { name: 'Action', value: 'Gas.Grant' },
    { name: 'Grantee', value: grantee },
    { name: 'Limit', value: gasAmount(limit, 'limit') },
  ];
  if (expires !== null && expires !== undefined) tags.push({ name: 'Expires', value: gasAmount(expires, 'expires') });
  if (token !== null && token !== undefined) {
    if (!ADDRESS.test(String(token))) throw new Error(`Not a token process: ${token}`);
    tags.push({ name: 'Token', value: token });
  }
  return tags;
}

/** `Gas.Revoke` tags. */
export function gasRevokeTags({ grantee }) {
  if (!ADDRESS.test(String(grantee ?? ''))) throw new Error(`Not an address: ${grantee}`);
  return [{ name: 'Action', value: 'Gas.Revoke' }, { name: 'Grantee', value: grantee }];
}

/**
 * The desk to pay on `node`: the one given, else the graph's, else the one the
 * node itself names in its price table (read when not passed in). The node is
 * the authority; a graph only saves the read.
 */
async function deskOf({ node, desk, graph, prices = null, fetch: fetchImpl }) {
  const listed = desk ?? gasDeskFor(node, graph ?? registeredGraph);
  if (ADDRESS.test(String(listed ?? ''))) return listed;
  const table = prices ?? await readGasPrices(node, fetchImpl ? { fetch: fetchImpl } : {});
  if (!ADDRESS.test(String(table?.desk ?? ''))) throw new Error(`Gas is not live on ${cleanNode(node) || 'this node'}`);
  return table.desk;
}

/**
 * Deposit gas: a PUSD `Transfer` to the desk on `node` (see `gasDepositTags`).
 * The token is the table's first `pay-order` entry unless `token` is given;
 * a desk the node itself does not name is refused, so a stale graph never pays
 * the wrong process. `send({ process, node, tags })` signs and sends it, and
 * what it returns is returned (the transfer's reply).
 */
export async function depositGas({
  node, amount, forWallets = null, amounts = null, pool = false,
  desk = null, token = null, prices = null, graph = null, send, fetch: fetchImpl,
}) {
  if (typeof send !== 'function') throw new Error('depositGas needs a send');
  const table = prices ?? await readGasPrices(node, fetchImpl ? { fetch: fetchImpl } : {});
  if (!table) throw new Error(`Gas is not live on ${cleanNode(node)}`);
  const to = await deskOf({ node, desk, graph, prices: table });
  if (table.desk && table.desk !== to) {
    throw new Error(`${cleanNode(node)} charges against desk ${table.desk}, not ${to}: refresh the graph`);
  }
  const pay = token ?? (Array.isArray(table['pay-order']) ? table['pay-order'][0] : null);
  if (!ADDRESS.test(String(pay ?? '')) || !table.tokens?.[pay]) {
    throw new Error(`${pay ?? 'No token'} is not a gas token on ${cleanNode(node)}`);
  }
  const tags = gasDepositTags({ desk: to, amount, forWallets, amounts, pool, minShare: gasMinShare(table, pay) });
  return send({ process: pay, node: cleanNode(node), tags });
}

/** Let `grantee` spend up to `limit` of the signer's gas on `node`. */
export async function grantGas({ node, grantee, limit, expires = null, token = null, desk = null, graph = null, send, fetch }) {
  if (typeof send !== 'function') throw new Error('grantGas needs a send');
  return send({ process: await deskOf({ node, desk, graph, fetch }), node: cleanNode(node), tags: gasGrantTags({ grantee, limit, expires, token }) });
}

/** Withdraw a grant made with `grantGas`. */
export async function revokeGas({ node, grantee, desk = null, graph = null, send, fetch }) {
  if (typeof send !== 'function') throw new Error('revokeGas needs a send');
  return send({ process: await deskOf({ node, desk, graph, fetch }), node: cleanNode(node), tags: gasRevokeTags({ grantee }) });
}
