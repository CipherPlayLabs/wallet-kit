import {
  aoSource, CHAINS, evmSource, Glyph, useWalletExtension, useWalletKit, WalletButton, WalletKit,
} from '@paralith/wallet-kit';

const NODE = 'https://hyperbeam.paralithmarkets.com';
const sources = [
  aoSource(),
  evmSource({ chain: 'base', chainId: 8453, name: 'Base', rpc: 'https://mainnet.base.org' }),
];

/** An extension: the rows a site adds to the menu. */
function Extras() {
  useWalletExtension('demo', {
    items: [
      { id: 'docs', label: 'Docs', icon: Glyph.board, href: 'https://github.com/CipherPlayLabs/wallet-kit#readme', external: true, order: 200 },
      { id: 'tour', label: 'Show me around', run: () => undefined, order: 600 },
    ],
  });
  return null;
}

export function App() {
  const kit = useWalletKit({
    app: { name: 'wallet-kit demo' },
    chains: [CHAINS.ao, CHAINS.base],
    sources,
    storageKey: 'wallet-kit-demo',
  });
  return (
    <WalletKit kit={kit} gas={{ node: NODE, deposit: async () => undefined }}>
      <Extras />
      <header className="bar">
        <strong>wallet-kit</strong>
        <WalletButton />
      </header>
    </WalletKit>
  );
}
