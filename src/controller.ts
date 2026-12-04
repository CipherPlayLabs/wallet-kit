/**
 * The wallet state every site shares: any number of wallets per chain, one
 * ACTIVE account per chain, remembered across reloads and offered across
 * sibling sites.
 *
 * Generalised over adapters: a site with only AO and a bridge signing on
 * several chains at once run the same code.
 *
 * Reload: what was connected is restored SILENTLY (no wallet ever opens on
 * load). A remembered wallet that answers nothing is LOCKED and is picked up
 * when it unlocks. Sources are re-read whenever a late extension registers.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { classify, messageOf } from './errors';
import { readHints, writeHint } from './hint';
import type {
  Account, AfterConnect, AppBrand, ChainInfo, Failure, Hint, Pick, Session, WalletAdapter, WalletOption, WalletSource,
} from './types';

export interface WalletKitConfig {
  app: AppBrand;
  chains: readonly ChainInfo[];
  /** Read once per set of chains: a source made anew each render is not re-read, so make them at module scope. */
  sources: readonly WalletSource[];
  /** localStorage key for what this site remembers. */
  storageKey: string;
  /** Parent domains whose sites share a last-used-wallet hint (see hint.ts). */
  hintDomains?: readonly string[];
  /** A person connected (not a silent restore). */
  onConnect?(chain: string, account: Account): void;
  /** Your analytics. `identify` follows the AO account, restores included; `track` hears connect and disconnect. */
  analytics?: WalletAnalytics;
  onDisconnect?(chain: string): void;
}

export interface WalletAnalytics {
  identify?(address: string): void;
  reset?(): void;
  track?(event: 'wallet_connected' | 'wallet_disconnected', props: { chain: string; wallet: string }): void;
}

interface Saved {
  /** With the wallet's name and mark, so a reload draws it before the wallet is discovered. */
  sessions: { chain: string; id: string; name?: string; icon?: string }[];
  active: Partial<Record<string, Pick>>;
  /** Chains this person disconnected here: a sibling's hint does not reconnect them silently. */
  off?: string[];
}

/** How long a remembered wallet may take to come back before the page offers Connect instead. */
export const RESTORE_MS = 3000;

const keyOf = (chain: string, id: string) => `${chain}:${id}`;
const optionOf = (a: WalletAdapter): WalletOption => ({ chain: a.chain, id: a.id, name: a.name, icon: a.icon });

export function useWalletKit(config: WalletKitConfig) {
  const cfg = useRef(config);
  cfg.current = config;
  const { storageKey } = config;
  // Compared by what they say, not by identity: a site may build these inline
  // every render, and a new array each time would restart the silent restore
  // (and its RESTORE_MS timer) forever.
  const chainsKey = config.chains.map((c) => `${c.id}\u0000${c.name}\u0000${c.icon ?? ''}`).join('\u0001');
  const chains = useMemo(() => config.chains, [chainsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const sourcesKey = config.sources.map((s) => s.chain).join('\u0001');
  const sources = useMemo(() => config.sources, [sourcesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const hintKey = (config.hintDomains ?? []).join('\u0001');
  const hintDomains = useMemo(() => config.hintDomains ?? [], [hintKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback((): Saved => {
    try {
      const s = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      if (s && Array.isArray(s.sessions)) return { sessions: s.sessions, active: s.active ?? {}, off: Array.isArray(s.off) ? s.off : [] };
    } catch { /* fall through */ }
    return { sessions: [], active: {}, off: [] };
  }, [storageKey]);
  const save = useCallback((saved: Saved) => {
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); } catch { /* private window */ }
  }, [storageKey]);

  const emptyByChain = useCallback(<T,>(): Record<string, T[]> =>
    Object.fromEntries(chains.map((c) => [c.id, [] as T[]])), [chains]);

  const [options, setOptions] = useState<Record<string, WalletAdapter[]>>(() => emptyByChain<WalletAdapter>());
  const adapters = useRef(new Map<string, WalletAdapter>());
  const [sessions, setSessions] = useState<Record<string, Session>>({});
  const [active, setActive] = useState<Partial<Record<string, Pick>>>(() => load().active);
  const [remembered, setRemembered] = useState(() => load().sessions);
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  /*
    True only while a wallet remembered from the last visit is being restored
    silently: until it answers, its last address stands in for it (`pending`),
    so a reload never flashes Connect before the wallet comes back. Over once
    every remembered wallet has answered (connected, or locked), on any
    connect or disconnect, or after RESTORE_MS. Nothing remembered: never.
  */
  const [restoring, setRestoring] = useState(() => load().sessions.length > 0);
  /** Remembered wallets that have answered the silent restore, yes or no. */
  const answered = useRef(new Set<string>());
  const [wrong, setWrong] = useState<Record<string, boolean>>({});
  const [hints, setHints] = useState<Record<string, Hint>>(() => readHints(hintDomains));
  const [modal, setModal] = useState<{ chain: string } | null>(null);
  const [after, setAfter] = useState<AfterConnect | null>(null);
  const watchers = useRef(new Map<string, () => void>());

  const refresh = useCallback(async () => {
    const lists = await Promise.all(sources.map((s) => Promise.resolve().then(() => s.adapters()).catch(() => [] as WalletAdapter[])));
    const next = emptyByChain<WalletAdapter>();
    for (const list of lists) {
      for (const a of list) {
        (next[a.chain] ??= []).push(a);
        adapters.current.set(keyOf(a.chain, a.id), a);
      }
    }
    setOptions(next);
    return lists.flat();
  }, [sources, emptyByChain]);

  const checkNetwork = useCallback((a: WalletAdapter) => {
    if (!a.network) return;
    const k = keyOf(a.chain, a.id);
    a.network.check().then((ok) => setWrong((w) => (w[k] === !ok ? w : { ...w, [k]: !ok })), () => undefined);
  }, []);

  const applyAccounts = useCallback((a: WalletAdapter, accounts: string[]) => {
    const k = keyOf(a.chain, a.id);
    setSessions((current) => {
      const had = current[k]?.accounts ?? [];
      if (had.length === accounts.length && had.every((x, i) => x === accounts[i])) return current;
      const next = { ...current };
      if (accounts.length) next[k] = { ...optionOf(a), accounts };
      else delete next[k];
      return next;
    });
    if (accounts.length) checkNetwork(a);
  }, [checkNetwork]);

  /*
    One watch per wallet, made once and kept until that wallet is gone.

    Re-subscribing is not free: an AO wallet's watch adds window listeners, and
    Wander answers a new `arweaveWalletLoaded` listener with three wallet calls
    and the event again, which re-ran the restore that re-subscribed. That loop
    is what made every page slow while Wander was installed.
  */
  const follow = useCallback((a: WalletAdapter) => {
    const k = keyOf(a.chain, a.id);
    if (watchers.current.has(k)) return;
    const offs = [a.watch?.((next) => applyAccounts(a, next)), a.network?.watch?.(() => checkNetwork(a))]
      .filter(Boolean) as (() => void)[];
    watchers.current.set(k, () => { for (const off of offs) off(); });
  }, [applyAccounts, checkNetwork]);
  const unfollow = useCallback((a: WalletAdapter) => {
    const k = keyOf(a.chain, a.id);
    watchers.current.get(k)?.();
    watchers.current.delete(k);
  }, []);

  /** Connected (or not) as of now: update the session, what is remembered, and what is watched. */
  const track = useCallback((a: WalletAdapter, accounts: string[], remember = true) => {
    applyAccounts(a, accounts);
    if (remember) {
      const saved = load();
      const rest = saved.sessions.filter((s) => s.chain !== a.chain || s.id !== a.id);
      if (accounts.length) rest.push({ chain: a.chain, id: a.id, name: a.name, icon: a.icon });
      save({ ...saved, sessions: rest });
      setRemembered(rest);
    }
    if (accounts.length) follow(a); else unfollow(a);
  }, [applyAccounts, follow, unfollow, load, save]);
  /** Bumped by every connect and disconnect: a silent restore begun before one never lands after it. */
  const epoch = useRef(0);

  // Keep each chain's active pick pointing at something real.
  useEffect(() => {
    setActive((picked) => {
      let changed = false;
      const out = { ...picked };
      for (const { id: chain } of chains) {
        const live = Object.values(sessions).filter((s) => s.chain === chain);
        if (!live.length) continue;
        const mine = picked[chain];
        if (mine && live.some((s) => s.id === mine.id && s.accounts.includes(mine.address))) continue;
        out[chain] = { id: live[0].id, address: live[0].accounts[0] };
        changed = true;
      }
      return changed ? out : picked;
    });
  }, [sessions, chains]);
  useEffect(() => { save({ ...load(), active }); }, [active, load, save]);

  // Analytics joins a browser to its AO wallet, restored or connected, so web
  // behaviour lines up with on-chain activity.
  const aoAddress = active.ao?.address ?? '';
  const identified = useRef('');
  useEffect(() => {
    if (aoAddress) cfg.current.analytics?.identify?.(aoAddress);
    else if (identified.current) cfg.current.analytics?.reset?.();
    identified.current = aoAddress;
  }, [aoAddress]);

  // Discovery, then a silent restore; again whenever a wallet registers late.
  useEffect(() => {
    let alive = true;
    const isRemembered = (a: WalletAdapter) => load().sessions.some((s) => s.chain === a.chain && s.id === a.id);
    const restore = async () => {
      const mine = epoch.current;
      const current = () => alive && epoch.current === mine;
      const all = await refresh();
      if (!current()) return;
      const saved = load();
      const tries = all.filter((a) => a.installed && (isRemembered(a) || a.restoreAlways)).map((a) =>
        a.connect(true).then((accounts) => {
          if (!current()) return;
          if (accounts.length) { track(a, accounts, isRemembered(a) || Boolean(a.restoreAlways)); return; }
          // Locked: no accounts yet. The watch picks it up when the wallet unlocks.
          if (isRemembered(a)) follow(a);
        }).catch(() => undefined).finally(() => { answered.current.add(keyOf(a.chain, a.id)); }));
      await Promise.allSettled(tries);
      // A remembered wallet not here yet (an extension still loading) keeps it restoring: it arrives, or the timer ends it.
      if (alive && load().sessions.every((s) => answered.current.has(keyOf(s.chain, s.id)))) setRestoring(false);
      // A sibling site's last wallet: try it silently, unless this person disconnected here.
      const found = readHints(hintDomains);
      if (alive) setHints(found);
      const hinted = Object.entries(found)
        .filter(([chain]) => !(saved.off ?? []).includes(chain))
        .map(([chain, hint]) => adapters.current.get(keyOf(chain, hint.id)))
        .filter((a): a is WalletAdapter => Boolean(a?.installed && a.portable !== false && !isRemembered(a) && !a.restoreAlways));
      await Promise.allSettled(hinted.map((a) => a.connect(true).then((accounts) => {
        if (current() && accounts.length) track(a, accounts);
      })));
    };
    const stop = window.setTimeout(() => { if (alive) setRestoring(false); }, RESTORE_MS);
    void restore();
    const onChange = () => { void restore(); };
    const offs = sources.map((s) => s.subscribe?.(onChange)).filter(Boolean) as (() => void)[];
    const live = watchers.current;
    return () => {
      alive = false;
      window.clearTimeout(stop);
      for (const off of offs) off();
      for (const off of live.values()) off();
      live.clear();
    };
  }, [refresh, track, follow, load, sources, hintDomains]);

  const connect = useCallback(async (option: WalletOption) => {
    const a = adapters.current.get(keyOf(option.chain, option.id));
    if (!a) return false;
    if (!a.installed) {
      if (a.installUrl) window.open(a.installUrl, '_blank', 'noopener,noreferrer');
      return false;
    }
    epoch.current += 1;
    setRestoring(false);
    setFailure(null);
    setBusy(keyOf(a.chain, a.id));
    try {
      // A group holds one connection (AO): a new member replaces the old.
      if (a.group) {
        for (const s of Object.values(sessions)) {
          const other = adapters.current.get(keyOf(s.chain, s.id));
          if (other && other.group === a.group && other.id !== a.id) track(other, []);
        }
      }
      const accounts = await a.connect(false);
      if (!accounts.length) throw new Error(`${a.name} returned no account.`);
      track(a, accounts);
      const address = accounts[0];
      setActive((picked) => ({ ...picked, [a.chain]: { id: a.id, address } }));
      const saved = load();
      save({ ...saved, off: (saved.off ?? []).filter((c) => c !== a.chain) });
      if (a.portable !== false) {
        const hint = { id: a.id, address, name: a.name };
        writeHint(hintDomains, a.chain, hint);
        setHints((h) => ({ ...h, [a.chain]: hint }));
      }
      const next = a.afterConnect?.() ?? null;
      setAfter(next);
      if (!next) setModal(null);
      if (a.chain === 'ao') cfg.current.analytics?.identify?.(address);
      cfg.current.analytics?.track?.('wallet_connected', { chain: a.chain, wallet: a.id });
      cfg.current.onConnect?.(a.chain, { id: a.id, address, name: a.name, icon: a.icon });
      return true;
    } catch (reason) {
      setFailure({ chain: a.chain, id: a.id, kind: classify(reason), message: messageOf(reason) });
      setModal((m) => m ?? { chain: a.chain });
      return false;
    } finally { setBusy(''); }
  }, [sessions, track, load, save, hintDomains]);

  /** Everything here is gone in this click; the wallet hears about it after, and nothing waits on it. */
  const disconnect = useCallback(async (option: WalletOption) => {
    epoch.current += 1;
    setRestoring(false);
    const a = adapters.current.get(keyOf(option.chain, option.id));
    const k = keyOf(option.chain, option.id);
    if (a) track(a, []);
    else setSessions((s) => { const n = { ...s }; delete n[k]; return n; });
    const saved = load();
    const left = saved.sessions.filter((s) => !(s.chain === option.chain && s.id === option.id));
    save({ ...saved, sessions: left, off: [...new Set([...(saved.off ?? []), option.chain])] });
    setRemembered(left);
    if (hints[option.chain]?.id === option.id) {
      writeHint(hintDomains, option.chain, null);
      setHints((h) => { const n = { ...h }; delete n[option.chain]; return n; });
    }
    const told = a?.disconnect().catch(() => undefined);
    cfg.current.analytics?.track?.('wallet_disconnected', { chain: option.chain, wallet: option.id });
    cfg.current.onDisconnect?.(option.chain);
    await told;
  }, [track, load, save, hints, hintDomains]);

  const choose = useCallback((chain: string, pick: Pick) => {
    setActive((picked) => ({ ...picked, [chain]: pick }));
  }, []);

  const byChain = useMemo(() => {
    const out = emptyByChain<Session>();
    for (const s of Object.values(sessions)) (out[s.chain] ??= []).push(s);
    return out;
  }, [sessions, emptyByChain]);

  /** Every connected account on a chain, with the wallet it belongs to. */
  const accounts = useCallback((chain: string): Account[] => (byChain[chain] ?? [])
    .flatMap((s) => s.accounts.map((address) => ({ id: s.id, address, name: s.name, icon: s.icon }))), [byChain]);

  /** The active account on a chain, if it is live. */
  const account = useCallback((chain: string): Account | null => {
    const p = active[chain];
    return accounts(chain).find((a) => a.id === p?.id && a.address === p?.address) ?? null;
  }, [active, accounts]);

  const adapter = useCallback((chain: string, id: string) => adapters.current.get(keyOf(chain, id)) ?? null, []);

  /** While restoring: the remembered account on a chain, shown as connected until its wallet answers. */
  const pending = useCallback((chain: string): Account | null => {
    if (!restoring || (byChain[chain] ?? []).length) return null;
    const pick = active[chain];
    const kept = remembered.find((s) => s.chain === chain && s.id === pick?.id);
    if (!pick?.address || !kept) return null;
    const a = kept.name ? kept : options[chain]?.find((o) => o.id === pick.id);
    return { id: pick.id, address: pick.address, name: a?.name ?? '', icon: a?.icon };
  }, [restoring, byChain, active, remembered, options]);

  /** A wallet this site remembers on a chain that is not answering: locked, or not yet loaded. */
  const locked = useCallback((chain: string): WalletAdapter | null => {
    if (restoring || (byChain[chain] ?? []).length) return null;
    // Disconnected here is not locked: Reconnect would offer back what this person just turned off.
    if ((load().off ?? []).includes(chain)) return null;
    const r = remembered.find((s) => s.chain === chain);
    const a = r ? adapters.current.get(keyOf(r.chain, r.id)) : undefined;
    return a?.installed ? a : null;
  }, [restoring, byChain, remembered, load]);

  /** A sibling site's last wallet on a chain that this site has not connected. */
  const suggestion = useCallback((chain: string): { hint: Hint; adapter: WalletAdapter } | null => {
    const hint = hints[chain];
    if (!hint || (byChain[chain] ?? []).length) return null;
    const a = adapters.current.get(keyOf(chain, hint.id));
    return a?.installed && a.portable !== false ? { hint, adapter: a } : null;
  }, [hints, byChain]);

  const wrongNetwork = useCallback((chain: string) => {
    const a = account(chain);
    return a ? Boolean(wrong[keyOf(chain, a.id)]) : false;
  }, [account, wrong]);

  const switchNetwork = useCallback(async (chain: string) => {
    const acct = account(chain);
    const a = acct && adapters.current.get(keyOf(chain, acct.id));
    if (!a?.network) return;
    setFailure(null);
    try { await a.network.switch(); }
    catch (reason) { setFailure({ chain, id: a.id, kind: classify(reason), message: messageOf(reason) }); }
    checkNetwork(a);
  }, [account, checkNetwork]);

  const open = useCallback((chain?: string) => {
    setFailure(null); setAfter(null);
    setModal({ chain: chain ?? cfg.current.chains[0]?.id ?? 'ao' });
    void refresh();
  }, [refresh]);
  const close = useCallback(() => { setModal(null); setAfter(null); setFailure(null); }, []);

  const clearError = useCallback(() => setFailure(null), []);
  // One object per state change, not per host render: every useWallet() reader re-renders when it changes.
  return useMemo(() => ({
    app: config.app, chains, options, sessions: byChain, active, accounts, account, adapter,
    connect, disconnect, choose, refresh, busy, failure, error: failure?.message ?? '',
    clearError, restoring, pending, locked, suggestion, wrongNetwork, switchNetwork,
    modal, open, close, after,
  }), [config.app, chains, options, byChain, active, accounts, account, adapter, connect, disconnect, choose, refresh,
    busy, failure, clearError, restoring, pending, locked, suggestion, wrongNetwork, switchNetwork, modal, open, close, after]);
}

export type WalletKit = ReturnType<typeof useWalletKit>;
