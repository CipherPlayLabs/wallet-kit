/**
 * declare -> offer -> move, in one card: the site declares what an action
 * needs (1.50 PUSD on the Tables ledger), `useNeed` answers from published
 * state with the one legal move that fills it, and one click drives it
 * through the kit's own flow — fuel, hops, re-reads — shown by `FlowSteps`.
 *
 * `#need` runs the answers protocol (the root settles), `#need-hw` the
 * high-water one (peers credit immediately; the destination publishes its
 * applied mark). The kit's config is IDENTICAL in both: it tells them apart
 * by what the ledgers publish.
 */
import { useEffect } from 'react';
import {
  aoSource, CHAINS, FlowSteps, useLanesContext, useNeed, useWallet, useWalletKit, WalletButton, WalletKit,
} from '@paralith/wallet-kit';
import { createLanes } from '@paralith/wallet-kit/lanes';
import { GAS_NODE, LEDGERS, ROOT, NODES, demoSigner, setAddress } from './federation';

const sources = [aoSource()];
const AT = LEDGERS[2]; // the Tables ledger (L3): only takes moves from L1
const AMOUNT = 1_500_000n; // 1.50 PUSD

function Follow() {
  const address = useWallet().account('ao')?.address ?? null;
  useEffect(() => setAddress(address), [address]);
  return null;
}

function NeedCard() {
  const connected = Boolean(useWallet().account('ao')?.address);
  const lanes = useLanesContext();
  const need = useNeed({ at: AT.id, amount: AMOUNT });
  return (
    <main className="bar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
      <h2 style={{ margin: 0 }}>Join a table · 1.50 PUSD on {AT.name}</h2>
      {!connected ? <p>Connect a wallet to check.</p>
        : need.ok === null ? <p>Reading the ledgers…</p>
        : need.ok ? <p data-need-ok>Covered — you hold enough on {AT.name}.</p>
        : (
          <>
            <p data-need-offer>{need.text}</p>
            <button type="button" onClick={() => need.run()} disabled={!need.offer || need.running}>
              {need.running ? 'Moving…' : 'Move it'}
            </button>
          </>
        )}
      {lanes && <FlowSteps lanes={lanes} decimals={6} symbol="PUSD" />}
    </main>
  );
}

export function NeedDemo() {
  const kit = useWalletKit({ app: { name: 'Need demo' }, chains: [CHAINS.ao], sources, storageKey: 'wallet-kit-need-demo' });
  return (
    <WalletKit kit={kit} gas={{
      nodes: [{ node: GAS_NODE, label: 'Tables', actions: { Bet: 10, Cashout: 1 } }],
      deposit: (node, amount, forWallets) => createLanes({ ledgers: LEDGERS, signer: demoSigner }).deposit({ node, amount, forWallets }),
      lanes: { ledgers: LEDGERS, root: { id: ROOT, node: NODES[LEDGERS[0].id] }, signer: demoSigner },
    }}>
      <Follow />
      <header className="bar">
        <strong>wallet-kit · need</strong>
        <WalletButton />
      </header>
      <NeedCard />
    </WalletKit>
  );
}
