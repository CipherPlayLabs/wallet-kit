/**
 * What the gas screens show, on top of the client helpers (`gas.mjs`).
 *
 * The rules -- what a write costs, what a balance buys, the deposit limits --
 * are `gas.mjs`'s and are not repeated here. This file only adds what a
 * screen needs: amounts parsed from and formatted for people, the pay token,
 * the header meter and a pool's days left.
 *
 * Integer-only: every amount is a token's base units as a BigInt.
 */
import { GAS_MAX_FOR, gasActions, gasDeskFor, gasInt, writePrice } from './gas.mjs';

/** At or under this many actions left the meter asks for a top-up. */
export const LOW = 20;

/** An integer from a JSON field (number or digit string) as a BigInt; 0n for anything else. */
export function toUnits(value) {
  if (typeof value === 'bigint') return value;
  return BigInt(gasInt(value) ?? 0);
}

/** Writes to `process` that `pusdUnits` buys, or null when writes are free (or unpriced). */
export function writesFor(pusdUnits, prices, process = null) {
  const price = writePrice(prices, { process });
  if (!price) return null;
  const n = toUnits(pusdUnits);
  return n <= 0n ? 0 : Number(n / BigInt(price));
}

function tokenRow(prices, id) {
  return id ? { id, ...prices.tokens[id], decimals: Number(prices.tokens[id].decimals ?? 6) } : null;
}

/** The PUSD row of the table: `{ id, symbol, decimals, rate }`, or null. */
export function pusdToken(prices) {
  const tokens = prices?.tokens ?? {};
  const order = [...(prices?.['pay-order'] ?? []), ...Object.keys(tokens)];
  return tokenRow(prices, order.find((t) => String(tokens[t]?.symbol ?? '').toUpperCase() === 'PUSD'));
}

/** The token a deposit is paid in: the first of `pay-order` the table describes (as `depositGas`). */
export function payToken(prices) {
  const tokens = prices?.tokens ?? {};
  return tokenRow(prices, (prices?.['pay-order'] ?? []).find((t) => tokens[t]) ?? Object.keys(tokens)[0]);
}

/** A token amount in PUSD units at its table rate (the inverse of `inToken`, rounded down). */
export function toPusdUnits(units, token) {
  const num = toUnits(token?.rate?.[0] ?? 1);
  const den = toUnits(token?.rate?.[1] ?? 1);
  return num <= 0n || den <= 0n ? 0n : (toUnits(units) * den) / num;
}

/** Writes one whole PUSD ($1) buys at these prices, or null. */
export function writesPerDollar(prices, process = null) {
  const pusd = pusdToken(prices);
  return pusd ? writesFor(10n ** BigInt(pusd.decimals), prices, process) : null;
}

/** "1.5" with 6 decimals -> 1500000n; null for anything that is not a positive amount. */
export function parseUnits(text, decimals) {
  const s = String(text ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] ?? '').length > decimals) return null;
  const units = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
  return units > 0n ? units : null;
}

/** Base units as a decimal string, trimmed to `maxFrac` places, with thousands separators. */
export function formatUnits(units, decimals, maxFrac = 2) {
  const n = toUnits(units);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const scale = 10n ** BigInt(decimals);
  const frac = (abs % scale).toString().padStart(decimals, '0').slice(0, maxFrac).replace(/0+$/, '');
  return `${neg ? '-' : ''}${(abs / scale).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}

const WALLET = /^[A-Za-z0-9_-]{43}$/;

/**
 * The wallets in free text (commas, spaces or lines), deduplicated, and
 * anything that is not one. `tooMany` past `GAS_MAX_FOR`, the most one
 * deposit can name.
 */
export function parseWallets(text) {
  const parts = String(text ?? '').split(/[\s,;]+/).filter(Boolean);
  const wallets = [];
  const bad = [];
  for (const p of parts) {
    if (!WALLET.test(p)) bad.push(p);
    else if (!wallets.includes(p)) wallets.push(p);
  }
  return { wallets, bad, tooMany: wallets.length > GAS_MAX_FOR };
}

/**
 * The node charges for real (`gas_mode` enforce). In shadow the account is
 * metered against a ledger nothing spends from, so its "low" is not a reason
 * to pay: player-facing balances and top-up prompts show only when this holds.
 */
export function gasEnforced(account) {
  return account?.mode === 'enforce';
}

/**
 * The header meter, or null when gas is not charged here (no account, no
 * prices, or a node not in enforce): `{ count, welcome, low, perDollar }`.
 * `count` is `gasActions`' total (Infinity when writes are free); `welcome`
 * is true while the welcome grant is all there is.
 */
export function meterState(account, prices, process = null) {
  if (!gasEnforced(account)) return null;
  const actions = gasActions(account, prices, { process });
  if (!actions) return null;
  return {
    count: actions.total,
    welcome: actions.own === 0 && actions.grants === 0 && actions.welcome > 0,
    low: actions.total <= LOW,
    perDollar: writesPerDollar(prices, process),
  };
}

/**
 * The node a top-up for a gas refusal pays: the node that refused (the
 * `GasRequiredError`'s `node`) when the graph names its desk, else null.
 * Never another node's desk: gas there does not change this node's answer.
 */
export function topUpNode(err, graph) {
  const node = String(err?.node ?? '').trim().replace(/\/+$/, '');
  return node && gasDeskFor(node, graph) ? node : null;
}

/** Days a pool lasts at its last 24 h burn, or null when nothing is burning. */
export function daysLeft(balance, burn24h) {
  const b = toUnits(balance);
  const burn = toUnits(burn24h);
  if (burn <= 0n) return null;
  if (b <= 0n) return 0;
  return Number((b * 10n) / burn) / 10;
}
