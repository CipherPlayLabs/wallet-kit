/**
 * Gas in the wallet: which node this site writes to, whether that node charges
 * for a write, what the connected AO wallet has left there, and the top-up.
 *
 *   <WalletKit kit={kit} gas={{ node: HB_NODE, deposit: (node, amount, forWallets) => ... }}>
 *   <WalletKit kit={kit} gas={{ nodes: [{ node: A, actions: { Bet: 10 } }, { node: B, actions: { Spin: 5 } }] }}>
 *
 * The wallet menu gains a Gas row; a write the node refuses for gas (a 402,
 * GAS_REQUIRED_EVENT, dispatched by the transport) opens the dialog on the
 * node that refused it. Every number comes from the node's own price table and
 * account read (`~gas-ledger@1.0`); nothing here is a price. A node without
 * the device (or one `desk` says has none) has no gas: the row reads Free.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  GAS_CHANGED_EVENT, GAS_MAX_FOR, GAS_REQUIRED_EVENT, gasActions, readGasAccount, readGasPrices, writePrice,
  type GasAccount, type GasPrices,
} from './client/gas.mjs';
import {
  LOW, formatUnits, parseUnits, parseWallets, payToken, toPusdUnits, writesFor, writesPerDollar,
} from './client/gas-view.mjs';
import { readHeldAtoms } from './client/token-placement.mjs';
import { classify, messageOf, short } from '../errors';
import { useWalletExtension } from '../extensions';
import { AppLogo, Glyph, themeStyle, useOptionalWallet } from '../ui';
import { GasMenuContext, useGasMenu, type GasMenu, type GasSummary } from './context';
import { LanesCard, LanesContext, flowLabel, useLanes, type Lanes, type LanesConfig } from './lanes';
import { createLanes, fundNodes, sessionWrites } from '../lanes';

export { useGasMenu, type GasMenu, type GasSummary } from './context';
export type { Ledger, LanesConfig } from './lanes';

/** A node the site writes to, and what one session of the site does there. */
export interface GasNode {
  node: string;
  /** Shown instead of the host. */
  label?: string;
  /** Writes one session takes, per action: `{ Bet: 10, Cashout: 1 }`. The wallet warns below one session. */
  actions?: Record<string, number>;
}

export interface GasConfig {
  /** The node this site writes to (or `nodes`). */
  node?: string;
  /** Every node this site writes to; the first is where moves land by default. */
  nodes?: Array<string | GasNode>;
  /** The gas desk process on a node, or null where that node has none. Default: whatever the node itself reports. */
  desk?(node: string): string | null;
  /**
   * Sign and send a deposit of `amount` pay-token units to the desk on `node`,
   * split across `forWallets` when given. Default: the kit signs it with the
   * connected AO wallet and sends it to `node` itself.
   */
  deposit?(node: string, amount: bigint, forWallets?: string[]): Promise<unknown>;
  /** The process this wallet's writes go to, for its price multiplier. */
  processFor?(address: string): string | null;
  /** Where to get the pay token: the same as `fund.bridge`. */
  fundUrl?: string;
  /** Where a wallet without enough of the pay token gets more. */
  fund?: { bridge?: string; trade?: string };
  /** The kit chain whose account pays. */
  chain?: string;
  /**
   * The gas token's other ledgers. With them the menu shows the wallet's
   * balance on each, and a top-up the gas ledger cannot cover moves it over
   * first (through a ledger both ends accept where it must).
   */
  lanes?: LanesConfig;
}

export interface GasProps extends GasConfig { children?: ReactNode }

type Focus = { node: string; process: string | null; required: boolean; need: number | null; unpayable: string[] };
/** One node's gas for the wallet. `noWelcome`: it refused the wallet a write, so a welcome not yet granted is not counted. */
type Read = { desk: boolean; account: GasAccount | null; prices: GasPrices | null; noWelcome?: boolean };

const SUMMARY_MS = 30_000;
const DIALOG_MS = 15_000;
const PRESETS = ['1', '5', '10'];

const clean = (node: string) => node.trim().replace(/\/+$/, '');
const hostOf = (node: string) => { try { return new URL(node).host; } catch { return node; } };
const count = (n: number) => (Number.isFinite(n) ? n.toLocaleString('en-US') : '∞');
const dollars = (units: number) => `$${(units / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;

async function readGas(desk: GasConfig['desk'], node: string, address: string): Promise<Read> {
  const listed = desk ? Boolean(desk(node)) : null;
  if (listed === false) return { desk: false, account: null, prices: null };
  const [account, prices] = await Promise.all([readGasAccount(node, address), readGasPrices(node)]);
  return { desk: listed ?? Boolean(prices || account), account, prices };
}

/** What `address` holds of the pay token, from its published balance in whichever layout the token uses. */
async function readWallet(node: string, token: string, address: string): Promise<bigint | null> {
  const readKey = async (key: string) => {
    const res = await fetch(`${node}/${token}~process@1.0/now/${key}`, { headers: { accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(String(res.status));
    const text = await res.text();
    // A string value comes back in the node's `{ "ao-result": "body", body }` envelope.
    try {
      const j = JSON.parse(text);
      if (j && j['ao-result'] === 'body' && 'body' in j) return typeof j.body === 'string' ? j.body : JSON.stringify(j.body);
    } catch { /* not JSON: the raw value */ }
    return text;
  };
  try {
    const { atoms } = await readHeldAtoms('probe', readKey, address);
    return atoms === null ? null : BigInt(atoms);
  } catch {
    return null;
  }
}

function modeOf(read: Read | null | undefined): GasSummary['mode'] {
  if (!read) return null;
  if (!read.desk) return 'off';
  const mode = read.account?.mode;
  return mode === 'enforce' || mode === 'shadow' || mode === 'off' ? mode : 'shadow';
}

function actionsOf(read: Read | null | undefined, process: string | null): number | null {
  if (!read?.account || !read.prices || read.account.mode !== 'enforce') return null;
  return gasActions(read.account, read.prices, { process, pending: !read.noWelcome })?.total ?? null;
}

/**
 * Poll every node in `nodes` for `address`, and again whenever a deposit
 * lands. The one read behind the menu, the gate and the dialog, so they agree.
 */
function useGasReads(desk: GasConfig['desk'], nodes: string[], address: string | null, everyMs: number) {
  const [reads, setReads] = useState<Record<string, Read | null | undefined>>({});
  const [error, setError] = useState('');
  const live = useRef(0);
  const key = nodes.join('|');
  const load = useCallback(async () => {
    if (!address) return;
    const ticket = ++live.current;
    let failed = '';
    const pairs = await Promise.all(nodes.map(async (n) => {
      try { return [n, await readGas(desk, n, address)] as const; } catch (err) { failed = messageOf(err); return [n, null] as const; }
    }));
    if (ticket === live.current) { setReads(Object.fromEntries(pairs)); setError(failed); }
  }, [desk, key, address]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setReads({}); setError(''); }, [key, address]);
  useEffect(() => {
    if (!address) return undefined;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, everyMs);
    const again = () => { void load(); };
    window.addEventListener(GAS_CHANGED_EVENT, again);
    return () => { window.clearInterval(timer); window.removeEventListener(GAS_CHANGED_EVENT, again); };
  }, [load, address, everyMs]);
  return { reads, error, reload: load };
}

type Site = GasNode & { want: number };
const siteNodes = (node: string | undefined, nodes: GasConfig['nodes']): Site[] => {
  const list = (nodes?.length ? nodes : node ? [node] : []).map((n) => (typeof n === 'string' ? { node: n } : n));
  return list.map((n) => ({ ...n, node: clean(n.node), want: sessionWrites(n.actions) ?? LOW }));
};

function summaryOf(n: Site, read: Read | null | undefined, process: string | null): GasSummary {
  const actions = actionsOf(read, process);
  return { node: n.node, host: n.label ?? hostOf(n.node), mode: modeOf(read), actions, low: actions !== null && actions < n.want, want: n.want };
}

/** The node that most needs gas: out first, then low, then fewest actions left. */
function worst(all: GasSummary[]): GasSummary | null {
  const rank = (s: GasSummary) => (s.actions === 0 ? 0 : s.low ? 1 : s.mode === 'enforce' ? 2 : 3);
  return [...all].sort((a, b) => rank(a) - rank(b) || (a.actions ?? Infinity) - (b.actions ?? Infinity))[0] ?? null;
}

/** A node's refusal is remembered for a day (its welcome limits are per day), per wallet. */
const REFUSED_MS = 24 * 60 * 60_000;
const refusedKey = (address: string) => `pwk:gas-refused:${address}`;
function loadRefused(address: string | null): Record<string, number> {
  if (!address) return {};
  try {
    const all = JSON.parse(window.localStorage.getItem(refusedKey(address)) ?? '{}') as Record<string, number>;
    return Object.fromEntries(Object.entries(all).filter(([, at]) => Date.now() - Number(at) < REFUSED_MS));
  } catch { return {}; }
}
function saveRefused(address: string, refused: Record<string, number>) {
  try { window.localStorage.setItem(refusedKey(address), JSON.stringify(refused)); } catch { /* private mode */ }
}

/** The kit's own deposit: signed by the connected AO wallet, sent to the node it pays. */
const kitDeposit = (node: string, amount: bigint, forWallets?: string[]) =>
  createLanes({ ledgers: [] }).deposit({ node, amount, forWallets });

export function Gas({ node: siteNode, nodes: declared, desk, deposit: siteDeposit, processFor, fundUrl, fund, chain = 'ao', lanes: lanesConfig, children }: GasProps) {
  const deposit = siteDeposit ?? kitDeposit;
  const kit = useOptionalWallet();
  const address = kit?.account(chain)?.address ?? null;
  const siteKey = JSON.stringify({ siteNode, declared });
  const sites = useMemo(() => siteNodes(siteNode, declared), [siteKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const node = sites[0]?.node ?? '';
  const [focus, setFocus] = useState<Focus | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const siteProcess = address ? processFor?.(address) ?? null : null;
  const links = { bridge: fund?.bridge ?? fundUrl, trade: fund?.trade };

  const nodes = useMemo(() => sites.map((s) => s.node), [sites]);
  // Nodes that refused this wallet a write: a welcome they have not granted is not counted there.
  const [refused, setRefusedState] = useState<Record<string, number>>({});
  useEffect(() => { setRefusedState(loadRefused(address)); }, [address]);
  const refuse = useCallback((at: string) => setRefusedState((prev) => {
    if (prev[at] || !address) return prev;
    const next = { ...prev, [at]: Date.now() };
    saveRefused(address, next);
    return next;
  }), [address]);
  const extra = focus && !nodes.includes(focus.node) ? focus.node : null;
  const readNodes = useMemo(() => (extra ? [...nodes, extra] : nodes), [nodes, extra]);
  const gasRead = useGasReads(desk, readNodes, address, open ? DIALOG_MS : SUMMARY_MS);
  const reads = useMemo(() => Object.fromEntries(Object.entries(gasRead.reads)
    .map(([n, r]) => [n, r && refused[n] ? { ...r, noWelcome: true } : r])), [gasRead.reads, refused]);
  const first = reads[node];
  const payId = first?.prices?.['pay-order']?.[0] ?? null;
  const token = first?.prices ? payToken(first.prices) : null;
  const lanes = useLanes({ config: lanesConfig, address, nodes, watch: open, deposit: siteDeposit, noWelcome: refused, onRefused: refuse });
  const all = address ? sites.map((s) => summaryOf(s, reads[s.node], siteProcess)) : [];
  const top = worst(all);
  const summary: GasSummary | null = address && top ? { ...top, nodes: all } : null;

  // A write refused for gas opens the dialog on the node that refused it.
  useEffect(() => {
    const onRequired = (event: Event) => {
      const err = (event as CustomEvent<{ node?: string | null; process?: string | null; limit?: number | null; unpayable?: string[] } | undefined>).detail;
      const at = clean(err?.node || node);
      refuse(at);
      setFocus({
        node: at, process: err?.process ?? null, required: true,
        need: err?.limit ?? null, unpayable: err?.unpayable ?? [],
      });
      setOpen(true);
    };
    window.addEventListener(GAS_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(GAS_REQUIRED_EVENT, onRequired);
  }, [node, refuse]);
  useEffect(() => { if (!address) setOpen(false); }, [address]);

  const lanesNow = useRef({ lanes, payId });
  lanesNow.current = { lanes, payId };
  const moving = flowLabel(lanes);
  const menu = useMemo<GasMenu>(() => ({
    summary, status: moving,
    open: () => { setFocus(null); setOpen(true); },
    move: (from, quantity) => {
      const { lanes: l, payId: to } = lanesNow.current;
      if (!l || !to || from === to) return false;
      const started = l.moveAll(from, to, quantity);
      setFocus(null);
      setOpen(true);
      return started;
    },
  }), [JSON.stringify(all), moving?.text, moving?.tone]); // eslint-disable-line react-hooks/exhaustive-deps

  // A flow the wallet started asks for its next signature as soon as that step is ready: the
  // dialog opens (it signs only while open), so nobody has to come back for it. Keyed by the
  // step, so a dialog closed on one step still opens for the next, and a reloaded page picks
  // its saved flow back up.
  const ready = lanes?.flow && !lanes.error ? lanes.step : null;
  const signKey = ready && (ready.kind === 'move' || ready.kind === 'fuel' || ready.kind === 'deposit')
    ? [ready.kind, ready.node, 'from' in ready ? ready.from : ready.ledger, 'hop' in ready ? ready.hop ?? '' : ''].join('|')
    : '';
  useEffect(() => { if (signKey) setOpen(true); }, [signKey]);
  useWalletExtension('gas', address ? {
    items: [{
      id: 'gas', label: 'Gas', icon: Glyph.bolt, order: 100, run: menu.open,
      detail: moving?.text ?? (sites.length > 1 && summary?.mode === 'enforce' ? `${gasLabel(summary)} · ${summary.host}` : gasLabel(summary)),
      tone: moving ? moving.tone : summary?.actions === 0 ? 'bad' : summary?.low ? 'warn' : undefined,
    }],
  } : null);

  const close = () => { setOpen(false); setFocus(null); setPicked(null); };
  const target = focus?.node ?? picked ?? top?.node ?? node;
  // Every node the site names, and the one that refused a write if it is not among them.
  const tabs = [...all, ...(nodes.includes(target) ? [] : [{ node: target, host: hostOf(target), mode: null, actions: null, low: false, want: LOW }])];

  return (
    <GasMenuContext.Provider value={address ? menu : null}>
      <LanesContext.Provider value={lanes}>
      {children}
      {kit && (
        <GasDialog
          open={open && Boolean(address)} onClose={close} theme={kit.app.theme} logo={kit.app.logo} appName={kit.app.name}
          desk={desk} node={target} address={address} required={Boolean(focus?.required)}
          lanes={lanes}
          need={focus?.need ?? null} unpayable={focus?.unpayable ?? []}
          process={focus?.process ?? siteProcess} deposit={deposit} links={links}
          onConnect={() => kit.open(chain)}
          tabs={tabs.length > 1 ? tabs : []} onPick={(n) => { setFocus(null); setPicked(n); }}
          sites={sites} reads={reads} read={reads[target]} error={gasRead.error} reload={gasRead.reload}
        />
      )}
      </LanesContext.Provider>
    </GasMenuContext.Provider>
  );
}

/** The menu's one-line gas status: actions left where the node charges, else what it asks. */
function gasLabel(summary: GasSummary | null): string {
  if (!summary || summary.mode === null) return '…';
  if (summary.mode === 'enforce') return summary.actions === null ? '…' : `${summary.actions.toLocaleString('en-US')} actions`;
  return summary.mode === 'shadow' ? 'Not charged' : 'Free';
}

type Links = { bridge?: string; trade?: string };

function GasDialog({ open, onClose, theme, logo, appName, node, address, required, need, unpayable, process, deposit, links, onConnect, lanes, tabs, onPick, sites, reads, read, error, reload }: {
  open: boolean; onClose(): void; theme?: Parameters<typeof themeStyle>[0]; logo?: ReactNode | string; appName: string;
  lanes: Lanes | null;
  desk: GasConfig['desk']; node: string; address: string | null; required: boolean; process: string | null;
  need: number | null; unpayable: string[];
  deposit: NonNullable<GasProps['deposit']>; links: Links; onConnect(): void;
  tabs: GasSummary[]; onPick(node: string): void; sites: Site[]; reads: Record<string, Read | null | undefined>;
  read: Read | null | undefined; error: string; reload(): Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [wallet, setWallet] = useState<bigint | null>(null);
  const payId = read?.prices?.['pay-order']?.[0] ?? null;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  const loadWallet = useCallback(async () => {
    setWallet(payId && address ? await readWallet(node, payId, address) : null);
  }, [node, payId, address]);
  useEffect(() => {
    if (!open) return undefined;
    void loadWallet();
    window.addEventListener(GAS_CHANGED_EVENT, loadWallet);
    return () => window.removeEventListener(GAS_CHANGED_EVENT, loadWallet);
  }, [open, loadWallet]);

  const mode = modeOf(read);
  const charged = Boolean(read?.account && read.prices && mode === 'enforce');
  const token = read?.prices ? payToken(read.prices) : null;
  // The gas ledger's balance as the lanes read it, when they do.
  const held = lanes && payId ? lanes.held[payId] : undefined;
  const onLedger = held === undefined ? wallet : held;

  return createPortal(
    <dialog ref={ref} className="pwk pwk-dialog pwk-gas" style={themeStyle(theme)} aria-labelledby={titleId}
            data-wide={charged || undefined}
            onCancel={(e) => { e.preventDefault(); onClose(); }}
            onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      {open && (
        <div className="pwk-dialog-body">
          <header className="pwk-head">
            <AppLogo logo={logo} name={appName} />
            <div className="pwk-head-text">
              <span className="pwk-head-app">{appName}</span>
              <h2 id={titleId}>Network and gas</h2>
            </div>
            {address && <code className="pwk-mono pwk-gas-who" title={address}>{short(address)}</code>}
            <button type="button" className="pwk-close" aria-label="Close" onClick={onClose}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </header>
          {!address ? (
            <button type="button" className="pwk-btn pwk-btn-primary" onClick={onConnect}>Connect wallet</button>
          ) : (
            <>
              {error && (
                <div className="pwk-failure" role="alert"><span>{error}</span>
                  <button type="button" className="pwk-link" onClick={() => void reload()}>Retry</button></div>
              )}
              {tabs.length > 0 && (
                <div className="pwk-gas-tabs" role="tablist">
                  {tabs.map((t) => (
                    <button key={t.node} type="button" role="tab" className="pwk-btn" aria-selected={t.node === node} onClick={() => onPick(t.node)}>
                      <span>{t.host}</span>
                      <small className="pwk-mono" data-tone={t.actions === 0 ? 'bad' : t.low ? 'warn' : undefined}>{gasLabel(t)}</small>
                    </button>
                  ))}
                </div>
              )}
              {tabs.length > 0 && lanes && <FundAll lanes={lanes} sites={sites} reads={reads} first={required ? node : null} links={links} />}
              <div className="pwk-gas-grid">
                <NodeCard node={node} read={read} process={process} required={required} need={need} unpayable={unpayable} />
                {charged && <BalanceCard read={read!} process={process} required={required} />}
                {lanes && <LanesCard lanes={lanes} to={payId} decimals={token?.decimals ?? 6} symbol={token?.symbol ?? 'PUSD'} />}
              </div>
              {charged && (
                <TopUp node={node} address={address} prices={read!.prices!} account={read!.account!} process={process}
                       wallet={onLedger} deposit={deposit} links={links} lanes={lanes} />
              )}
            </>
          )}
        </div>
      )}
    </dialog>,
    document.body,
  );
}

function Row({ label, children, tone }: { label: string; children: ReactNode; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <div className="pwk-gas-row">
      <span>{label}</span>
      <strong data-tone={tone}>{children}</strong>
    </div>
  );
}

function NodeCard({ node, read, process, required, need = null, unpayable = [] }: {
  node: string; read: Read | null | undefined; process: string | null; required: boolean;
  /** What the refused action's whole chain needed held, and the nodes it reaches that take no gas from here. */
  need?: number | null; unpayable?: string[];
}) {
  const mode = modeOf(read);
  const prices = read?.prices ?? null;
  const price = mode === 'enforce' && prices ? writePrice(prices, { process }) : null;
  const perDollar = mode === 'enforce' && prices ? writesPerDollar(prices, process) : null;
  const actions = actionsOf(read, process);
  const refused = mode === 'enforce' && (required || actions === 0);
  return (
    <section className="pwk-gas-card">
      <h3>Node</h3>
      <div className="pwk-gas-node">
        <i data-tone={read === undefined ? undefined : 'good'} aria-hidden="true" />
        <code className="pwk-mono" title={node}>{hostOf(node)}</code>
      </div>
      <Row label="Gas" tone={mode === 'enforce' ? undefined : mode ? 'good' : undefined}>
        {mode === null ? '…' : mode === 'enforce' ? 'Required' : mode === 'shadow' ? 'Metered, not charged' : 'Free'}
      </Row>
      <Row label="Your writes" tone={mode === null ? undefined : refused ? 'bad' : 'good'}>
        {mode === null ? '…' : refused ? 'Refused until topped up' : mode === 'enforce' ? 'Paid from gas' : 'Not limited'}
      </Row>
      {price !== null && <Row label="Per action">{dollars(price)}</Row>}
      {perDollar !== null && <Row label="$1 buys">{count(perDollar)} actions</Row>}
      {need !== null && <Row label="This action" tone="bad">{dollars(need)}</Row>}
      {unpayable.length > 0 && <Row label="Not payable" tone="bad">{unpayable.map(hostOf).join(', ')}</Row>}
    </section>
  );
}

function BalanceCard({ read, process, required }: { read: Read; process: string | null; required: boolean }) {
  const { account, prices } = read as { account: GasAccount; prices: GasPrices };
  const actions = gasActions(account, prices, { process, pending: !read.noWelcome });
  const total = actions?.total ?? 0;
  const out = total <= 0;
  const low = !out && total <= LOW;
  const token = payToken(prices);
  const decimals = token?.decimals ?? 6;
  const symbol = token?.symbol ?? 'PUSD';
  const payId = prices['pay-order']?.[0];
  const own = BigInt(Math.max(0, Math.trunc(Number((payId && account.balances?.[payId]?.balance) ?? 0))));
  const granted = Number(account.welcome?.granted ?? 0);
  const left = Number(account.welcome?.left ?? 0);
  const offered = read.noWelcome ? 0 : Number((prices as { welcome?: { writes?: number } }).welcome?.writes ?? 0);
  const held = Number((account.chain as { held?: number } | undefined)?.held ?? 0);
  const tone = out ? 'bad' : low ? 'warn' : 'good';
  return (
    <section className="pwk-gas-card" data-tone={out && required ? 'bad' : undefined}>
      <h3>Gas <span className="pwk-gas-pill" data-tone={tone}>{out ? 'Out of gas' : low ? 'Low' : 'Active'}</span></h3>
      <div className="pwk-gas-big"><strong className="pwk-mono">{count(total)}</strong><span>actions left</span></div>
      <Row label="Balance">{formatUnits(own, decimals, 2)} {symbol}</Row>
      {granted > 0 ? <Row label="Sponsored" tone={left > 0 ? undefined : 'warn'}>{left > 0 ? `${count(left)} of ${count(granted)} left` : `${count(granted)} used`}</Row>
        : offered > 0 && <Row label="Sponsored">{count(offered)} at first action</Row>}
      {(actions?.grants ?? 0) > 0 && <Row label="From grants">{count(actions!.grants)}</Row>}
      {held > 0 && <Row label="Held">{dollars(held)}</Row>}
      <Row label="Today">{count(Number(account.today?.writes ?? 0))} actions</Row>
    </section>
  );
}

/** Links to more of the pay token, for a wallet that holds too little of it anywhere. */
function FundLinks({ links, symbol }: { links: Links; symbol: string }) {
  return (
    <>
      {links.bridge && <a className="pwk-link" href={links.bridge} target="_blank" rel="noreferrer noopener">Bridge {symbol}</a>}
      {links.trade && <a className="pwk-link" href={links.trade} target="_blank" rel="noreferrer noopener">Trade for {symbol}</a>}
    </>
  );
}

/** One click for every node the site writes to that is short of a session's gas. */
function FundAll({ lanes, sites, reads, first, links }: {
  lanes: Lanes; sites: Site[]; reads: Record<string, Read | null | undefined>; first: string | null; links: Links;
}) {
  const [amount, setAmount] = useState(PRESETS[0]);
  const prices = sites.map((s) => reads[s.node]?.prices).find(Boolean) ?? null;
  const token = prices ? payToken(prices) : null;
  const decimals = token?.decimals ?? 6;
  const symbol = token?.symbol ?? 'PUSD';
  const units = parseUnits(amount, decimals);
  const gas = Object.fromEntries(sites.map((s) => [s.node, reads[s.node] ?? null]));
  const plan = units !== null && units > 0n ? fundNodes({ nodes: sites, gas, held: lanes.held, amount: units, first }) : null;
  if (!plan?.short.length && !lanes.flow?.queue?.length) return null;
  const name = (n: string) => sites.find((s) => s.node === n)?.label ?? hostOf(n);
  const busy = Boolean(lanes.flow);
  return (
    <form className="pwk-gas-card pwk-gas-topup pwk-gas-all" onSubmit={(e) => { e.preventDefault(); if (plan?.covered && !busy) lanes.startAll(plan.goals); }}>
      <h3>Low on {plan?.short.length ?? 0} of {sites.length} nodes</h3>
      <div className="pwk-gas-amounts">
        {PRESETS.map((p) => (
          <button key={p} type="button" className="pwk-btn" aria-pressed={amount === p} onClick={() => setAmount(p)}>${p}</button>
        ))}
        <input className="pwk-gas-input pwk-mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())}
               aria-label={`Amount in ${symbol} per node`} aria-invalid={units === null || (plan !== null && !plan.covered)} />
      </div>
      <div className="pwk-gas-quote">
        <span data-tone={plan && !plan.covered ? 'bad' : undefined}>
          {plan ? `${plan.short.map(name).join(', ')} · ${formatUnits(plan.need, decimals, 2)} ${symbol}${plan.covered ? '' : ` · you hold ${formatUnits(plan.total, decimals, 2)}`}` : '—'}
        </span>
        {plan && !plan.covered && <FundLinks links={links} symbol={symbol} />}
      </div>
      <button type="submit" className="pwk-btn pwk-btn-primary" disabled={!plan?.covered || busy}>
        {busy ? 'In progress' : `Fund ${plan?.short.length ?? 0} nodes`}
      </button>
    </form>
  );
}

function TopUp({ node, address, prices, account, process, wallet, deposit, links, lanes }: {
  node: string; address: string; prices: GasPrices; account: GasAccount; process: string | null;
  wallet: bigint | null; deposit: NonNullable<GasProps['deposit']>; links: Links; lanes: Lanes | null;
}) {
  const token = payToken(prices);
  const decimals = token?.decimals ?? 6;
  const symbol = token?.symbol ?? 'PUSD';
  const payId = prices['pay-order']?.[0];
  const [amount, setAmount] = useState(PRESETS[0]);
  const [several, setSeveral] = useState(false);
  const [list, setList] = useState(address);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const units = parseUnits(amount, decimals);
  const parsed = useMemo(() => parseWallets(list), [list]);
  const wallets = several ? parsed.wallets : [];
  // The smallest share of the desk's equal split (the remainder goes to the first wallet).
  const share = units === null ? null : wallets.length ? units / BigInt(wallets.length) : units;
  const bought = share === null ? null : writesFor(toPusdUnits(share, token), prices, process);
  // The node matches a wallet's first deposit from its pool (gas-ledger §5); only shown for one's own.
  const row = payId ? account.balances?.[payId] : undefined;
  const first = !several && prices.match && Number(row?.deposited ?? 0) === 0 && Number(row?.matched ?? 0) === 0;
  const matchUnits = first && units !== null && prices.match
    ? [units * BigInt(Math.trunc(prices.match.percent)) / 100n, BigInt(Math.trunc(prices.match.cap))].reduce((a, b) => (a < b ? a : b))
    : 0n;
  const matched = matchUnits > 0n ? writesFor(toPusdUnits(matchUnits, token), prices, process) : null;
  const shortfall = units !== null && wallet !== null && units > wallet;
  // Short here: the planner says what it takes to bring the rest over, from what is read now.
  const preview = lanes && payId && units !== null && units > 0n && shortfall
    ? lanes.preview({ ledger: payId, amount: units, deposit: { node } }) : null;
  const step1 = preview && (preview.kind === 'move' || preview.kind === 'fuel') ? preview : null;
  const source = step1?.kind === 'move' ? step1.from : step1?.kind === 'fuel' ? step1.ledger : null;
  const plan = step1 !== null;
  const waiting = preview?.kind === 'wait' && (preview.stage === 'root' || preview.stage === 'credit');
  // Not enough of the token on any ledger, or (without lanes) in the wallet: where to get more.
  const total = lanes ? Object.values(lanes.held).reduce<bigint>((sum, v) => (typeof v === 'bigint' ? sum + v : sum), 0n) : wallet;
  const lacking = units !== null && total !== null && units > total;
  const busyFlow = Boolean(lanes?.flow);
  const flowGoal = lanes?.flow?.goal;
  const arriving = busyFlow && flowGoal?.deposit ? BigInt(flowGoal.amount) : 0n;
  const bad = units === null || units <= 0n || !token
    || (several && (!parsed.wallets.length || parsed.bad.length > 0 || parsed.tooMany));
  const invalid = bad || (shortfall && !plan) || busyFlow;
  const routeText = (() => {
    if (!source || !lanes || units === null) return '';
    const via = step1?.kind === 'move' && step1.via ? ` via ${lanes.ledger(step1.to)?.name ?? 'another ledger'}` : '';
    return `${formatUnits(units - (wallet ?? 0n), decimals, 2)} ${symbol} from ${lanes.ledger(source)?.name ?? 'another ledger'}${via}`;
  })();

  const submit = async () => {
    if (invalid || units === null) return;
    if (lanes && payId) {
      // One flow, re-planned as it goes: moves and fuel where needed, the deposit, the desk's credit.
      lanes.start({ ledger: payId, amount: units, deposit: { node } }, several ? parsed.wallets : undefined);
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const reply = await deposit(node, units, several ? parsed.wallets : undefined);
      if (reply && typeof reply === 'object' && 'error' in reply && (reply as { error?: unknown }).error) {
        throw new Error(String((reply as { error?: unknown }).error));
      }
      setResult({ ok: true, text: `Deposited ${formatUnits(units, decimals, decimals)} ${symbol}` });
      window.dispatchEvent(new Event(GAS_CHANGED_EVENT));
    } catch (err) {
      setResult({ ok: false, text: classify(err) === 'rejected' ? 'Request declined.' : messageOf(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="pwk-gas-card pwk-gas-topup" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h3>Top up <small className="pwk-mono">Wallet {wallet === null ? '—' : `${formatUnits(wallet, decimals, 2)} ${symbol}`}</small></h3>
      <div className="pwk-gas-amounts">
        {PRESETS.map((p) => (
          <button key={p} type="button" className="pwk-btn" aria-pressed={amount === p} onClick={() => setAmount(p)}>${p}</button>
        ))}
        <input className="pwk-gas-input pwk-mono" inputMode="decimal" value={amount}
               onChange={(e) => setAmount(e.target.value.trim())}
               aria-label={`Amount in ${symbol}`} aria-invalid={units === null || (shortfall && !plan && !waiting && !arriving)} />
      </div>
      <div className="pwk-gas-quote">
        <span data-tone={shortfall && !plan && !waiting && !arriving ? 'bad' : undefined}>
          {busyFlow ? (arriving ? `${formatUnits(arriving, decimals, 2)} ${symbol} in progress` : `${symbol} on its way`)
            : waiting ? `${symbol} on its way`
            : plan ? routeText
            : shortfall ? (lanes ? `You hold ${formatUnits(total ?? 0n, decimals, 2)} ${symbol}` : `Wallet has ${formatUnits(wallet ?? 0n, decimals, 2)} ${symbol}`)
            : bought === null ? '—'
              : `+${count(bought)} actions${wallets.length > 1 ? ' each' : ''}${matched ? ` · +${count(matched)} matched` : ''}`}
        </span>
        {lacking ? <FundLinks links={links} symbol={symbol} />
          : links.bridge && <a className="pwk-link" href={links.bridge} target="_blank" rel="noreferrer noopener">Get {symbol}</a>}
      </div>
      <label className="pwk-gas-check">
        <input type="checkbox" checked={several} onChange={(e) => setSeveral(e.target.checked)} />
        Pay for several wallets
      </label>
      {several && (
        <div className="pwk-gas-wallets">
          <textarea className="pwk-mono" value={list} onChange={(e) => setList(e.target.value)} rows={3} spellCheck={false}
                    aria-label="Wallets" aria-invalid={parsed.bad.length > 0 || parsed.tooMany} />
          <small data-tone={parsed.bad.length || parsed.tooMany ? 'bad' : undefined}>
            {parsed.tooMany ? `At most ${GAS_MAX_FOR} wallets`
              : parsed.bad.length ? `Not a wallet: ${parsed.bad[0]}`
                : `${parsed.wallets.length} wallet${parsed.wallets.length === 1 ? '' : 's'}`}
          </small>
        </div>
      )}
      {result && <div className={result.ok ? 'pwk-gas-done' : 'pwk-failure'} role={result.ok ? 'status' : 'alert'}><span>{result.text}</span></div>}
      <button type="submit" className="pwk-btn pwk-btn-primary" disabled={invalid || busy} aria-busy={busy || undefined}>
        {busy || lanes?.signing ? <span className="pwk-spin" aria-hidden="true" />
          : busyFlow ? 'In progress'
            : `${plan ? 'Move and deposit' : 'Deposit'} ${units === null ? '' : `${formatUnits(units, decimals, decimals)} ${symbol}`}`}
      </button>
    </form>
  );
}

/**
 * Shows `children` once the connected wallet can write on every node the site
 * declares; until then, one prompt: connect, then pay for gas (the gas
 * dialog, which moves the token over or links to more). Renders nothing while
 * a remembered wallet is restoring or the nodes are being read, so a reload
 * does not flash it. Once through, a wallet stays through while connected: a
 * write refused later opens the gas dialog instead.
 */
export function GasGate({ children, chain = 'ao' }: { children?: ReactNode; chain?: string }) {
  const kit = useOptionalWallet();
  const menu = useGasMenu();
  const passed = useRef<string | null>(null);
  const address = kit?.account(chain)?.address ?? null;
  const nodes = menu?.summary?.nodes ?? (menu?.summary ? [menu.summary] : []);
  const read = nodes.length > 0 && nodes.every((n) => n.mode !== null && (n.mode !== 'enforce' || n.actions !== null));
  const empty = nodes.filter((n) => n.mode === 'enforce' && n.actions === 0);
  if (address && read && !empty.length) passed.current = address;
  if (address && passed.current === address) return <>{children}</>;
  if (!kit || kit.restoring || (address && !read)) return null;
  return (
    <div className="pwk pwk-gate" style={themeStyle(kit.app.theme)}>
      <section className="pwk-gate-card">
        <AppLogo logo={kit.app.logo} name={kit.app.name} />
        <h2>{kit.app.name}</h2>
        {!address ? (
          <button type="button" className="pwk-btn pwk-btn-primary" onClick={() => kit.open(chain)}>Connect wallet</button>
        ) : (
          <>
            <p data-tone={menu?.status ? 'warn' : 'bad'}>{menu?.status?.text ?? 'No gas'}</p>
            {empty.map((n) => <div className="pwk-gas-row" key={n.node}><span>{n.host}</span><strong data-tone="bad">0 actions</strong></div>)}
            <button type="button" className="pwk-btn pwk-btn-primary" onClick={() => menu?.open()}>{menu?.status ? 'Open' : 'Pay for gas'}</button>
          </>
        )}
      </section>
    </div>
  );
}
