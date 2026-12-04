/**
 * The AO signer: one module-wide wallet, whichever provider it came from --
 * Wander or any ArConnect-compatible extension, Gleam, PermawebOS, or a key
 * kept in this browser. `aoSource()` drives this module; your transport signs
 * with `getWallet()`, so the button and the transport always agree on who is
 * signing.
 *
 * The surface is the ArConnect one: identify an address, sign ANS-104 data
 * items, and sign a base-layer transaction. Call `configureWallet` once, before
 * connecting, to name your app and namespace what it stores.
 *
 * The local wallet is a real RSA-4096 Arweave JWK. It is stored in IndexedDB,
 * not a cookie: cookies are limited to roughly 4 KB, are sent with HTTP
 * requests, and are the wrong place for private key material. IndexedDB keeps
 * it origin-scoped and out of request headers. It is still an automatically
 * signing hot wallet, so the chooser describes it as a play wallet and offers
 * a recovery-key download as soon as it is created.
 */

export type WalletProviderId = 'injected' | 'permaweb' | 'gleam' | 'local';

export type DataItemInput = {
  data: string | Uint8Array;
  target?: string;
  anchor?: string;
  tags?: Array<{ name: string; value: string }>;
};

type SignedTransaction = {
  id: string;
  owner: string;
  reward?: string;
  tags?: any[];
  signature: string;
};

export type ArweaveWallet = {
  walletName?: string;
  walletVersion?: string;
  connect(permissions: string[], appInfo?: object): Promise<void>;
  disconnect(): Promise<void>;
  getActiveAddress(): Promise<string>;
  getActivePublicKey?(): Promise<string>;
  getPermissions(): Promise<string[]>;
  signDataItem(item: DataItemInput): Promise<ArrayBuffer>;
  signature?(
    message: Uint8Array,
    algorithm: { name: 'RSA-PSS'; saltLength: number },
  ): Promise<Uint8Array>;
  sign?(transaction: any, options?: object): Promise<SignedTransaction>;
};

export type WalletConnection = {
  address: string;
  provider: WalletProviderId;
  providerName: string;
  /** True only on the first creation of a browser-local key. */
  created?: boolean;
};

export type WalletAvailability = {
  injected: { available: boolean; name: string };
  permaweb: { available: boolean; name: string };
  gleam: { available: boolean; name: string };
  local: { available: boolean; address: string | null };
};

export const PERMISSIONS = ['ACCESS_ADDRESS', 'ACCESS_PUBLIC_KEY', 'SIGN_TRANSACTION'];

const DB_VERSION = 1;
const STORE = 'keys';
const LOCAL_KEY = 'device-wallet';

/** `permissions`: what this site asks for on connect beyond PERMISSIONS, so its flows never prompt again. */
export type WalletConfiguration = { appName: string; storageNamespace: string; permissions: string[] };
let walletConfiguration: WalletConfiguration = {
  appName: 'AO app', storageNamespace: 'wallet-kit', permissions: [],
};

/** Everything a connect asks an extension for on this site. */
export const connectPermissions = () => [...new Set([...PERMISSIONS, ...walletConfiguration.permissions])];

/** The app name a wallet shows, and the namespace its key and choice are stored under. */
export function configureWallet(configuration: Partial<WalletConfiguration>) {
  const next = { ...walletConfiguration, ...configuration };
  if (!next.appName.trim()) throw new Error('Wallet appName is required.');
  if (!/^[a-z0-9-]+$/.test(next.storageNamespace)) {
    throw new Error('Wallet storageNamespace must contain only a-z, 0-9 and hyphens.');
  }
  if (selectedWallet && next.storageNamespace !== walletConfiguration.storageNamespace) {
    throw new Error('Configure the wallet namespace before connecting.');
  }
  walletConfiguration = next;
}

const dbName = () => `${walletConfiguration.storageNamespace}-wallet`;
const providerKey = () => `${walletConfiguration.storageNamespace}.wallet-provider`;

type StoredWallet = { jwk: JsonWebKey; address: string; createdAt: number };

let selectedWallet: ArweaveWallet | null = null;
let selectedProvider: WalletProviderId | null = null;

const inBrowser = () => typeof window !== 'undefined';

function injectedWallet(): ArweaveWallet | null {
  if (!inBrowser()) return null;
  return (window as unknown as { arweaveWallet?: ArweaveWallet }).arweaveWallet ?? null;
}

/**
 * Wallets that inject under a name of their own, so they coexist with Wander's
 * `arweaveWallet`: each speaks the same API and announces itself with an event.
 * Gleam takes `arweaveWallet` only on a site its user picked it for.
 */
const NAMED = {
  permaweb: { global: 'permawebConnect', event: 'permawebConnectLoaded', name: 'PermawebOS' },
  gleam: { global: 'gleam', event: 'gleamWalletLoaded', name: 'Gleam' },
} as const;
type NamedProvider = keyof typeof NAMED;
const isNamed = (provider: string | null): provider is NamedProvider => provider === 'permaweb' || provider === 'gleam';

function namedWallet(provider: NamedProvider): ArweaveWallet | null {
  if (!inBrowser()) return null;
  return (window as unknown as Record<string, ArweaveWallet | undefined>)[NAMED[provider].global] ?? null;
}

/**
 * `localStorage`, but never a throw.
 *
 * `typeof window !== 'undefined'` does not mean storage exists or may be read.
 * Safari's private mode and any context with site data blocked raise on the
 * ACCESS itself, and a non-browser host that defines `window` for its own
 * reasons has no storage at all -- which is exactly what `e2e.mjs` does, since
 * it needs somewhere to hang `arweaveWallet`.
 *
 * This matters far more than remembering a preference: `activeAddress` restores
 * the wallet before every signed action, so a throw in here did not degrade a
 * convenience, it failed the write. The e2e journey died at the first attack on
 * `Cannot read properties of undefined (reading 'getItem')`, and a real player
 * with site data blocked would have seen the same on every action.
 *
 * Forgetting which provider was used is the correct degraded behaviour: the
 * connect flow asks again.
 */
function storage(): Storage | null {
  if (!inBrowser()) return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * The wallet this person last chose here, `'off'` once they disconnected, or
 * null when they never chose. A disconnect is remembered as a choice: without
 * it, leaving a browser key with Wander still granted brought Wander back on
 * the next load.
 */
function providerPreference(): WalletProviderId | 'off' | null {
  let value: string | null = null;
  try {
    value = storage()?.getItem(providerKey()) ?? null;
  } catch {
    return null;
  }
  return value === 'injected' || isNamed(value) || value === 'local' || value === 'off' ? value : null;
}

function rememberProvider(provider: WalletProviderId | 'off') {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(providerKey(), provider);
  } catch {
    // A full or read-only quota must not fail the action that triggered it.
  }
}

function openWalletDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!inBrowser() || !window.indexedDB) {
      reject(new Error('This browser cannot persist a local wallet.'));
      return;
    }
    const request = window.indexedDB.open(dbName(), DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open wallet storage.'));
  });
}

async function readStoredWallet(): Promise<StoredWallet | null> {
  const db = await openWalletDb();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(LOCAL_KEY);
      request.onsuccess = () => resolve((request.result as StoredWallet | undefined) ?? null);
      request.onerror = () => reject(request.error ?? new Error('Could not read the local wallet.'));
    });
  } finally {
    db.close();
  }
}

async function storeWallet(wallet: StoredWallet): Promise<void> {
  const db = await openWalletDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(wallet, LOCAL_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not save the local wallet.'));
      tx.onabort = () => reject(tx.error ?? new Error('Saving the local wallet was cancelled.'));
    });
  } finally {
    db.close();
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** A wallet address: base64url(sha256(n)). */
export async function addressFor(jwk: JsonWebKey): Promise<string> {
  if (!jwk.n) throw new Error('The wallet has no public key.');
  const digest = await crypto.subtle.digest('SHA-256', base64UrlToBytes(jwk.n));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function generateStoredWallet(): Promise<StoredWallet> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Secure browser cryptography is unavailable on this device.');
  }
  const pair = await crypto.subtle.generateKey({
    name: 'RSA-PSS',
    modulusLength: 4096,
    publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
    hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const wallet = { jwk, address: await addressFor(jwk), createdAt: Date.now() };
  await storeWallet(wallet);
  return wallet;
}

const importPrivateKey = (jwk: JsonWebKey) => crypto.subtle.importKey('jwk', jwk, {
  name: 'RSA-PSS', hash: 'SHA-256',
}, false, ['sign']);

/** Create the exact ANS-104 bytes HyperBEAM accepts from a browser-held JWK. */
export async function signDataItemWithJwk(
  jwk: JsonWebKey,
  input: DataItemInput,
): Promise<ArrayBuffer> {
  if (!jwk.n) throw new Error('The wallet has no public key.');
  // arbundles reads `Buffer` from the global scope; in a browser the site's
  // bundler supplies it (vite-plugin-node-polyfills and the like).
  const { Buffer } = globalThis as unknown as { Buffer: { from(bytes: Uint8Array): Uint8Array } };
  const { createData } = await import('@dha-team/arbundles');
  const privateKey = await importPrivateKey(jwk);
  // A structural arbundles Signer backed directly by WebCrypto. Avoiding the
  // package's PEM adapter matters in browsers: that adapter brings in Node's
  // ASN.1/crypto path even though WebCrypto can sign the bytes itself.
  const signer = {
    signatureType: 1,
    signatureLength: 512,
    ownerLength: 512,
    publicKey: Buffer.from(base64UrlToBytes(jwk.n)),
    sign: async (message: Uint8Array) => {
      const bytes = Uint8Array.from(message);
      return new Uint8Array(await crypto.subtle.sign({
        name: 'RSA-PSS', saltLength: 32,
      }, privateKey, bytes));
    },
  };
  const item = createData(input.data, signer, {
    target: input.target,
    anchor: input.anchor,
    tags: input.tags,
  });
  await item.sign(signer);
  // Copy into a plain ArrayBuffer. A Buffer's backing store can be larger than
  // its visible slice, which would append unrelated bytes to the item.
  return Uint8Array.from(item.getRaw()).buffer;
}

/**
 * The wallet a local key plays FOR, once that wallet has granted it
 * (DELEGATION.md). Reads are the principal's; signatures stay this key's, and
 * every message names the principal so the game knows which grant to check.
 */
let actingFor: string | null = null;

export function actFor(principal: string | null) {
  actingFor = principal;
}

/** A small ArConnect-compatible adapter around a persisted JWK. */
function localWallet(stored: StoredWallet): ArweaveWallet {
  return {
    walletName: `${walletConfiguration.appName} Browser Wallet`,
    walletVersion: '1',
    async connect() {},
    async disconnect() {},
    async getActiveAddress() { return actingFor ?? stored.address; },
    async getActivePublicKey() {
      if (!stored.jwk.n) throw new Error('The wallet has no public key.');
      return stored.jwk.n;
    },
    async getPermissions() { return [...PERMISSIONS]; },
    async signDataItem(input) {
      const tags = actingFor ? [...(input.tags ?? []), { name: 'Principal', value: actingFor }] : input.tags;
      return signDataItemWithJwk(stored.jwk, { ...input, tags });
    },
    async signature(message, algorithm) {
      const key = await importPrivateKey(stored.jwk);
      return new Uint8Array(await crypto.subtle.sign({
        name: 'RSA-PSS', saltLength: algorithm.saltLength,
      }, key, Uint8Array.from(message)));
    },
    async sign(transaction, options) {
      if (!stored.jwk.n) throw new Error('The wallet has no public key.');
      transaction.setOwner(stored.jwk.n);
      const payload = await transaction.getSignatureData();
      const key = await importPrivateKey(stored.jwk);
      const raw = await crypto.subtle.sign({
        name: 'RSA-PSS',
        saltLength: Number((options as { saltLength?: number } | undefined)?.saltLength ?? 32),
      }, key, payload);
      const id = await crypto.subtle.digest('SHA-256', raw);
      return {
        id: bytesToBase64Url(new Uint8Array(id)),
        owner: stored.jwk.n,
        reward: transaction.reward,
        tags: transaction.tags,
        signature: bytesToBase64Url(new Uint8Array(raw)),
      };
    },
  };
}

/**
 * A wallet whose key is held elsewhere (the Discord Activity: the link service
 * signs with the player's battle key). Once set it is the only wallet.
 */
let remote: ArweaveWallet | null = null;

export function setRemoteSigner(address: string, sign: (item: DataItemInput) => Promise<ArrayBuffer>) {
  remote = {
    walletName: 'Discord',
    async connect() {},
    async disconnect() {},
    async getActiveAddress() { return address; },
    async getPermissions() { return [...PERMISSIONS]; },
    signDataItem: sign,
  };
  selectedWallet = remote;
}

/*
  Wallet traffic happens when a person acts, never on its own.

  Wander answers every NEW `arweaveWalletLoaded` listener by calling
  getPermissions, getActiveAddress and getAllAddresses and dispatching the
  event again (its foreground-setup-wallet-sdk.ts patches
  Window.prototype.addEventListener to do it). A listener added in reaction to
  that event is therefore a loop: the shared wallet control did exactly that
  and kept Wander busy at ~70 calls a second for as long as a page was open.
  So a "loaded" event is listened for only while that wallet is ABSENT, once.

  And a wallet is asked who it is once: the answer stands until it fires
  `walletSwitch`, or until this page connects or disconnects. Every write used
  to ask twice more, queued behind whatever else was in flight.
*/

/** Bumped by connect, disconnect and walletSwitch: a read begun before one of them may not land after it. */
let epoch = 0;
/** The last answer, while nothing has superseded it. */
let known: WalletConnection | null = null;
/** The read in flight, shared by every caller. */
let reading: Promise<WalletConnection | null> | null = null;

function forgetAnswer() {
  epoch += 1;
  known = null;
  reading = null;
}

if (inBrowser()) window.addEventListener('walletSwitch', forgetAnswer);

/**
 * Call `onArrive` when a wallet that is not here yet injects itself. Nothing is
 * listened for when every wallet is already here (see above for why).
 */
export function onWalletArrival(onArrive: () => void): () => void {
  if (!inBrowser()) return () => undefined;
  const events = [
    injectedWallet() ? null : 'arweaveWalletLoaded',
    ...(Object.keys(NAMED) as NamedProvider[]).map((p) => (namedWallet(p) ? null : NAMED[p].event)),
  ].filter((name): name is string => name !== null);
  for (const name of events) window.addEventListener(name, onArrive, { once: true });
  return () => { for (const name of events) window.removeEventListener(name, onArrive); };
}

/** The wallet `find` returns, waiting up to `timeoutMs` for `event` if it has not injected yet. */
async function waitForWallet(find: () => ArweaveWallet | null, event: string, timeoutMs: number): Promise<ArweaveWallet | null> {
  const present = find();
  if (present || !inBrowser()) return present;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener(event, finish);
      resolve(find());
    };
    window.addEventListener(event, finish, { once: true });
    window.setTimeout(finish, timeoutMs);
  });
}

const waitForInjectedWallet = (timeoutMs = 900) => waitForWallet(injectedWallet, 'arweaveWalletLoaded', timeoutMs);
const waitForNamedWallet = (provider: NamedProvider, timeoutMs = 900) =>
  waitForWallet(() => namedWallet(provider), NAMED[provider].event, timeoutMs);

export function getWallet(): ArweaveWallet | null {
  // An injected wallet is the one installed NOW, not the object cached at the
  // last restore. Only `activeAddress()` refreshed that cache, and an Admin.*
  // write never calls it (it routes by PlayerId), so a host that installed the
  // owner after a player had signed got the owner's writes signed by the
  // player: "Not authorised" from every shard.
  if (selectedProvider === 'injected' && selectedWallet !== remote) {
    return injectedWallet() ?? selectedWallet;
  }
  return selectedWallet ?? injectedWallet() ?? namedWallet('permaweb');
}

export function getSelectedProvider(): WalletProviderId | null {
  return selectedProvider;
}

/**
 * What to call the extension on screen.
 *
 * ArConnect was renamed Wander, and the extension still reports `walletName:
 * "ArConnect"` — so every label built from it said ArConnect next to Wander's
 * own logo. The published name is the one people recognise; the old one is a
 * detail of the injected object, not something to show anybody.
 */
export function extensionLabel(name?: string | null): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return 'Wallet extension';
  return /^arconnect(\s|$)/i.test(trimmed) ? 'Wander' : trimmed;
}

export async function walletAvailability(): Promise<WalletAvailability> {
  const [extension, permaweb, gleam, stored] = await Promise.all([
    waitForInjectedWallet(250),
    waitForNamedWallet('permaweb', 250),
    waitForNamedWallet('gleam', 250),
    readStoredWallet().catch(() => null),
  ]);
  return {
    injected: {
      // Gleam in the `arweaveWallet` slot (its user picked it for this site)
      // is offered once, as Gleam.
      available: !!extension && !(gleam && (extension === gleam || extension.walletName === NAMED.gleam.name)),
      name: extensionLabel(extension?.walletName),
    },
    permaweb: {
      available: !!permaweb,
      name: NAMED.permaweb.name,
    },
    gleam: {
      available: !!gleam,
      name: NAMED.gleam.name,
    },
    local: { available: !!stored, address: stored?.address ?? null },
  };
}

export async function connectWallet(provider: WalletProviderId): Promise<WalletConnection> {
  forgetAnswer();
  const mine = epoch;
  const connection = await openWallet(provider);
  if (epoch === mine && connection.provider !== 'local') known = connection;
  return connection;
}

async function openWallet(provider: WalletProviderId): Promise<WalletConnection> {
  if (provider === 'local') {
    let stored = await readStoredWallet();
    const created = !stored;
    if (!stored) stored = await generateStoredWallet();
    selectedWallet = localWallet(stored);
    selectedProvider = 'local';
    rememberProvider('local');
    return {
      address: actingFor ?? stored.address,
      provider: 'local',
      providerName: 'Browser wallet',
      created,
    };
  }

  if (isNamed(provider)) {
    const { name } = NAMED[provider];
    const wallet = await waitForNamedWallet(provider);
    if (!wallet) throw new Error(`${name} was not detected in this browser.`);
    const granted = await wallet.getPermissions().catch(() => [] as string[]);
    const wanted = connectPermissions();
    if (!wanted.every((permission) => granted.includes(permission))) {
      await wallet.connect(wanted, { name: walletConfiguration.appName });
    }
    const address = await wallet.getActiveAddress();
    selectedWallet = wallet;
    selectedProvider = provider;
    rememberProvider(provider);
    return { address, provider, providerName: name };
  }

  const wallet = await waitForInjectedWallet();
  if (!wallet) throw new Error('No Arweave wallet extension was detected.');
  const granted = await wallet.getPermissions().catch(() => [] as string[]);
  const wanted = connectPermissions();
  if (!wanted.every((permission) => granted.includes(permission))) {
    await wallet.connect(wanted, { name: walletConfiguration.appName });
  }
  const address = await wallet.getActiveAddress();
  selectedWallet = wallet;
  selectedProvider = 'injected';
  rememberProvider('injected');
  return {
    address,
    provider: 'injected',
    providerName: extensionLabel(wallet.walletName),
  };
}

/** Restore only a provider the player previously chose (or an already-granted extension). */
/**
 * Whether a reload could reconnect someone: a remembered provider, or an
 * extension already injected. Synchronous, so a front door can show a
 * first-time visitor its pitch at once instead of waiting out `restoreWallet`.
 */
export function hasRememberedWallet(): boolean {
  const preferred = providerPreference();
  if (remote) return true;
  if (preferred === 'off') return false;
  return preferred !== null
    || (typeof window !== 'undefined' && !!(window as { arweaveWallet?: unknown }).arweaveWallet);
}

type Found = { wallet: ArweaveWallet; connection: WalletConnection; remember?: WalletProviderId };

/** Ask the remembered wallet who this is. No side effects: `restoreWallet` commits the answer. */
async function readWallet(): Promise<Found | null> {
  const preferred = providerPreference();
  if (preferred === 'off') return null;
  if (preferred === 'local') {
    const stored = await readStoredWallet().catch(() => null);
    if (!stored) return null;
    return {
      wallet: localWallet(stored),
      connection: { address: actingFor ?? stored.address, provider: 'local', providerName: 'Browser wallet' },
    };
  }

  if (isNamed(preferred)) {
    const wallet = await waitForNamedWallet(preferred);
    if (!wallet) return null;
    const granted = await wallet.getPermissions().catch(() => [] as string[]);
    if (!granted.includes('ACCESS_ADDRESS')) return null;
    const address = await wallet.getActiveAddress().catch(() => null);
    if (!address) return null;
    return { wallet, connection: { address, provider: preferred, providerName: NAMED[preferred].name } };
  }

  const wallet = await waitForInjectedWallet();
  if (!wallet || (preferred && preferred !== 'injected')) return null;
  const granted = await wallet.getPermissions().catch(() => [] as string[]);
  if (!granted.includes('ACCESS_ADDRESS')) return null;
  const address = await wallet.getActiveAddress().catch(() => null);
  if (!address) return null;
  return {
    wallet,
    connection: { address, provider: 'injected', providerName: extensionLabel(wallet.walletName) },
    remember: 'injected',
  };
}

/**
 * The remembered wallet, silently (never a prompt). An extension is asked once
 * and its answer stands until it fires `walletSwitch` or this page connects or
 * disconnects; concurrent callers share one read; and a read that a connect,
 * disconnect or switch overtook never lands: its callers get the answer as of
 * now instead. A browser key is read from this origin's storage each time,
 * which costs no wallet call and keeps `actFor` current.
 */
export function restoreWallet(): Promise<WalletConnection | null> {
  if (remote) {
    const signer = remote;
    selectedWallet = signer;
    return signer.getActiveAddress()
      .then((address) => ({ address, provider: 'injected' as const, providerName: 'Discord' }));
  }
  if (known) return Promise.resolve(known);
  if (reading) return reading;
  const mine = epoch;
  const flight: Promise<WalletConnection | null> = readWallet().then((found) => {
    if (epoch !== mine) return restoreWallet();
    if (reading === flight) reading = null;
    if (!found) return null;
    selectedWallet = found.wallet;
    selectedProvider = found.connection.provider;
    if (found.remember) rememberProvider(found.remember);
    if (found.connection.provider !== 'local') known = found.connection;
    return found.connection;
  }, (reason) => {
    if (reading === flight) reading = null;
    throw reason;
  });
  reading = flight;
  return flight;
}

export async function activeAddress(): Promise<string | null> {
  return (await restoreWallet())?.address ?? null;
}

/**
 * Keep a page level with the remembered wallet, the way every site should:
 * restore it now, silently (never a prompt on load), and again whenever the
 * extension switches account or a wallet that was not here yet arrives. A
 * wallet that cannot be restored reports null; a disconnect stays a
 * disconnect. Returns the unsubscribe.
 *
 * Only the latest check reports, so an older, slower one can never put back
 * an address the wallet has since moved away from.
 */
export function followWallet(onChange: (connection: WalletConnection | null) => void): () => void {
  if (!inBrowser()) return () => undefined;
  let live = true;
  let latest = 0;
  const check = () => {
    const mine = ++latest;
    restoreWallet().catch(() => null).then((connection) => {
      if (live && mine === latest) onChange(connection);
    });
  };
  window.addEventListener('walletSwitch', check);
  const stopArrival = onWalletArrival(check);
  check();
  return () => {
    live = false;
    window.removeEventListener('walletSwitch', check);
    stopArrival();
  };
}

export async function disconnectWallet(): Promise<void> {
  forgetAnswer();
  const wallet = selectedWallet;
  const provider = selectedProvider;
  selectedWallet = null;
  selectedProvider = null;
  rememberProvider('off');
  // Disconnecting a device wallet means ending the session, not destroying
  // the only copy of its key. The saved identity remains selectable next time.
  if (provider === 'injected' || isNamed(provider)) {
    await wallet?.disconnect().catch(() => {});
  }
}

export async function downloadLocalWallet(): Promise<string> {
  const stored = await readStoredWallet();
  if (!stored) throw new Error('No browser wallet has been created yet.');
  const blob = new Blob([`${JSON.stringify(stored.jwk, null, 2)}\n`], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `arweave-keyfile-${stored.address}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return stored.address;
}
