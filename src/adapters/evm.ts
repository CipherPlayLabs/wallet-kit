/**
 * EVM wallets, found the standard way: EIP-6963. Each wallet announces itself
 * with its own name and icon, so Phantom's EVM shim cannot pose as MetaMask.
 * A pre-6963 extension still shows up as `window.ethereum`.
 */
import type { WalletAdapter, WalletSource } from '../types';

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<any>;
  on?(event: string, listener: (...args: any[]) => void): void;
  removeListener?(event: string, listener: (...args: any[]) => void): void;
}
interface Announced { info: { rdns: string; name: string; icon?: string }; provider: Eip1193 }

export interface EvmNetwork {
  /** The kit's chain id: 'base', 'sepolia', ... */
  chain: string;
  chainId: number;
  name: string;
  rpc: string;
  explorer?: string;
  symbol?: string;
}

/** Only `data:image/` icons; Phantom's EVM icon arrives with a leading newline, hence the trim. */
export const safeIcon = (icon?: string) => {
  const trimmed = icon?.trim();
  return trimmed && /^data:image\//.test(trimmed) ? trimmed : undefined;
};

const announced = new Map<string, Announced>();
const discovery = new EventTarget();
let listening = false;
function listen() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('eip6963:announceProvider', (event) => {
    const detail = (event as CustomEvent<Announced>).detail;
    if (!detail?.info?.rdns || announced.has(detail.info.rdns)) return;
    announced.set(detail.info.rdns, detail);
    discovery.dispatchEvent(new Event('change'));
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}
listen();

/** An EVM provider by its EIP-6963 id; `injected` is a pre-6963 extension. */
export function evmProvider(id: string): Eip1193 | null {
  if (typeof window === 'undefined') return null;
  if (id === 'injected') return ((window as any).ethereum as Eip1193) ?? null;
  return announced.get(id)?.provider ?? null;
}

const hex = (n: number) => `0x${n.toString(16)}`;

/** Put a provider on the network, adding it first if the wallet does not know it. */
export async function ensureNetwork(provider: Eip1193, net: EvmNetwork) {
  const want = hex(net.chainId);
  if ((await provider.request({ method: 'eth_chainId' })) === want) return;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] });
  } catch (error) {
    if ((error as { code?: number }).code !== 4902) throw error;
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [{
        chainId: want, chainName: net.name, rpcUrls: [net.rpc],
        nativeCurrency: { name: 'Ether', symbol: net.symbol ?? 'ETH', decimals: 18 },
        blockExplorerUrls: net.explorer ? [net.explorer] : undefined,
      }],
    });
  }
}

function formatEth(wei: bigint, symbol: string): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''} ${symbol}`;
}

export function evmSource(net: EvmNetwork, install = { name: 'MetaMask', url: 'https://metamask.io/download' }): WalletSource {
  const adapter = (id: string, name: string, icon?: string): WalletAdapter => ({
    chain: net.chain,
    id,
    name,
    icon,
    installed: true,
    portable: true,
    async connect(silent) {
      const provider = evmProvider(id);
      if (!provider) return [];
      const accounts: string[] = await provider.request({ method: silent ? 'eth_accounts' : 'eth_requestAccounts' });
      // A refused network switch still leaves the accounts connected: the kit shows "wrong network".
      if (accounts.length && !silent) await ensureNetwork(provider, net).catch(() => undefined);
      return accounts;
    },
    async disconnect() {
      // Not every EVM wallet can revoke; forgetting it here is enough.
      try { await evmProvider(id)?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }); }
      catch { /* unsupported */ }
    },
    watch(onAccounts) {
      const provider = evmProvider(id);
      const listener = (accounts: string[]) => onAccounts(accounts);
      provider?.on?.('accountsChanged', listener);
      return () => provider?.removeListener?.('accountsChanged', listener);
    },
    network: {
      name: net.name,
      async check() {
        const provider = evmProvider(id);
        return !provider || (await provider.request({ method: 'eth_chainId' })) === hex(net.chainId);
      },
      async switch() {
        const provider = evmProvider(id);
        if (provider) await ensureNetwork(provider, net);
      },
      watch(onChange) {
        const provider = evmProvider(id);
        provider?.on?.('chainChanged', onChange);
        return () => provider?.removeListener?.('chainChanged', onChange);
      },
    },
    async balance(address) {
      const provider = evmProvider(id);
      if (!provider) return null;
      if ((await provider.request({ method: 'eth_chainId' })) !== hex(net.chainId)) return null;
      const wei = await provider.request({ method: 'eth_getBalance', params: [address, 'latest'] });
      return formatEth(BigInt(wei), net.symbol ?? 'ETH');
    },
  });

  return {
    chain: net.chain,
    adapters() {
      const out = [...announced.values()].map(({ info }) => adapter(info.rdns, info.name, safeIcon(info.icon)));
      // MetaMask first: it is the one most people mean by "an EVM wallet".
      out.sort((a, b) => Number(b.id === 'io.metamask') - Number(a.id === 'io.metamask'));
      if (!out.length && typeof window !== 'undefined' && (window as any).ethereum) out.push(adapter('injected', 'Browser wallet'));
      if (!out.length) {
        out.push({ ...adapter(`get:${install.name}`, install.name), installed: false, installUrl: install.url });
      }
      return out;
    },
    subscribe(onChange) {
      discovery.addEventListener('change', onChange);
      return () => discovery.removeEventListener('change', onChange);
    },
  };
}
