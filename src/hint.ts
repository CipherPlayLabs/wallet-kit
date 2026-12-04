/**
 * The cross-site hint: which wallet and address this person last connected,
 * shared by every site under one parent domain.
 *
 * What it can and cannot do, because wallets authorise per ORIGIN:
 *
 *  - game.example.com and trade.example.com are different
 *    origins. A wallet that trusts one does not trust the other, so no site can
 *    connect a wallet on another's behalf. What a sibling CAN do is know which
 *    wallet to try: a cookie on `.example.com` is readable by all of
 *    them. With it a site tries that wallet silently (it answers only if it
 *    already trusts this origin) and otherwise offers it as a one-click
 *    Reconnect.
 *  - example.org is another site entirely. A cookie cannot be
 *    scoped across registrable domains, and a third-party iframe's storage is
 *    partitioned by every current browser, so there is nothing to share.
 *    They fall back to the wallet's own per-origin memory.
 *
 * Only public data goes in: a wallet id, a public address and a display name.
 * No key material, ever, and a browser key is not portable at all (its key
 * lives in this origin's IndexedDB), so it is never written here.
 */
import type { Hint } from './types';

export const HINT_COOKIE = 'pw_wallet';
const YEAR = 60 * 60 * 24 * 365;

/** The parent domain a host shares hints under, or null when it shares none. */
export function hintDomain(host: string, domains: readonly string[]): string | null {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const d of domains) {
    const domain = d.toLowerCase().replace(/^\./, '');
    if (h === domain || h.endsWith(`.${domain}`)) return domain;
  }
  return null;
}

const SAFE = /^[A-Za-z0-9._:\- ]{1,64}$/;
const ADDRESS = /^[A-Za-z0-9_\-:x]{20,90}$/;

export function parseHints(cookie: string): Record<string, Hint> {
  const raw = cookie.split(/;\s*/).find((part) => part.startsWith(`${HINT_COOKIE}=`));
  if (!raw) return {};
  try {
    const value = JSON.parse(decodeURIComponent(raw.slice(HINT_COOKIE.length + 1)));
    const out: Record<string, Hint> = {};
    if (!value || typeof value !== 'object') return out;
    for (const [chain, hint] of Object.entries(value as Record<string, Partial<Hint>>)) {
      if (!SAFE.test(chain) || !hint || typeof hint !== 'object') continue;
      const { id, address, name } = hint;
      if (typeof id !== 'string' || !SAFE.test(id)) continue;
      if (typeof address !== 'string' || !ADDRESS.test(address)) continue;
      out[chain] = { id, address, name: typeof name === 'string' && SAFE.test(name) ? name : id };
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeHints(hints: Record<string, Hint>, domain: string | null, secure: boolean): string {
  const empty = Object.keys(hints).length === 0;
  const value = encodeURIComponent(JSON.stringify(hints));
  return [
    `${HINT_COOKIE}=${empty ? '' : value}`,
    domain ? `Domain=.${domain}` : '',
    'Path=/',
    `Max-Age=${empty ? 0 : YEAR}`,
    'SameSite=Lax',
    secure ? 'Secure' : '',
  ].filter(Boolean).join('; ');
}

/** The hints a page can read now (empty off the shared domains, or with cookies blocked). */
export function readHints(domains: readonly string[]): Record<string, Hint> {
  if (typeof document === 'undefined' || !hintDomain(location.hostname, domains)) return {};
  try { return parseHints(document.cookie); } catch { return {}; }
}

export function writeHint(domains: readonly string[], chain: string, hint: Hint | null) {
  if (typeof document === 'undefined') return;
  const domain = hintDomain(location.hostname, domains);
  if (!domain) return;
  try {
    const hints = parseHints(document.cookie);
    if (hint) hints[chain] = hint; else delete hints[chain];
    // localhost cannot carry a Domain attribute; a host-only cookie still works there.
    const scope = domain === 'localhost' ? null : domain;
    document.cookie = serializeHints(hints, scope, location.protocol === 'https:');
  } catch { /* cookies blocked: nothing to share */ }
}
