/**
 * Wallet Standard wallets (Solana, Sui): each registers itself with its own
 * name and icon, and says which chains and features it supports.
 *
 * The registry (`getWallets` from `@wallet-standard/app`, re-exported by
 * `@mysten/wallet-standard`) is passed in, so this kit pulls in no chain SDK.
 */
import { safeIcon } from './evm';
import type { WalletAdapter, WalletSource } from '../types';

export interface StandardAccount { address: string; chains: readonly string[] }
export interface StandardWallet {
  name: string;
  icon?: string;
  accounts: readonly StandardAccount[];
  features: Record<string, unknown>;
}
export interface StandardRegistry {
  get(): readonly StandardWallet[];
  on(event: 'register' | 'unregister', listener: () => void): () => void;
}

export interface StandardNetwork {
  /** The kit's chain id: 'solana', 'sui'. */
  chain: string;
  /** The Wallet Standard chain, e.g. 'solana:mainnet', 'sui:mainnet'. */
  standardChain: string;
  /** A wallet qualifies if it has any of these features. */
  features: string[];
}

export const SOLANA_NETWORK: StandardNetwork = {
  chain: 'solana', standardChain: 'solana:mainnet', features: ['solana:signAndSendTransaction'],
};
export const SUI_NETWORK: StandardNetwork = {
  chain: 'sui', standardChain: 'sui:mainnet', features: ['sui:signAndExecuteTransaction', 'sui:signAndExecuteTransactionBlock'],
};

const INSTALL: Record<string, { name: string; url: string }> = {
  solana: { name: 'Phantom', url: 'https://phantom.com/download' },
  sui: { name: 'Slush', url: 'https://slush.app' },
};

export function standardSource(registry: () => StandardRegistry, net: StandardNetwork): WalletSource {
  const wallets = () => registry().get().filter((w) => net.features.some((f) => f in w.features));
  const find = (name: string) => wallets().find((w) => w.name === name) ?? null;
  const accountsFor = (accounts: readonly StandardAccount[]) => accounts
    .filter((a) => a.chains.some((c) => c === net.standardChain || c.startsWith(`${net.chain}:`)))
    .map((a) => a.address);

  const adapter = (wallet: StandardWallet): WalletAdapter => ({
    chain: net.chain,
    id: wallet.name,
    name: wallet.name,
    icon: safeIcon(wallet.icon),
    installed: true,
    portable: true,
    async connect(silent) {
      const w = find(wallet.name);
      if (!w) return [];
      const feature = w.features['standard:connect'] as {
        connect(input?: { silent?: boolean }): Promise<{ accounts: readonly StandardAccount[] }>;
      } | undefined;
      if (!feature) return [];
      const { accounts } = await feature.connect(silent ? { silent: true } : undefined);
      return accountsFor(accounts);
    },
    async disconnect() {
      const off = find(wallet.name)?.features['standard:disconnect'] as { disconnect(): Promise<void> } | undefined;
      try { await off?.disconnect(); } catch { /* already gone */ }
    },
    watch(onAccounts) {
      const events = find(wallet.name)?.features['standard:events'] as {
        on(event: 'change', listener: (p: { accounts?: readonly StandardAccount[] }) => void): () => void;
      } | undefined;
      return events?.on('change', ({ accounts }) => { if (accounts) onAccounts(accountsFor(accounts)); }) ?? (() => undefined);
    },
  });

  return {
    chain: net.chain,
    adapters() {
      const out = wallets().map(adapter);
      const get = INSTALL[net.chain];
      if (!out.length && get) {
        out.push({
          chain: net.chain, id: `get:${get.name}`, name: get.name, installed: false, installUrl: get.url,
          connect: async () => [], disconnect: async () => undefined,
        });
      }
      return out;
    },
    subscribe(onChange) {
      const r = registry();
      const offs = [r.on('register', onChange), r.on('unregister', onChange)];
      return () => { for (const off of offs) off(); };
    },
  };
}
