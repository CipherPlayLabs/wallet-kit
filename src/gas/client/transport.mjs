/**
 * Writing to any HyperBEAM node from the browser: sign an ANS-104 item with
 * the wallet, schedule it on the node that runs the process, and read what
 * its slot answered.
 *
 *   sendSigned({ node, process, tags, data, signer })  -> slot
 *   readReply(node, process, slot)                     -> the slot's output data
 *   sendAndReply(...)                                  -> both
 *
 * The node is the PROCESS's node, not the site's: a move out of L1 is signed
 * here and sent to L1's node. Every write carries the `Gas-Limit` that node
 * estimates (gas.mjs `addGasLimit`). A node refusing it as busy (429, or 503
 * `hb-admission: busy`) is asked again within a budget; one refusing it for
 * gas throws `GasRequiredError`, announced so the wallet's gas dialog opens.
 *
 * `signer` is anything with ArConnect's `signDataItem` (the connected
 * wallet). Transport only: no React, no wallet state.
 */
import { addGasLimit, announceGasRequired, gasRequiredFrom } from './gas.mjs';

const cleanNode = (node) => String(node ?? '').trim().replace(/\/+$/, '');
const HTML = /^\s*</;

/** How long a write the node refuses as busy keeps being sent. */
export const ADMISSION_BUDGET_MS = 30_000;
/** How long `readReply` waits for the slot to compute. */
export const REPLY_MS = 60_000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const busy = (res) => res.status === 429
  || (res.status === 503 && String(res.headers?.get?.('hb-admission') ?? '').trim() === 'busy');

function retryAfter(res, attempt) {
  const text = String(res.headers?.get?.('retry-after') ?? '').trim();
  const asked = /^\d+$/.test(text) ? Number(text) * 1000 : 1000;
  const backoff = Math.min(8_000, 1_000 * 2 ** attempt);
  const ms = Math.max(asked, backoff);
  return Math.round(ms + Math.random() * ms / 2);
}

/** POST a signed item to `process`'s schedule on `node`; the slot it was given. */
export async function scheduleSigned({ node, process, signed, fetch: fetchImpl = globalThis.fetch, budgetMs = ADMISSION_BUDGET_MS, announce = true }) {
  const url = `${cleanNode(node)}/${process}~process@1.0/schedule`;
  const started = Date.now();
  let res;
  for (let attempt = 0; ; attempt += 1) {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/ans104', 'accept-bundle': 'true' },
      body: new Uint8Array(signed),
    });
    if (!busy(res)) break;
    const ms = retryAfter(res, attempt);
    if (Date.now() - started + ms > budgetMs) break;
    try { await res.arrayBuffer?.(); } catch { /* nothing to release */ }
    await wait(ms);
  }
  const gas = await gasRequiredFrom(res, { node: cleanNode(node), process });
  if (gas) throw announce ? announceGasRequired(gas) : gas;
  if (!res.ok) {
    const detail = res.headers?.get?.('details') || (await res.text().catch(() => '')).slice(0, 160);
    throw new Error(`${new URL(url).host} refused the message (${res.status}${detail && !HTML.test(detail) ? `: ${detail}` : ''}).`);
  }
  const slot = Number(res.headers?.get?.('slot'));
  if (!Number.isSafeInteger(slot) || slot < 0) throw new Error('The node accepted the message but named no slot.');
  return slot;
}

/**
 * Sign `{ target: process, tags, data }` with `signer` and schedule it on
 * `node`. `tags` is a list of `{ name, value }` or a plain object.
 */
export async function sendSigned({ node, process, tags, data = '', signer, fetch: fetchImpl = globalThis.fetch, budgetMs, onSigned }) {
  if (!signer || typeof signer.signDataItem !== 'function') throw new Error('Connect a wallet first.');
  const list = Array.isArray(tags) ? tags : Object.entries(tags ?? {}).map(([name, value]) => ({ name, value: String(value) }));
  const item = await addGasLimit({ target: process, tags: list, data }, { node: cleanNode(node), fetch: fetchImpl });
  const signed = await signer.signDataItem(item);
  onSigned?.();
  return scheduleSigned({ node, process, signed, fetch: fetchImpl, budgetMs });
}

/** A slot's output data as a value (the node's `{ ao-result: body }` envelope unwrapped). */
export function parseReply(text) {
  if (!text || HTML.test(text)) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const field = value['ao-result'];
    if (typeof field === 'string' && field in value) value = value[field];
    else if (Object.keys(value).length === 1 && 'body' in value) value = value.body;
  }
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try { value = JSON.parse(value); } catch { /* the text itself */ }
  }
  return value;
}

/**
 * `readReply` ran out of time. The message IS scheduled — it has a slot — so
 * the write happened; only its reply is unread. A caller that treats this as
 * "nothing was sent" and signs again sends the write twice.
 */
export class ReplyTimeoutError extends Error {
  constructor(slot, detail = '') {
    super(`No reply for slot ${slot} yet.${detail}`);
    this.name = 'ReplyTimeoutError';
    this.slot = slot;
  }
}

/** What `process` answered at `slot` on `node`, retried while the node computes it. */
export async function readReply(node, process, slot, { fetch: fetchImpl = globalThis.fetch, timeoutMs = REPLY_MS } = {}) {
  const until = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < until) {
    try {
      const res = await fetchImpl(`${cleanNode(node)}/${process}~process@1.0/compute&slot=${slot}/results/output/data`);
      if (res.ok) {
        const value = parseReply(await res.text());
        if (value && typeof value === 'object') return value;
      }
    } catch (err) { last = err; }
    await wait(800);
  }
  throw new ReplyTimeoutError(slot, last instanceof Error ? ` ${last.message}` : '');
}

/** `sendSigned`, then its reply. */
export async function sendAndReply(options) {
  const slot = await sendSigned(options);
  const reply = await readReply(options.node, options.process, slot, { fetch: options.fetch });
  return { slot, reply };
}
