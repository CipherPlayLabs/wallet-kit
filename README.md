# @paralith/wallet-kit

A wallet button and connect dialog for AO apps, in React. It covers:

- **AO wallets:** Wander or any ArConnect-compatible extension, Gleam, PermawebOS, and a key kept in the browser.
- **Other chains, if you add them:** EVM wallets through EIP-6963 (MetaMask, Rabby and the like) and Solana and Sui wallets through Wallet Standard.

The account menu always has four rows: Copy address, Switch wallet, Gas and Disconnect. Anything else a site wants in that menu is an extension.

It's used on every [Paralith](https://paralithmarkets.com) site.

```sh
npm install @paralith/wallet-kit
```

## Quick start

```tsx
import { aoSource, CHAINS, useWalletKit, WalletButton, WalletKit } from '@paralith/wallet-kit';
import '@paralith/wallet-kit/style.css';

const sources = [aoSource()]; // module scope: a new array every render re-reads every wallet

export function App() {
  const kit = useWalletKit({
    app: { name: 'My App', logo: '/logo.svg' },
    chains: [CHAINS.ao],
    sources,
    storageKey: 'my-app.wallet',
  });
  return (
    <WalletKit kit={kit}>
      <header><WalletButton /></header>
    </WalletKit>
  );
}
```

`useWallet()` returns the kit anywhere below `<WalletKit>`. `kit.account('ao')` is the connected account or `null`, and `kit.open('ao')` opens the connect dialog.

Reloads restore silently: a wallet that already trusts the site comes back without prompting, and one that is locked is picked up when it unlocks.

## Signing

`aoSource()` drives this package's AO signer, `@paralith/wallet-kit/ao`. Sign with the same module, so the button and your transport always agree on which wallet is signing:

```ts
import { configureWallet, getWallet } from '@paralith/wallet-kit/ao';

configureWallet({ appName: 'My App', storageNamespace: 'my-app' }); // once, before connecting
const signed = await getWallet()!.signDataItem({ data: '', tags: [{ name: 'Action', value: 'Ping' }] });
```

If your app already has a wallet module, pass it in instead: `aoSource(myWalletModule)`. It only needs the methods `AoWalletApi` lists.

Signing with the browser key needs `@dha-team/arbundles` installed alongside the kit, and `Buffer` in the page. Most bundlers supply `Buffer` through a Node polyfill plugin, such as `vite-plugin-node-polyfills`.

## Gas

On a HyperBEAM node running `~gas-ledger@1.0`, writes cost gas. Give the kit the node your site writes to, plus a way to send a deposit:

```tsx
import { depositGas } from '@paralith/wallet-kit/gas';

<WalletKit
  kit={kit}
  gas={{
    node: 'https://your-node.example',
    deposit: (node, amount, forWallets) => depositGas({ node, amount, forWallets, send }),
  }}
>
```

`send({ process, node, tags })` signs a message and posts it to `node`. That's the one piece the kit can't do for you, because it is your transport.

The menu's Gas row shows how many actions the wallet has left. It opens a dialog with:
- the node's prices
- the wallet's balance and any free actions
- a top-up, which also offers the node's first-deposit match.

A node without the device reads as Free, and the kit polls nothing there.

A site that writes to more than one node lists them all, with what one session does on each:

```tsx
gas={{
  nodes: [
    { node: TABLES_NODE, label: 'Tables', actions: { Bet: 10, Cashout: 1 } },
    { node: LOBBY_NODE, label: 'Lobby', actions: { Chat: 5 } },
  ],
  fund: { bridge: 'https://bridge.example', trade: 'https://trade.example' },
}}
```

The Gas row shows the node most in need, and warns once the wallet has fewer actions left there than one session takes. The dialog has a tab per node, and a Fund button that tops up every node that is short, one after another. Where the wallet's token on every ledger doesn't cover it, the dialog links to `fund.bridge` and `fund.trade` instead.

Wrap the part of the site that needs gas in `<GasGate>`. It shows a connect prompt, then a single pay prompt if the wallet has no actions left on a node, and the site once it has. It renders nothing while a remembered wallet reconnects, so a reload doesn't flash it.

```tsx
<GasGate><Casino /></GasGate>
```

When the node refuses a write with `402`, have your transport call `announceGasRequired(err)` from `@paralith/wallet-kit/gas`. That opens the dialog on the node that refused. Dispatch `GAS_CHANGED_EVENT` after a deposit made outside the dialog.

`useGasMenu()` gives the same summary to your own components, for example a meter in the page header.

### Gas token on several ledgers

A hypertoken such as PUSD keeps one ledger per node, and a node's gas is paid on just one of them: its price table's `pay-order[0]`. Name the token's ledgers and the wallet funds its own gas from wherever it holds the token:

```tsx
gas={{
  node,
  lanes: {
    ledgers: [{ name: 'L1', id: L1, node: NODE_1 }, { name: 'L2', id: L2, node: NODE_2 }, { name: 'L3', id: L3, node: NODE_3 }],
    root: { id: ROOT, node: NODE_1 },
  },
}}
```

The dialog lists the wallet's balance on each ledger, with Move here on each other ledger that holds some, and a top-up the gas ledger can't cover becomes Move and deposit. A planner then works it out and re-plans after every step:
- It moves the token one hop, or two through a ledger both ends accept (the root's `bridgeinfo`).
- A move is signed on the source ledger's own node. If the wallet can't pay for that write there, the planner first deposits gas on that node from the same ledger. That deposit is free.
- Then the deposit itself, then the desk's credit.
- A deposit that stalls is planned around where another way exists.
- Nothing moves while another of the wallet's moves is on its way.

Each step shows where it stands, and what its signature costs: a desk deposit the node lists as free, or one action on the node it goes to. The flow is saved per wallet and read back from what the ledgers publish, so a reload picks it up. It only asks the wallet to sign while the dialog is open. The kit signs with the connected AO wallet and sends each write to the node that runs its process, so `deposit` is optional too.

No id lives in the kit: every ledger, root, desk and node comes from this config or from what the root publishes (`bridgeinfo`), so a fresh deployment is a config change and nothing else (`test/id-literals.test.mjs` enforces it).

### `@paralith/wallet-kit/lanes`

The same, without React, for any site that moves the token. Layer 1 is the primitives:

```ts
import { createLanes, ReplyTimeoutError } from '@paralith/wallet-kit/lanes';

const lanes = createLanes({ ledgers, root });
await lanes.balances(address?);                      // atoms on every ledger AND the root, from published state
await lanes.routes(from, to);                        // the legal hops by the registry alone, or null — never an illegal one
lanes.route(from, to, quantity, await lanes.accepts()); // the same, with quantities
await lanes.move({ from, to, quantity });            // one Ledger-Move, sent to `from`'s own node (the safe mover:
                                                     // a reply that times out keeps its slot; resolve() follows it, never re-signs)
await lanes.resolve(flow);                           // fill in the MoveId of a timed-out move from its slot
await lanes.moves(address);                          // every move: root, credit, done or rejected
await lanes.fund({ address, goal: { ledger: L3, amount, deposit: { node: NODE_3 } } }); // the planner, to the end
await lanes.fundAll({ address, goals: fundNodes({ nodes, gas, held, amount }).goals }); // every short node
```

Layer 2 is one call on top — declare what an action needs, get the one legal move that fills it:

```ts
const n = await lanes.need({ at: L3, amount: 1_500_000n });
if (!n.ok) {
  show(n.text);              // "You have 2 PUSD on L1 — move 1.50 to L3."
  await n.run?.({ onStep }); // drives the move to the end; no run means get more of the token first
}
```

In React, `useNeed({ at, amount })` answers the same from the lanes `<WalletKit gas>` already reads, and its `run()` shows every step in the gas dialog (`FlowSteps`). PUSD first, but shaped for any token: `asset` names the symbol and decimals, and another token's ledgers are another `createLanes`.

`nextGasStep` is the planner as a pure function. `sendSigned`, `readReply` and `sendAndReply` are the transport: sign, schedule on a node, and read the slot's reply.

### The two peer protocols

How a move is settled is read per destination, so one config spans a migration (`peer: 'auto'`, the default):

- **answers** — the root settles each move (`ledgermoves` receipts) and the destination acknowledges a credit window (`laneinfo.moveCredit`).
- **high-water** — trusted peers credit immediately; there are no answers and no window. The destination publishes `laneinfo.applied[<source>]`, the highest move id it has applied in order, and the source re-sends anything above it until it is passed. The mark is the only receipt: a move is done exactly when the mark covers its id, a re-sent credit changes nothing, and a row the source has trimmed still completes from the mark alone.

Force a reading with `peer: 'answers' | 'highwater'` — forced high-water never assumes a move done while the destination's mark is unread. Either way the 0.4.2 rule stands: a signed move that times out is recorded with its slot and followed; it is never re-signed from scratch.

## Extending the menu

Any component under `<WalletKit>` can add rows to the account menu, and a line under the button, for as long as it is mounted:

```tsx
import { Glyph, useWalletExtension } from '@paralith/wallet-kit';

function Rewards({ points, open }: { points: number; open(): void }) {
  useWalletExtension('rewards', {
    items: [
      { id: 'rewards', label: 'Rewards', icon: Glyph.star, detail: points.toLocaleString(), order: 200, run: open },
      { id: 'board', label: 'Leaderboard', icon: Glyph.board, href: '/leaderboard', order: 210 },
    ],
  });
  return null;
}
```

How items behave:
- **Action or link:** an item takes either `run` or `href`. Set `external` to open the link in a new tab.
- **Detail:** right-aligned text in the row. `tone: 'warn' | 'bad'` colours it.
- **Order:** rows sort by `order`, then by `id`. Gas is 100, and extensions default to 500.
- **Same id:** an item with the same `id` as an existing one replaces it.
- **Removing:** passing `null` takes the extension's rows away.

The kit's own Gas row is registered the same way, so an extension can do anything the kit's own rows do.

For rows on one button only, pass `items` to that `WalletButton`. They appear after Switch wallet.

## Theming

Pass `app.theme` to set the colours. Each value can be any CSS colour, including a reference to your own tokens:

```ts
theme: { accent: 'hsl(var(--primary))', surface: 'rgb(var(--surface))', radius: '12px' }
```

The theme keys are `accent`, `accentText`, `surface`, `raised`, `text`, `muted`, `border`, `good`, `warn`, `bad`, `radius`, `font`, `mono` and `backdrop`.

All styles sit under `.pwk` and use `--pwk-*` variables.

## More chains

```ts
import { getWallets } from '@wallet-standard/app';
import { aoSource, CHAINS, evmSource, standardSource, SOLANA_NETWORK, type StandardRegistry } from '@paralith/wallet-kit';

const registry = () => getWallets() as unknown as StandardRegistry;
const sources = [
  aoSource(),
  evmSource({ chain: 'base', chainId: 8453, name: 'Base', rpc: 'https://mainnet.base.org' }),
  standardSource(registry, SOLANA_NETWORK),
];
// chains: [CHAINS.ao, CHAINS.base, CHAINS.solana]
```

With more than one chain, the dialog shows a tab per chain and the menu lists one account per chain.

## Sites on one domain

Set `hintDomains: ['example.com']` so that `game.example.com` can offer the wallet the person last used on `trade.example.com` as a one-click Reconnect.

Only the wallet's id, its public address and its display name are shared. No key material is.

## Analytics

`analytics: { identify, reset, track }` follows the connected AO account, including silent restores, and reports `wallet_connected` and `wallet_disconnected`. Nothing is sent anywhere unless you pass it.

## License

MIT
