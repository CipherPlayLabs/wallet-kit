/**
 * Extending the wallet menu.
 *
 * The kit draws the account, Copy address, Switch wallet, Gas and Disconnect.
 * Anything else a site wants in that menu (rewards, a walkthrough, an install
 * prompt) is an EXTENSION: a component anywhere under <WalletKit> registers
 * rows, and a line under the button, for as long as it is mounted.
 *
 *   function Tour() {
 *     useWalletExtension('tour', { items: [{ id: 'tour', label: 'Show me around', run: start }] });
 *     return null;
 *   }
 *
 * Gas registers itself the same way, so a third party's extension has exactly
 * the reach the kit's own does.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';

export interface WalletMenuItem {
  /** Unique within the menu; a second item with the same id replaces the first. */
  id: string;
  label: string;
  /** An inline SVG or any node; a dot when absent. */
  icon?: ReactNode;
  /** Right-aligned detail ("1,204 actions"). */
  detail?: ReactNode;
  tone?: 'warn' | 'bad';
  /** Lower first. The kit's Gas row is 100; extensions default to 500. */
  order?: number;
  /** Either an action... */
  run?(): unknown;
  /** ...or a link. */
  href?: string;
  /** Open `href` in a new tab. */
  external?: boolean;
}

export interface WalletExtension {
  items?: readonly WalletMenuItem[];
  /** Drawn under the wallet button while its menu is closed (a prompt, a badge). */
  under?: ReactNode;
}

type Listener = () => void;

/** Holds what is registered; only the wallet button subscribes, so registering never re-renders the registrant. */
export interface ExtensionRegistry {
  set(id: string, extension: WalletExtension): void;
  remove(id: string): void;
  subscribe(listener: Listener): () => void;
  snapshot(): ExtensionSnapshot;
}

export interface ExtensionSnapshot { items: WalletMenuItem[]; under: ReactNode[] }

const EMPTY: ExtensionSnapshot = { items: [], under: [] };

export function createExtensionRegistry(): ExtensionRegistry {
  const entries = new Map<string, WalletExtension>();
  const listeners = new Set<Listener>();
  let current = EMPTY;
  const rebuild = () => {
    const byId = new Map<string, WalletMenuItem>();
    for (const ext of entries.values()) for (const item of ext.items ?? []) byId.set(item.id, item);
    const items = [...byId.values()].sort((a, b) => (a.order ?? 500) - (b.order ?? 500) || a.id.localeCompare(b.id));
    const under = [...entries.values()].map((e) => e.under).filter((u) => u != null && u !== false);
    current = items.length || under.length ? { items, under } : EMPTY;
    for (const l of listeners) l();
  };
  return {
    set(id, extension) { entries.set(id, extension); rebuild(); },
    remove(id) { if (entries.delete(id)) rebuild(); },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => current,
  };
}

export const ExtensionContext = createContext<ExtensionRegistry | null>(null);

// useLayoutEffect warns under a server renderer; nothing registers there anyway.
const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Add `extension` to the wallet menu while the calling component is mounted.
 * Pass null to add nothing. Outside a <WalletKit> it does nothing.
 */
export function useWalletExtension(id: string, extension: WalletExtension | null): void {
  const registry = useContext(ExtensionContext);
  const latest = useRef(extension);
  latest.current = extension;
  useIsoLayoutEffect(() => {
    if (!registry) return;
    if (latest.current) registry.set(id, latest.current);
    else registry.remove(id);
  });
  useIsoLayoutEffect(() => () => registry?.remove(id), [registry, id]);
}

/** What every extension has registered, for drawing the menu. */
export function useWalletExtensions(): ExtensionSnapshot {
  const registry = useContext(ExtensionContext);
  return useSyncExternalStore(
    registry?.subscribe ?? noopSubscribe,
    registry?.snapshot ?? emptySnapshot,
    emptySnapshot,
  );
}

const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY;
