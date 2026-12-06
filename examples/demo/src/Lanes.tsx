import { useEffect } from 'react';
import { aoSource, CHAINS, useWallet, useWalletKit, WalletButton, WalletKit } from '@paralith/wallet-kit';
import { createLanes } from '@paralith/wallet-kit/lanes';
import { GAS_NODE, LEDGERS, ROOT, NODES, demoSigner, setAddress } from './federation';

const sources = [aoSource()];

function Follow() {
  const address = useWallet().account('ao')?.address ?? null;
  useEffect(() => setAddress(address), [address]);
  return null;
}

/** The kit on a pretend federation: 12 PUSD on L2, gas paid on L3 (which only takes moves from L1), no gas on L2's node. */
export function LanesDemo() {
  const kit = useWalletKit({ app: { name: 'Lanes demo' }, chains: [CHAINS.ao], sources, storageKey: 'wallet-kit-lanes-demo' });
  return (
    <WalletKit kit={kit} gas={{
      node: GAS_NODE,
      deposit: (node, amount, forWallets) => createLanes({ ledgers: LEDGERS, signer: demoSigner }).deposit({ node, amount, forWallets }),
      lanes: { ledgers: LEDGERS, root: { id: ROOT, node: NODES[LEDGERS[0].id] }, signer: demoSigner },
    }}>
      <Follow />
      <header className="bar">
        <strong>wallet-kit · lanes</strong>
        <WalletButton />
      </header>
    </WalletKit>
  );
}
