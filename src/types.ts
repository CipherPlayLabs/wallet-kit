/**
 * The shapes the wallet control is built from.
 *
 * A site passes in CHAINS (what to call a network and its mark) and SOURCES
 * (where that network's wallets come from). A source yields ADAPTERS, one per
 * wallet, and the kit drives them all through the same five verbs: connect
 * (loudly or silently), disconnect, watch, and optionally a network check and a
 * balance. Nothing in the kit knows what Wander, MetaMask or Phantom is.
 */

export interface ChainInfo {
  id: string;
  name: string;
  /** A `data:image/` mark; never a URL, so a logo can never make the page fetch. */
  icon?: string;
}

export interface WalletAction {
  label: string;
  run(): void | Promise<unknown>;
}

/** Shown once, right after a connect that made something worth keeping (a browser key's backup). */
export interface AfterConnect {
  title: string;
  body?: string;
  action: WalletAction;
}

export interface WalletAdapter {
  chain: string;
  id: string;
  name: string;
  icon?: string;
  /** False: listed with a Get link instead of a Connect. */
  installed: boolean;
  installUrl?: string;
  /** Adapters sharing a group hold one connection between them (AO's signer is one module-wide wallet). */
  group?: string;
  /** Try a silent restore even if this site never remembered it. The wallet decides; it never prompts. */
  restoreAlways?: boolean;
  /** Offer this wallet on sibling sites. False for a key that only exists in this origin's storage. */
  portable?: boolean;
  /** The accounts this wallet gives this site. `silent` never opens the wallet; it answers [] instead. */
  connect(silent: boolean): Promise<string[]>;
  disconnect(): Promise<void>;
  /** Follow account switches and lock/unlock. Returns the unsubscribe. */
  watch?(onAccounts: (accounts: string[]) => void): () => void;
  /** The network the site needs this wallet on. */
  network?: {
    name: string;
    check(): Promise<boolean>;
    switch(): Promise<void>;
    watch?(onChange: () => void): () => void;
  };
  /** A cheap native-balance read, already formatted ("0.0123 ETH"). */
  balance?(address: string): Promise<string | null>;
  /** Extra rows for the account menu (Download backup, ...). */
  actions?(address: string): WalletAction[];
  afterConnect?(): AfterConnect | null;
}

export interface WalletSource {
  chain: string;
  adapters(): WalletAdapter[] | Promise<WalletAdapter[]>;
  /** Wallets announce late; call back whenever the list may have changed. */
  subscribe?(onChange: () => void): () => void;
}

/** A wallet's public face, without its verbs: what the hub API calls an option. */
export interface WalletOption { chain: string; id: string; name: string; icon?: string }
export interface Session extends WalletOption { accounts: string[] }
/** One signing identity: which wallet, which of its accounts. */
export interface Pick { id: string; address: string }
export interface Account extends Pick { name: string; icon?: string }

export type FailureKind = 'rejected' | 'locked' | 'missing' | 'network' | 'error';
export interface Failure { chain: string; id: string; kind: FailureKind; message: string }

/** What a sibling site last connected, per chain (see hint.ts). */
export interface Hint { id: string; address: string; name: string }

export interface Theme {
  accent?: string;
  accentText?: string;
  surface?: string;
  raised?: string;
  text?: string;
  muted?: string;
  border?: string;
  good?: string;
  warn?: string;
  bad?: string;
  radius?: string;
  font?: string;
  mono?: string;
  backdrop?: string;
}

export interface AppBrand {
  name: string;
  /** An image url/data url, or a node (an inline SVG mark). */
  logo?: string | import('react').ReactNode;
  theme?: Theme;
}
