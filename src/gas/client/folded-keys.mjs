/**
 * Per-account published state, FOLDED into bucket keys.
 *
 * Every message pays for the NUMBER of published keys (CLAUDE.md), so the
 * order book and the game-economy tokens do not publish one key per account.
 * Each family is `<prefix><n>`, one JSON object keyed by address; an address
 * absent from its bucket holds nothing there. One copy for every reader: the
 * SDK's orderbook and game clients, the MCP and the swarm.
 *
 * The VAULT and the PAIRS grow each family's bucket count with what it holds
 * (LINEAR HASHING, custody.lua "Folded published accounts"), a few KB a
 * bucket, and publish every family's geometry as `buckets`:
 * `{ "hash": "p31", "balances-": { "n0", "level", "split" }, "fills-": ... }`.
 * A reader reads `buckets` (absent: one bucket) and then
 * `foldedBucket(address, foldGeometry(raw, prefix))`:
 *
 *   h = the address's characters as a base-31 polynomial mod 1000000007
 *   m = n0 * 2^level;  n = h % m, or h % 2m when that is below `split`
 *
 *   vault                  `balances-<n>`  address -> free map
 *   pair                   `balances-<n>`  address -> account row (free, orders, fills, lp)
 *   pair                   `fills-<n>`     address -> the whole fill ring
 *
 * A TOKEN that publishes `buckets` (Rune and the berries, rune.lua) is read
 * the same way -- `readTokenAtoms`, `tokenBucketKey`. A token that publishes
 * none keeps a FIXED count: n is the sum of the address's first four bytes mod
 * TOKEN_BUCKETS (WIN, YAP and Rugless launch tokens are products/rugless
 * token.lua, RNG the rng repo's rng-token.lua):
 *
 *   token                  `balances-<n>`  address -> atoms ("<integer>")
 *
 * The venue still publishes `balance-<address>`.
 *
 * Plain `.mjs` with no imports, so anything can use it.
 */

export function foldedKey(prefix, address, buckets) {
  let sum = 0;
  for (let i = 0; i < 4 && i < address.length; i++) sum += address.charCodeAt(i);
  return `${prefix}${sum % buckets}`;
}

export const TOKEN_BUCKETS = 256;
export const tokenBalanceKey = (address) => foldedKey('balances-', address, TOKEN_BUCKETS);

/** The key a linear-hashed process publishes its bucket geometry under. */
export const FOLDS_KEY = 'buckets';
const FOLD_PRIME = 1000000007;
const ONE_BUCKET = Object.freeze({ n0: 1, level: 0, split: 0 });

/** The address's linear-hash value (the same as custody.lua `foldHash`). */
export function foldHash(address) {
  let h = 0;
  for (let i = 0; i < address.length; i++) h = (h * 31 + address.charCodeAt(i)) % FOLD_PRIME;
  return h;
}

/** One family's geometry from a `buckets` value (string or parsed), or null when it publishes none. */
function publishedGeometry(raw, prefix) {
  let value = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text.startsWith('{')) return null; // absent: the node's HTML page
    try { value = JSON.parse(text); } catch { return null; }
  }
  const family = value && typeof value === 'object' ? value[prefix] : null;
  if (!family || typeof family !== 'object') return null;
  const n0 = Number(family.n0); const level = Number(family.level); const split = Number(family.split);
  if (![n0, level, split].every(Number.isSafeInteger) || n0 < 1 || level < 0 || split < 0) return null;
  return { n0, level, split };
}

/** A vault's or pair's family geometry; one bucket when it publishes none yet. */
export function foldGeometry(raw, prefix = 'balances-') {
  return publishedGeometry(raw, prefix) ?? ONE_BUCKET;
}

/** A token's balance geometry, or null when it publishes none (a fixed-256 token). */
export function tokenGeometry(raw) {
  return publishedGeometry(raw, 'balances-');
}

/** The bucket `address` falls in under `geometry` (default: one bucket). */
export function foldedBucket(address, geometry = ONE_BUCKET) {
  let m = geometry.n0;
  for (let i = 0; i < geometry.level; i++) m *= 2;
  const h = foldHash(address);
  const b = h % m;
  return b < geometry.split ? h % (2 * m) : b;
}

export const vaultBalanceKey = (address, geometry) => `balances-${foldedBucket(address, geometry)}`;
export const pairBalanceKey = (address, geometry) => `balances-${foldedBucket(address, geometry)}`;
export const pairFillsKey = (address, geometry) => `fills-${foldedBucket(address, geometry)}`;

/**
 * `address`'s entry in a linear-hashed family (`'balances-'`, `'fills-'`) of
 * one process: `read(key)` returns that process's raw value for a key. Reads
 * `buckets`, then the one bucket. null when absent from its bucket, undefined
 * when the bucket is unreadable.
 */
export async function readFolded(read, prefix, address) {
  // A process that has published no geometry yet has one bucket.
  const geometry = foldGeometry(await Promise.resolve().then(() => read(FOLDS_KEY)).catch(() => null), prefix);
  return bucketEntry(await read(`${prefix}${foldedBucket(address, geometry)}`), address);
}

/** `address`'s balance bucket key under a token's raw `buckets` value. */
export function tokenBucketKey(address, bucketsRaw) {
  const geometry = tokenGeometry(bucketsRaw);
  return geometry ? `balances-${foldedBucket(address, geometry)}` : tokenBalanceKey(address);
}

/**
 * Atoms `address` holds at one token, as a decimal string: `read(key)`
 * returns that token's raw published value for a key (null when absent).
 * Reads `buckets`, then the one bucket. null when the bucket is unreadable.
 */
export async function readTokenAtoms(read, address) {
  const key = tokenBucketKey(address, await read(FOLDS_KEY));
  return tokenAtomsFrom(await read(key), address);
}

/** A bucket's raw published value (string or parsed) as an object, or null. */
export function bucketObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text.startsWith('{')) return null; // an absent key is the node's HTML page
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** `address`'s entry in a bucket's raw value; undefined when the bucket is unreadable. */
export function bucketEntry(raw, address) {
  const bucket = bucketObject(raw);
  return bucket ? (bucket[address] ?? null) : undefined;
}

/**
 * Atoms a token (Rune, a berry, PUSD...) holder has, as a decimal string, from the raw
 * value of its bucket (`tokenBucketKey`): absent from the bucket is
 * "0", an unreadable bucket is null.
 */
export function tokenAtomsFrom(raw, address) {
  const entry = bucketEntry(raw, address);
  if (entry === undefined) return null;
  if (entry === null) return '0';
  return /^\d+$/.test(String(entry)) ? String(entry) : null;
}
