/**
 * The wallet control: a top-bar button with an account menu, and a connect
 * dialog carrying the app's own name, logo and colours. All state comes from
 * the controller (controller.ts); these only draw it. The menu's extra rows
 * come from extensions (extensions.tsx).
 */
import {
  createContext, useCallback, useContext, useEffect, useId, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { short } from './errors';
import { useWalletKit, type WalletKit as Controller, type WalletKitConfig } from './controller';
import { ExtensionContext, createExtensionRegistry, useWalletExtensions, type WalletMenuItem } from './extensions';
import { Gas, type GasConfig } from './gas/Gas';
import type { Account, ChainInfo, Theme, WalletAction, WalletAdapter } from './types';

const Ctx = createContext<Controller | null>(null);

/** The site's wallet, from the nearest <WalletKit>. Throws outside one. */
export function useWallet(): Controller {
  const kit = useContext(Ctx);
  if (!kit) throw new Error('useWallet needs a <WalletKit> above it.');
  return kit;
}
/** The site's wallet, or null where none is provided (an embedded preview). */
export function useOptionalWallet(): Controller | null {
  return useContext(Ctx);
}

const VARS: Record<keyof Theme, string> = {
  accent: '--pwk-accent', accentText: '--pwk-accent-text', surface: '--pwk-surface', raised: '--pwk-raised',
  text: '--pwk-text', muted: '--pwk-muted', border: '--pwk-border', good: '--pwk-good', warn: '--pwk-warn',
  bad: '--pwk-bad', radius: '--pwk-radius', font: '--pwk-font', mono: '--pwk-mono', backdrop: '--pwk-backdrop',
};
export function themeStyle(theme?: Theme): CSSProperties {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(theme ?? {})) if (v) out[VARS[k as keyof Theme]] = v;
  return out as CSSProperties;
}

export interface WalletKitProps {
  kit: Controller;
  /** Gas on the node this site writes to. Without it the menu has no Gas row. */
  gas?: GasConfig;
  children?: ReactNode;
}

/** Provide a controller you built yourself (to read it above the tree), and draw its dialog. */
export function WalletKit({ kit, gas, children }: WalletKitProps) {
  const registry = useRef<ReturnType<typeof createExtensionRegistry> | null>(null);
  registry.current ??= createExtensionRegistry();
  return (
    <Ctx.Provider value={kit}>
      <ExtensionContext.Provider value={registry.current}>
        {gas ? <Gas {...gas}>{children}</Gas> : children}
        <ConnectModal kit={kit} />
      </ExtensionContext.Provider>
    </Ctx.Provider>
  );
}

/** Build the controller and provide it. */
export function WalletKitProvider({ children, gas, ...config }: WalletKitConfig & { gas?: GasConfig; children?: ReactNode }) {
  const kit = useWalletKit(config);
  return <WalletKit kit={kit} gas={gas}>{children}</WalletKit>;
}

// -- marks ------------------------------------------------------------------------

export function WalletIcon({ icon, name, size = 24 }: { icon?: string; name: string; size?: number }) {
  return icon
    ? <img className="pwk-icon" src={icon} alt="" width={size} height={size} />
    : <span className="pwk-icon pwk-icon-letter" style={{ width: size, height: size, fontSize: size * 0.5 }} aria-hidden="true">
        {name.trim().charAt(0).toUpperCase() || '?'}
      </span>;
}

/** A wallet's mark with its network's mark in the corner. */
function Marks({ icon, name, chain, size = 24 }: { icon?: string; name: string; chain?: ChainInfo; size?: number }) {
  return (
    <span className="pwk-marks" style={{ width: size, height: size }}>
      <WalletIcon icon={icon} name={name} size={size} />
      {chain?.icon && <img className="pwk-chain-badge" src={chain.icon} alt="" width={Math.round(size * 0.55)} height={Math.round(size * 0.55)} />}
    </span>
  );
}

export function AppLogo({ logo, name }: { logo?: string | ReactNode; name: string }) {
  if (!logo) return <span className="pwk-app-logo pwk-icon-letter" aria-hidden="true">{name.charAt(0)}</span>;
  return typeof logo === 'string'
    ? <img className="pwk-app-logo" src={logo} alt="" />
    : <span className="pwk-app-logo" aria-hidden="true">{logo}</span>;
}

function Spinner() { return <span className="pwk-spin" aria-hidden="true" />; }

/** The kit's own line icons, for extensions that want to match them. */
export const Glyph = {
  wallet: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5V7h.5A1.5 1.5 0 0 1 18 8.5v6a1.5 1.5 0 0 1-1.5 1.5h-11A2.5 2.5 0 0 1 3 13.5z" fill="none" stroke="currentColor" strokeWidth="1.5" /><circle cx="14" cy="11.5" r="1.1" fill="currentColor" /></svg>,
  chevron: <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>,
  copy: <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9" height="9" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M13 4.5H6A1.5 1.5 0 0 0 4.5 6v7" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>,
  check: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 10.5 3.2 3L15 6.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  swap: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 7h10m0 0-3-3m3 3-3 3M15 13H5m0 0 3-3m-3 3 3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  out: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 4.5H5.5A1.5 1.5 0 0 0 4 6v8a1.5 1.5 0 0 0 1.5 1.5H8M12 6.5 15.5 10 12 13.5M15.5 10H8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  plus: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 5v10M5 10h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>,
  ext: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 5H5.5A1.5 1.5 0 0 0 4 6.5v8A1.5 1.5 0 0 0 5.5 16h8a1.5 1.5 0 0 0 1.5-1.5V12M11 4h5v5M16 4l-7 7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  dot: <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3" fill="currentColor" /></svg>,
  board: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 5.5h12M4 10h9M4 14.5h6" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>,
  bolt: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11 2.5 4.5 11h5l-1 6.5L15.5 9h-5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>,
  star: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 3.5 1.9 4 4.3.5-3.2 3 .9 4.3L10 13.2l-3.9 2.1.9-4.3-3.2-3 4.3-.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>,
};

// -- the connect dialog ----------------------------------------------------------------

const FAILURE_TEXT: Record<string, (name: string) => string> = {
  rejected: () => 'Request declined.',
  locked: (name) => `Unlock ${name}, then try again.`,
  missing: (name) => `${name} is not installed.`,
  network: () => 'Wrong network.',
};

export function ConnectModal({ kit }: { kit: Controller }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const open = Boolean(kit.modal);
  const chain = kit.modal?.chain ?? kit.chains[0]?.id ?? 'ao';
  const busy = Boolean(kit.busy);
  const { close } = kit;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  const dismiss = useCallback(() => { if (!busy) close(); }, [busy, close]);

  const info = kit.chains.find((c) => c.id === chain);
  const list = kit.options[chain] ?? [];
  const connected = new Set((kit.sessions[chain] ?? []).map((s) => s.id));
  const hint = kit.suggestion(chain)?.hint;
  const failure = kit.failure && kit.failure.chain === chain ? kit.failure : null;
  const failed = failure ? kit.adapter(failure.chain, failure.id) : null;
  const ordered = [...list].sort((a, b) => Number(b.id === hint?.id) - Number(a.id === hint?.id)
    || Number(b.installed) - Number(a.installed));

  const status = (a: WalletAdapter) => {
    if (kit.busy === `${a.chain}:${a.id}`) return <span className="pwk-row-status" data-tone="busy"><Spinner />Confirm in {a.name}</span>;
    if (connected.has(a.id)) return <span className="pwk-row-status" data-tone="good">{Glyph.check}Connected</span>;
    if (!a.installed) return <span className="pwk-row-status">Install{Glyph.ext}</span>;
    if (hint?.id === a.id) return <span className="pwk-row-status" data-tone="accent">Last used</span>;
    return <span className="pwk-row-status" data-tone="muted">{a.id === 'local' ? 'This browser' : 'Detected'}</span>;
  };

  const body = kit.after ? (
    <div className="pwk-after">
      <span className="pwk-after-check">{Glyph.check}</span>
      <h3>{kit.after.title}</h3>
      {kit.after.body && <p>{kit.after.body}</p>}
      <div className="pwk-after-actions">
        <button type="button" className="pwk-btn pwk-btn-primary" onClick={() => void kit.after?.action.run()}>{kit.after.action.label}</button>
        <button type="button" className="pwk-btn" onClick={close}>Done</button>
      </div>
    </div>
  ) : (
    <>
      {kit.chains.length > 1 && (
        <div className="pwk-tabs" role="tablist" aria-label="Network">
          {kit.chains.map((c) => (
            <button key={c.id} type="button" role="tab" aria-selected={c.id === chain} disabled={busy}
                    onClick={() => { kit.clearError(); kit.open(c.id); }}>
              {c.icon && <img src={c.icon} alt="" width={16} height={16} />}{c.name}
              {(kit.sessions[c.id] ?? []).length > 0 && <i className="pwk-tab-dot" aria-label="connected" />}
            </button>
          ))}
        </div>
      )}
      <ul className="pwk-list" role="list">
        {ordered.map((a) => {
          const inner = (
            <>
              <WalletIcon icon={a.icon} name={a.name} size={32} />
              <span className="pwk-row-name">
                <strong>{a.name}</strong>
                {hint?.id === a.id && <small className="pwk-mono">{short(hint.address)}</small>}
              </span>
              {status(a)}
            </>
          );
          return (
            <li key={a.id}>
              {a.installed ? (
                <button type="button" className="pwk-row" disabled={busy} data-busy={kit.busy === `${a.chain}:${a.id}` || undefined}
                        onClick={() => void kit.connect(a)}>{inner}</button>
              ) : (
                <a className="pwk-row" href={a.installUrl} target="_blank" rel="noreferrer noopener">{inner}</a>
              )}
            </li>
          );
        })}
        {!ordered.length && <li className="pwk-empty"><Spinner /></li>}
      </ul>
      {failure && (
        <div className="pwk-failure" role="alert" data-kind={failure.kind}>
          <span>{FAILURE_TEXT[failure.kind]?.(failed?.name ?? 'the wallet') ?? failure.message}</span>
          {failed?.installed && (
            <button type="button" className="pwk-link" onClick={() => void kit.connect(failed)}>Try again</button>
          )}
        </div>
      )}
    </>
  );

  return createPortal(
    <dialog ref={ref} className="pwk pwk-dialog" style={themeStyle(kit.app.theme)} aria-labelledby={titleId}
            onCancel={(e) => { e.preventDefault(); dismiss(); }}
            onClick={(e) => { if (e.target === ref.current) dismiss(); }}>
      {open && (
        <div className="pwk-dialog-body">
          <header className="pwk-head">
            <AppLogo logo={kit.app.logo} name={kit.app.name} />
            <div className="pwk-head-text">
              <span className="pwk-head-app">{kit.app.name}</span>
              <h2 id={titleId}>{kit.after ? 'Wallet connected' : `Connect ${info && kit.chains.length > 1 ? `${info.name} wallet` : 'wallet'}`}</h2>
            </div>
            <button type="button" className="pwk-close" aria-label="Close" disabled={busy} onClick={dismiss}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </header>
          {body}
        </div>
      )}
    </dialog>,
    document.body,
  );
}

// -- the top-bar button -------------------------------------------------------------------

export interface WalletButtonProps {
  /** The chains this button speaks for; the first is primary. Default: every chain in the kit. */
  chains?: readonly string[];
  /** A balance the site already holds ("12.5 PUSD"); otherwise the wallet's own native balance, where cheap. */
  balance?: ReactNode;
  /** Rows for this button only, after Switch wallet. Rows every button shows belong in an extension. */
  items?: readonly (WalletMenuItem | WalletAction)[];
  /** The disconnected label. */
  label?: string;
  className?: string;
  /** Walkthrough anchor. */
  tour?: string;
}

/** One extension row: a button for an action, a link for an href. */
function MenuRow({ item, close }: { item: WalletMenuItem; close(): void }) {
  const inner = (
    <>
      {item.icon ?? Glyph.dot}<span>{item.label}</span>
      {item.detail != null && <small data-tone={item.tone}>{item.detail}</small>}
    </>
  );
  const onClick = () => { close(); void item.run?.(); };
  if (item.href) {
    return (
      <a role="menuitem" className="pwk-item" href={item.href} onClick={onClick}
         {...(item.external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}>{inner}</a>
    );
  }
  return <button type="button" role="menuitem" className="pwk-item" onClick={onClick}>{inner}</button>;
}

const asItem = (x: WalletMenuItem | WalletAction): WalletMenuItem => ('id' in x ? x : { id: x.label, label: x.label, run: x.run });

function useBalance(kit: Controller, acct: Account | null, chain: string, enabled: boolean) {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    setValue(null);
    const a = acct && kit.adapter(chain, acct.id);
    if (!enabled || !a?.balance || !acct) return undefined;
    let live = true;
    a.balance(acct.address).then((v) => { if (live) setValue(v); }, () => undefined);
    return () => { live = false; };
  }, [kit, acct?.id, acct?.address, chain, enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  return value;
}

export function WalletButton({ chains: only, balance, items = [], label = 'Connect', className, tour }: WalletButtonProps) {
  const kit = useWallet();
  const extensions = useWalletExtensions();
  const chains = (only ?? kit.chains.map((c) => c.id)).filter((id) => kit.chains.some((c) => c.id === id));
  const primary = chains[0];
  const info = (id: string) => kit.chains.find((c) => c.id === id);
  const live = chains.map((id) => ({ chain: id, account: kit.account(id) })).filter((x) => x.account) as
    { chain: string; account: Account }[];
  const lead = live.find((x) => x.chain === primary) ?? live[0];
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState('');
  const wrap = useRef<HTMLDivElement>(null);
  const native = useBalance(kit, lead?.account ?? null, lead?.chain ?? primary, balance === undefined && Boolean(lead));
  const shown = balance ?? native;

  useEffect(() => {
    if (!menu) return undefined;
    const onDown = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setMenu(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [menu]);
  useEffect(() => { if (!live.length) setMenu(false); }, [live.length]);

  const style = themeStyle(kit.app.theme);
  const cls = ['pwk', 'pwk-wallet', className].filter(Boolean).join(' ');

  // A remembered wallet still coming back: drawn as connected (same size, same place) until it answers.
  const waiting = lead ? null : chains.map((id) => ({ chain: id, account: kit.pending(id) })).find((x) => x.account);
  if (waiting?.account) {
    const { account: acct, chain } = waiting;
    return (
      <div className={cls} style={style}>
        <button type="button" className="pwk-trigger" data-tour={tour} data-restoring="" aria-busy="true"
                aria-disabled="true" title={acct.address}>
          {acct.name
            ? <Marks icon={acct.icon} name={acct.name} chain={kit.chains.length > 1 ? info(chain) : undefined} size={22} />
            : <span className="pwk-marks pwk-skeleton" style={{ width: 22, height: 22 }} aria-hidden="true" />}
          <span className="pwk-trigger-address pwk-mono">{short(acct.address)}</span>
          <span className="pwk-chevron">{Glyph.chevron}</span>
        </button>
      </div>
    );
  }

  if (!lead) {
    const locked = chains.map((id) => kit.locked(id)).find(Boolean) ?? null;
    const suggestion = chains.map((id) => kit.suggestion(id)).find(Boolean) ?? null;
    const wake = locked ?? suggestion?.adapter ?? null;
    const busy = Boolean(kit.busy);
    const onClick = () => {
      if (wake) { kit.open(wake.chain); void kit.connect(wake); } else kit.open(primary);
    };
    return (
      <div className={cls} style={style}>
        <button type="button" className="pwk-trigger pwk-trigger-connect" data-tour={tour} onClick={onClick}
                disabled={kit.restoring || busy} aria-busy={kit.restoring || busy || undefined}
                title={wake ? `${wake.name}${suggestion ? ` · ${suggestion.hint.address}` : ''}` : undefined}>
          {kit.restoring || busy ? <Spinner /> : wake ? <WalletIcon icon={wake.icon} name={wake.name} size={18} /> : Glyph.wallet}
          <span>{wake ? 'Reconnect' : label}</span>
          {suggestion && !locked && <span className="pwk-trigger-sub pwk-mono">{short(suggestion.hint.address)}</span>}
        </button>
      </div>
    );
  }

  const wrong = live.some((x) => kit.wrongNetwork(x.chain));
  const copy = (address: string) => {
    void navigator.clipboard?.writeText(address).then(() => {
      setCopied(address);
      window.setTimeout(() => setCopied(''), 1400);
    });
  };
  const run = (f: () => unknown) => { setMenu(false); void f(); };
  const multi = chains.length > 1;

  return (
    <div className={cls} style={style} ref={wrap}>
      <button type="button" className="pwk-trigger" data-tour={tour} aria-haspopup="menu" aria-expanded={menu}
              data-wrong={wrong || undefined} onClick={() => setMenu((m) => !m)}
              title={lead.account.address}>
        {multi && live.length > 1 ? (
          <span className="pwk-stack">
            {live.map((x) => <img key={x.chain} src={info(x.chain)?.icon} alt="" width={18} height={18} />)}
          </span>
        ) : (
          <Marks icon={lead.account.icon} name={lead.account.name} chain={kit.chains.length > 1 ? info(lead.chain) : undefined} size={22} />
        )}
        <span className="pwk-trigger-address pwk-mono">{short(lead.account.address)}</span>
        {wrong ? <span className="pwk-trigger-sub" data-tone="warn">Wrong network</span>
          : shown != null && shown !== '' && <span className="pwk-trigger-sub pwk-balance">{shown}</span>}
        <span className="pwk-chevron">{Glyph.chevron}</span>
      </button>
      {!menu && extensions.under}
      {menu && (
        <div className="pwk-menu" role="menu" aria-label="Wallet">
          {chains.map((id) => {
            const acct = kit.account(id);
            const c = info(id);
            if (!acct) {
              if (!multi) return null;
              return (
                <button key={id} type="button" role="menuitem" className="pwk-item pwk-item-connect"
                        onClick={() => run(() => kit.open(id))}>
                  {c?.icon ? <img src={c.icon} alt="" width={18} height={18} /> : Glyph.plus}
                  <span>Connect {c?.name ?? id}</span>
                </button>
              );
            }
            const others = kit.accounts(id).filter((a) => !(a.id === acct.id && a.address === acct.address));
            const adapter = kit.adapter(id, acct.id);
            const isWrong = kit.wrongNetwork(id);
            return (
              <div key={id} className="pwk-section">
                <div className="pwk-who">
                  <Marks icon={acct.icon} name={acct.name} chain={kit.chains.length > 1 ? c : undefined} size={36} />
                  <div className="pwk-who-text">
                    <span className="pwk-who-name">{acct.name}{kit.chains.length > 1 && c ? <small> · {c.name}</small> : null}</span>
                    <code className="pwk-mono" title={acct.address}>{short(acct.address)}</code>
                  </div>
                  {multi && (
                    <button type="button" className="pwk-icon-btn" aria-label="Copy address" title="Copy address"
                            onClick={() => copy(acct.address)}>
                      {copied === acct.address ? Glyph.check : Glyph.copy}
                    </button>
                  )}
                </div>
                {isWrong && adapter?.network && (
                  <button type="button" role="menuitem" className="pwk-item pwk-item-warn"
                          onClick={() => run(() => kit.switchNetwork(id))}>
                    {Glyph.swap}<span>Switch to {adapter.network.name}</span>
                  </button>
                )}
                {others.map((o) => (
                  <button key={`${o.id}:${o.address}`} type="button" role="menuitem" className="pwk-item"
                          onClick={() => run(() => kit.choose(id, { id: o.id, address: o.address }))}>
                    <WalletIcon icon={o.icon} name={o.name} size={18} /><span className="pwk-mono">{short(o.address)}</span>
                    <small>{o.name}</small>
                  </button>
                ))}
                {!multi && (
                  <button type="button" role="menuitem" className="pwk-item" onClick={() => copy(acct.address)}>
                    {copied === acct.address ? Glyph.check : Glyph.copy}<span>{copied === acct.address ? 'Copied' : 'Copy address'}</span>
                  </button>
                )}
                {(adapter?.actions?.(acct.address) ?? []).map((action) => (
                  <button key={action.label} type="button" role="menuitem" className="pwk-item" onClick={() => run(action.run)}>
                    {Glyph.dot}<span>{action.label}</span>
                  </button>
                ))}
                {multi && (
                  <button type="button" role="menuitem" className="pwk-item pwk-item-quiet"
                          onClick={() => run(() => kit.disconnect({ ...acct, chain: id }))}>
                    {Glyph.out}<span>Disconnect {c?.name ?? id}</span>
                  </button>
                )}
              </div>
            );
          })}
          <div className="pwk-section">
            {extensions.items.map((item) => <MenuRow key={item.id} item={item} close={() => setMenu(false)} />)}
            <button type="button" role="menuitem" className="pwk-item" onClick={() => run(() => kit.open(lead.chain))}>
              {Glyph.swap}<span>Switch wallet</span>
            </button>
            {items.map(asItem).map((item) => <MenuRow key={item.id} item={item} close={() => setMenu(false)} />)}
            {!multi && (
              <button type="button" role="menuitem" className="pwk-item pwk-item-danger"
                      onClick={() => run(() => kit.disconnect({ ...lead.account, chain: lead.chain }))}>
                {Glyph.out}<span>Disconnect</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
