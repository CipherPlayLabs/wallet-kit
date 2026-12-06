/**
 * Gas in the wallet: which node this site writes to, whether that node charges
 * for a write, what the connected AO wallet has left there, and the top-up.
 *
 *   <WalletKit kit={kit} gas={{ node: HB_NODE, deposit: (node, amount, forWallets) => ... }}>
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
import { GasMenuContext, type GasMenu, type GasSummary } from './context';
import { LanesCard, flowLabel, useLanes, type Lanes, type LanesConfig } from './lanes';
import { createLanes } from '../lanes';

export { useGasMenu, type GasMenu, type GasSummary } from './context';
export type { Ledger, LanesConfig } from './lanes';

export interface GasConfig {
  /** The node this site writes to. */
  node: string;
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
  /** Where to get the pay token. */
  fundUrl?: string;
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
type Read = { desk: boolean; account: GasAccount | null; prices: GasPrices | null };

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
  return gasActions(read.account, read.prices, { process })?.total ?? null;
}

/** Poll `node` for `address` while `enabled`, and again whenever a deposit lands. */
function useGasRead(desk: GasConfig['desk'], node: string, address: string | null, everyMs: number, enabled: boolean) {
  const [read, setRead] = useState<Read | null | undefined>(undefined);
  const [error, setError] = useState('');
  const live = useRef(0);

  const load = useCallback(async () => {
    if (!address || !enabled) return;
    const ticket = ++live.current;
    try {
      const next = await readGas(desk, node, address);
      if (ticket === live.current) { setRead(next); setError(''); }
    } catch (err) {
      if (ticket === live.current) setError(messageOf(err));
    }
  }, [desk, node, address, enabled]);

  useEffect(() => { setRead(undefined); setError(''); }, [node, address]);
  useEffect(() => {
    if (!address || !enabled) return undefined;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, everyMs);
    const again = () => { void load(); };
    window.addEventListener(GAS_CHANGED_EVENT, again);
    return () => { window.clearInterval(timer); window.removeEventListener(GAS_CHANGED_EVENT, again); };
  }, [load, address, enabled, everyMs]);

  return { read, error, reload: load };
}

/** The kit's own deposit: signed by the connected AO wallet, sent to the node it pays. */
const kitDeposit = (node: string, amount: bigint, forWallets?: string[]) =>
  createLanes({ ledgers: [] }).deposit({ node, amount, forWallets });

export function Gas({ node: siteNode, desk, deposit: siteDeposit, processFor, fundUrl, chain = 'ao', lanes: lanesConfig, children }: GasProps) {
  const deposit = siteDeposit ?? kitDeposit;
  const kit = useOptionalWallet();
  const address = kit?.account(chain)?.address ?? null;
  const node = clean(siteNode);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [open, setOpen] = useState(false);
  const siteProcess = address ? processFor?.(address) ?? null : null;

  const site = useGasRead(desk, node, address, SUMMARY_MS, Boolean(address));
  const payId = site.read?.prices?.['pay-order']?.[0] ?? null;
  const token = site.read?.prices ? payToken(site.read.prices) : null;
  const nodes = useMemo(() => [node], [node]);
  const lanes = useLanes({ config: lanesConfig, address, nodes, watch: open, deposit: siteDeposit });
  const summary: GasSummary | null = address ? (() => {
    const actions = actionsOf(site.read, siteProcess);
    return { host: hostOf(node), mode: modeOf(site.read), actions, low: actions !== null && actions <= LOW };
  })() : null;

  // A write refused for gas opens the dialog on the node that refused it.
  useEffect(() => {
    const onRequired = (event: Event) => {
      const err = (event as CustomEvent<{ node?: string | null; process?: string | null; limit?: number | null; unpayable?: string[] } | undefined>).detail;
      setFocus({
        node: clean(err?.node || node), process: err?.process ?? null, required: true,
        need: err?.limit ?? null, unpayable: err?.unpayable ?? [],
      });
      setOpen(true);
    };
    window.addEventListener(GAS_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(GAS_REQUIRED_EVENT, onRequired);
  }, [node]);
  useEffect(() => { if (!address) setOpen(false); }, [address]);

  const lanesNow = useRef({ lanes, payId });
  lanesNow.current = { lanes, payId };
  const menu = useMemo<GasMenu>(() => ({
    summary,
    open: () => { setFocus(null); setOpen(true); },
    move: (from, quantity) => {
      const { lanes: l, payId: to } = lanesNow.current;
      if (!l || !to || from === to) return false;
      const started = l.moveAll(from, to, quantity);
      setFocus(null);
      setOpen(true);
      return started;
    },
  }), [summary?.host, summary?.mode, summary?.actions, summary?.low]); // eslint-disable-line react-hooks/exhaustive-deps

  const moving = flowLabel(lanes);
  useWalletExtension('gas', address ? {
    items: [{
      id: 'gas', label: 'Gas', icon: Glyph.bolt, order: 100, run: menu.open,
      detail: moving?.text ?? gasLabel(summary),
      tone: moving ? moving.tone : summary?.actions === 0 ? 'bad' : summary?.low ? 'warn' : undefined,
    }, ...laneRows(lanes, payId, token?.decimals ?? 6, token?.symbol ?? 'PUSD', menu.open)],
  } : null);

  const close = () => { setOpen(false); setFocus(null); };
  const target = focus?.node ?? node;

  return (
    <GasMenuContext.Provider value={address ? menu : null}>
      {children}
      {kit && (
        <GasDialog
          open={open && Boolean(address)} onClose={close} theme={kit.app.theme} logo={kit.app.logo} appName={kit.app.name}
          desk={desk} node={target} address={address} required={Boolean(focus?.required)}
          lanes={target === node ? lanes : null}
          need={focus?.need ?? null} unpayable={focus?.unpayable ?? []}
          process={focus?.process ?? siteProcess} deposit={deposit} fundUrl={fundUrl}
          onConnect={() => kit.open(chain)}
        />
      )}
    </GasMenuContext.Provider>
  );
}

/** One menu row per ledger: what the wallet holds there, and a move to the gas ledger from each other one. */
function laneRows(lanes: Lanes | null, to: string | null, decimals: number, symbol: string, open: () => void) {
  if (!lanes) return [];
  return lanes.config.ledgers.map((l, i) => {
    const atoms = lanes.held[l.id];
    const amount = atoms === undefined ? '…' : atoms === null ? '—' : formatUnits(atoms, decimals, 2);
    const away = Boolean(to && l.id !== to && atoms && atoms > 0n && !lanes.flow);
    return {
      id: `gas-lane-${l.id}`, label: `${symbol} ${l.name}`, order: 101 + i,
      detail: away ? `${amount} · Move here` : amount,
      run: () => { if (away && to) lanes.moveAll(l.id, to); open(); },
    };
  });
}

/** The menu's one-line gas status: actions left where the node charges, else what it asks. */
function gasLabel(summary: GasSummary | null): string {
  if (!summary || summary.mode === null) return '…';
  if (summary.mode === 'enforce') return summary.actions === null ? '…' : `${summary.actions.toLocaleString('en-US')} actions`;
  return summary.mode === 'shadow' ? 'Not charged' : 'Free';
}

function GasDialog({ open, onClose, theme, logo, appName, desk, node, address, required, need, unpayable, process, deposit, fundUrl, onConnect, lanes }: {
  open: boolean; onClose(): void; theme?: Parameters<typeof themeStyle>[0]; logo?: ReactNode | string; appName: string;
  lanes: Lanes | null;
  desk: GasConfig['desk']; node: string; address: string | null; required: boolean; process: string | null;
  need: number | null; unpayable: string[];
  deposit: NonNullable<GasProps['deposit']>; fundUrl?: string; onConnect(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { read, error, reload } = useGasRead(desk, node, address, DIALOG_MS, open);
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
              <div className="pwk-gas-grid">
                <NodeCard node={node} read={read} process={process} required={required} need={need} unpayable={unpayable} />
                {charged && <BalanceCard read={read!} process={process} required={required} />}
                {lanes && <LanesCard lanes={lanes} to={payId} decimals={token?.decimals ?? 6} symbol={token?.symbol ?? 'PUSD'} />}
              </div>
              {charged && (
                <TopUp node={node} address={address} prices={read!.prices!} account={read!.account!} process={process}
                       wallet={onLedger} deposit={deposit} fundUrl={fundUrl} lanes={lanes} />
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
  const actions = gasActions(account, prices, { process });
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
  const held = Number((account.chain as { held?: number } | undefined)?.held ?? 0);
  const tone = out ? 'bad' : low ? 'warn' : 'good';
  return (
    <section className="pwk-gas-card" data-tone={out && required ? 'bad' : undefined}>
      <h3>Gas <span className="pwk-gas-pill" data-tone={tone}>{out ? 'Out of gas' : low ? 'Low' : 'Active'}</span></h3>
      <div className="pwk-gas-big"><strong className="pwk-mono">{count(total)}</strong><span>actions left</span></div>
      <Row label="Balance">{formatUnits(own, decimals, 2)} {symbol}</Row>
      {granted > 0 && <Row label="Free actions">{count(left)} of {count(granted)}</Row>}
      {(actions?.grants ?? 0) > 0 && <Row label="From grants">{count(actions!.grants)}</Row>}
      {held > 0 && <Row label="Held">{dollars(held)}</Row>}
      <Row label="Today">{count(Number(account.today?.writes ?? 0))} actions</Row>
    </section>
  );
}

function TopUp({ node, address, prices, account, process, wallet, deposit, fundUrl, lanes }: {
  node: string; address: string; prices: GasPrices; account: GasAccount; process: string | null;
  wallet: bigint | null; deposit: NonNullable<GasProps['deposit']>; fundUrl?: string; lanes: Lanes | null;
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
            : shortfall ? `Wallet has ${formatUnits(wallet ?? 0n, decimals, 2)} ${symbol}`
            : bought === null ? '—'
              : `+${count(bought)} actions${wallets.length > 1 ? ' each' : ''}${matched ? ` · +${count(matched)} matched` : ''}`}
        </span>
        {fundUrl && <a className="pwk-link" href={fundUrl} target="_blank" rel="noreferrer noopener">Get {symbol}</a>}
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
