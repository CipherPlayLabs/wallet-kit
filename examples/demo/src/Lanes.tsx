import { useEffect } from 'react';
import { aoSource, CHAINS, GasGate, useWallet, useWalletKit, WalletButton, WalletKit } from '@paralith/wallet-kit';
import { createLanes } from '@paralith/wallet-kit/lanes';
import { GAS_NODE, LEDGERS, ROOT, NODES, demoSigner, setAddress } from './federation';

const sources = [aoSource()];
const ONE = new URLSearchParams(window.location.search).has('one');

function Follow() {
  const address = useWallet().account('ao')?.address ?? null;
  useEffect(() => setAddress(address), [address]);
  return null;
}

/** The kit on a pretend federation: 12 PUSD on L2; the site writes to L3's node (which only takes moves from L1) and L2's, with no gas on either. */
export function LanesDemo() {
  const kit = useWalletKit({ app: { name: 'Lanes demo' }, chains: [CHAINS.ao], sources, storageKey: 'wallet-kit-lanes-demo' });
  return (
    <WalletKit kit={kit} gas={{
      // `?one`: a site on one node, as Jackpot is.
      nodes: [{ node: GAS_NODE, label: 'Tables', actions: { Bet: 10, Cashout: 1 } },
        ...(ONE ? [] : [{ node: NODES[LEDGERS[1].id], label: 'Lobby', actions: { Chat: 5 } }])],
      fund: { bridge: 'https://example.com/bridge', trade: 'https://example.com/trade' },
      deposit: (node, amount, forWallets) => createLanes({ ledgers: LEDGERS, signer: demoSigner }).deposit({ node, amount, forWallets }),
      lanes: { ledgers: LEDGERS, root: { id: ROOT, node: NODES[LEDGERS[0].id] }, signer: demoSigner },
    }}>
      <Follow />
      <header className="bar">
        <strong>wallet-kit · lanes</strong>
        <WalletButton />
      </header>
      <GasGate><main className="bar">Site</main></GasGate>
    </WalletKit>
  );
}
