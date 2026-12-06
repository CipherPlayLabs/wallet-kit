/**
 * Paying for your own reads (paralith-mono docs/plans/GAS_CHAIN_BILLING.md,
 * "Paying for your own reads"). Mirrors @runerealm/ao's read-signer.
 *
 * A node charges a read unless its desk lists the path in `free-reads` (the
 * feeds every viewer shares). A charged read is paid by whoever signs it, so
 * a site signs its viewer's own-data reads -- with a session key, never the
 * wallet, so reading never opens a popup. The key lives in this browser, has
 * no deposit of its own, and spends from ONE gas grant the user signed to it
 * (one wallet popup); the grant's limit bounds what the key can ever cost the
 * user, and it expires with the key. When the grant runs low, the user is
 * asked once more.
 *
 * Nothing is signed while the node's `read` price is 0: an unsigned read is
 * then as free as a signed one, and the grant is never asked for.
 */
import { grantGas, readGasAccount, readGasPrices, revokeGas } from './gas.mjs';

/** What one grant lets the session key spend, in PUSD units (2,000 reads at 1). */
export const READ_GRANT_UNITS = 2000;
/** Ask for a new grant when less than this is left. */
export const READ_GRANT_LOW = 200;
/** A session key, and its grant, last a day. */
export const READ_KEY_TTL_MS = 24 * 60 * 60 * 1000;
/** After a grant is asked for, however it went, how long before it is asked for again. */
export const READ_GRANT_RETRY_MS = 10 * 60 * 1000;

const segments = (path) => String(path).split('?')[0].split('/').filter(Boolean);

/** gas-ledger@1.0's free-reads matcher: no query, segment by segment, `{process}`, a trailing `*` by prefix. */
export function matchesFreeRead(list, path, method = 'GET') {
  if (String(method).toUpperCase() === 'POST') return false;
  const segs = segments(path);
  return (list ?? []).some((e) => {
    const pat = segments(String(e.path).split('{process}').join(e.process ?? ''));
    return pat.length === segs.length && pat.every((p, i) => p === segs[i]
      || (p.endsWith('*') && segs[i].startsWith(p.slice(0, -1))));
  });
}

/** Whether a read of `path` costs anything unsigned is refused for: `read` above 0 and not listed. */
export function readNeedsSignature(prices, path) {
  return Number(prices?.classes?.read ?? 0) > 0 && !matchesFreeRead(prices?.['free-reads'], path);
}

/** A fresh session key: an RSA-PSS JWK (2048 bits, as a browser spawn uses). */
export async function newReadKey(subtle = globalThis.crypto.subtle) {
  const pair = await subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-512' },
    true, ['sign', 'verify'],
  );
  return subtle.exportKey('jwk', pair.privateKey);
}

// httpsig (RFC 9421) as HyperBEAM v0.11 encodes a one-header message, with
// WebCrypto only: the same bytes rune-ao's codec port produces for it.
const enc = new TextEncoder();
const b64std = (bytes) => btoa(String.fromCharCode(...bytes));
const b64url = (bytes) => b64std(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sha256 = async (bytes, subtle) => new Uint8Array(await subtle.digest('SHA-256', bytes));

/** An RSA key's Arweave address: the SHA-256 of its modulus. */
export async function addressOf(n, subtle = globalThis.crypto.subtle) {
  return b64url(await sha256(b64urlDec(n), subtle));
}

/** The v0.11 committer URI of an address. */
function committerUri(address) {
  const lower = address.toLowerCase().replace(/_/g, '-');
  let mask = 0n;
  for (const c of address) mask = (mask << 1n) | ((c >= 'A' && c <= 'Z') || c === '_' ? 1n : 0n);
  return 'uri-did-ar-' + lower + (mask << 3n).toString(36).padStart(9, '0');
}

/**
 * The headers that sign a read of `path` with `jwk`: an httpsig commitment
 * over an `x-read` header carrying the path. The node names the payer from
 * it (a commitment over the request's own path is refused on a GET).
 */
export async function signReadHeaders(jwk, path, subtle = globalThis.crypto.subtle) {
  const value = String(path).replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  const q = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const params = `("x-read");alg=${q('rsa-pss-sha512')};bundle=${q('true')}`
    + `;keyid=${q(committerUri(await addressOf(jwk.n, subtle)))};public-key=${q(jwk.n)}`;
  const base = enc.encode(`"x-read": ${value}\n"@signature-params": ${params}`);
  const key = await subtle.importKey('jwk', { ...jwk, alg: 'PS512', key_ops: ['sign'] },
    { name: 'RSA-PSS', hash: 'SHA-512' }, false, ['sign']);
  const signature = new Uint8Array(await subtle.sign({ name: 'RSA-PSS', saltLength: 64 }, key, base));
  const name = 'comm-' + b64url(await sha256(signature, subtle)).toLowerCase();
  return { 'x-read': value, signature: `${name}=:${b64std(signature)}:`, 'signature-input': `${name}=${params}` };
}

const cleanNode = (node) => String(node).replace(/\/+$/, '');

/**
 * A read signer for `account` on `node`, for `transport.setReadSigner`.
 * `send` is the wallet's write (it signs the one grant). Returns
 * `{ headersFor(url), address(), revoke() }`: `headersFor` answers null for a
 * read that needs no signature and for any URL on another node.
 */
export function createReadSigner({
  node, account, send, storage = globalThis.localStorage ?? null, subtle = globalThis.crypto?.subtle,
  fetch: fetchImpl = globalThis.fetch, grantUnits = READ_GRANT_UNITS, lowUnits = READ_GRANT_LOW,
  ttlMs = READ_KEY_TTL_MS, now = () => Date.now(), recheckMs = 30_000, grantWaitMs = 30_000,
}) {
  const base = cleanNode(node);
  const storeKey = `paralith-read-key:${base}:${account}`;
  let prices = null;
  let pricesAt = -Infinity;
  let key = null;
  let grantOkUntil = -Infinity;
  let grantPausedUntil = -Infinity;
  let granting = null;

  function storedKey() {
    try {
      const stored = JSON.parse(storage?.getItem(storeKey) ?? 'null');
      return stored?.jwk?.n ? stored : null;
    } catch {
      return null;
    }
  }

  async function table() {
    if (now() - pricesAt > 60_000) {
      prices = await readGasPrices(base, { fetch: fetchImpl }).catch(() => prices);
      pricesAt = now();
    }
    return prices;
  }

  async function sessionKey() {
    if (key && key.expires - now() > 60 * 60 * 1000) return key;
    const stored = storedKey();
    if (stored && stored.expires - now() > 60 * 60 * 1000) key = stored;
    if (!key || key.expires - now() <= 60 * 60 * 1000) {
      key = { jwk: await newReadKey(subtle), expires: now() + ttlMs };
      key.address = await addressOf(key.jwk.n, subtle);
      storage?.setItem(storeKey, JSON.stringify(key));
      grantOkUntil = -Infinity;
    }
    key.address ??= await addressOf(key.jwk.n, subtle);
    return key;
  }

  /** The grant from `account` to the key, as the node sees it: `{ limit, spent, expires }` or null. */
  async function grantOf(k) {
    const view = await readGasAccount(base, k.address, { fetch: fetchImpl });
    const g = (view?.['grants-received'] ?? []).find((r) => r.granter === account
      && (Number(r.expires ?? 0) === 0 || Number(r.expires) > now()));
    return g ? { limit: Number(g.limit), spent: Number(g.spent ?? 0) } : null;
  }

  async function ensureGrant(k) {
    if (now() < grantOkUntil) return;
    granting ??= (async () => {
      const g = await grantOf(k);
      if (g && g.limit - g.spent >= lowUnits) {
        grantOkUntil = now() + recheckMs;
        grantPausedUntil = -Infinity;
        return;
      }
      // One popup, then none for a while whatever came of it: a grant on its
      // way is never sent twice, and a declined one is not asked again at once.
      if (now() < grantPausedUntil) throw new Error('The read grant is on its way or was declined');
      grantPausedUntil = now() + READ_GRANT_RETRY_MS;
      // One wallet popup: a grant (or a raised one -- a grant's spend runs on) to the key.
      await grantGas({ node: base, desk: (await table())?.desk ?? null, grantee: k.address,
        limit: (g?.spent ?? 0) + grantUnits, expires: k.expires, send });
      for (const started = now(); now() - started < grantWaitMs;) {
        const seen = await grantOf(k);
        if (seen && seen.limit - seen.spent >= lowUnits) {
          grantOkUntil = now() + recheckMs;
          grantPausedUntil = -Infinity;
          return;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error('The read grant was sent but the node has not seen it yet');
    })().finally(() => { granting = null; });
    return granting;
  }

  return {
    async headersFor(url) {
      if (!String(url).startsWith(`${base}/`)) return null;
      const path = String(url).slice(base.length);
      if (!readNeedsSignature(await table(), path)) return null;
      const k = await sessionKey();
      await ensureGrant(k);
      return signReadHeaders(k.jwk, path, subtle);
    },
    address: () => key?.address ?? null,
    /** Withdraw the key's grant (a wallet popup) and forget the key. */
    async revoke() {
      key ??= storedKey();
      if (key) key.address ??= await addressOf(key.jwk.n, subtle);
      if (key) await revokeGas({ node: base, desk: (await table())?.desk ?? null, grantee: key.address, send });
      storage?.removeItem(storeKey);
      key = null;
      grantOkUntil = -Infinity;
    },
  };
}
