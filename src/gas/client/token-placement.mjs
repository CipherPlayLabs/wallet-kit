/**
 * Where a token's balances are read, and in what shape.
 *
 * A token is current only on the node that schedules it; another node's copy
 * lags by its archive recompute. Rune, the berries and PUSD L1 are scheduled
 * with the venue (the market node). The protocol tokens are not: RNG on the
 * rng node, WIN (Rugless) and YAP on the public node -- the graph's
 * `protocolNodes` (graph-sync.mjs `protocolNodeFields`, "" when it is the
 * game's own node).
 *
 * Three layouts live side by side, on purpose: third parties launch tokens on
 * upstream lua@5.3a, and the token standard is not final.
 *
 *   bucket  `balances-<n>` (folded-keys.mjs `tokenBalanceKey`): the lua-patch
 *           tokens -- Rune, the berries, RNG, WIN, YAP, every Rugless launch --
 *           and PUSD with its ledgers
 *   map     one `balances` map: LEGACY (Rugless's token.lua on lua@5.3a, the
 *           book's stand-in for a stranger's token), and any aos token
 *   key     `balance-<address>`: no token the graph names; a stranger's token
 *   probe   a token the graph does not name: bucket, then map, then key
 *
 * There is no `Balance` message fallback: a read never spends a slot
 * (CLAUDE.md). A token none of the three layouts answers for is unreadable.
 *
 * Plain `.mjs`, importing only folded-keys, so it runs under `node --test`.
 */
import { FOLDS_KEY, tokenBalanceKey, tokenBucketKey } from './folded-keys.mjs';

/** The `balances-<n>` bucket holding `address` on a folded token (folded-keys.mjs). */
export { tokenBalanceKey };

/** `{ node, shape: 'bucket' | 'map' | 'key' | 'probe' }` for `token` under `graph`. Pure. */
export function tokenPlacement(graph, token) {
  const p = graph?.processes ?? {};
  const at = graph?.protocolNodes ?? {};
  const market = graph?.marketNode || graph?.node || '';
  if (!token) return { node: market, shape: 'probe' };
  if (token === p.rng?.token) return { node: at.rng || market, shape: 'bucket' };
  if (token === p.rugless?.winToken) return { node: at.rugless || market, shape: 'bucket' };
  if (token === p.yap?.token) return { node: at.yap || market, shape: 'bucket' };
  if (token === p.yap?.legacyToken) return { node: at.yap || market, shape: 'map' };
  if (token === p.rune || Object.values(p.berries ?? {}).includes(token)) return { node: market, shape: 'bucket' };
  if (token === p.pusd || token === p.pusdLedger || (p.pusdLedgers ?? []).some((ledger) => ledger?.id === token)) {
    return { node: market, shape: 'bucket' };
  }
  return { node: market, shape: 'probe' };
}

const LAYOUTS = { bucket: ['bucket'], map: ['map'], key: ['key'], probe: ['bucket', 'map', 'key'] };

const objectOf = (raw) => {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) return null; // absent: null or the node's HTML
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
};
const atomsOf = (value) => {
  if (value === undefined || value === null) return '0';
  const text = String(value).trim().replace(/^"(.*)"$/, '$1');
  return /^\d+$/.test(text) ? text : null;
};

/**
 * Atoms `address` holds, as a decimal string, in `shape`, through
 * `readKey(key)`: the raw published value, or null / a throw when absent or
 * unreadable. Returns `{ atoms, layout }`, `layout` being the one that
 * answered so a caller can remember it for a `probe` token. An address absent
 * from a readable bucket or map holds "0". Nothing readable is
 * `{ atoms: null, layout: null }`, never a confident zero.
 */
export async function readHeldAtoms(shape, readKey, address) {
  // A throw is unreadable (undefined); null is genuinely absent.
  const read = async (key) => { try { return await readKey(key); } catch { return undefined; } };
  for (const layout of LAYOUTS[shape] ?? LAYOUTS.probe) {
    if (layout === 'key') {
      const raw = await read(`balance-${address}`);
      // A key token publishes `balance-<address>` once the account moves, so
      // an absent key there is zero; to a probe it is not an answer.
      if (raw === null && shape === 'key') return { atoms: '0', layout };
      const atoms = raw === null || raw === undefined ? null : atomsOf(raw);
      if (atoms !== null) return { atoms, layout };
      continue;
    }
    // A bucket token publishes its geometry as `buckets` (Rune and the berries);
    // one that does not is read by the fixed-256 rule.
    const key = layout === 'bucket' ? tokenBucketKey(address, (await read(FOLDS_KEY)) ?? null) : 'balances';
    const container = objectOf(await read(key));
    // A readable bucket or map is the token's answer: absent from it is zero.
    // (A folded token's `balances` map is only a checkpoint, so a bucket
    // without the address must not fall through to it.)
    if (container) {
      if (container[address] === undefined || container[address] === null) return { atoms: '0', layout };
      const atoms = atomsOf(container[address]);
      if (atoms !== null) return { atoms, layout };
    }
  }
  return { atoms: null, layout: null };
}
