/**
 * @paralith/wallet-kit -- one wallet button for AO and the chains around it.
 *
 *   const kit = useWalletKit({ app, chains, sources, storageKey });
 *   <WalletKit kit={kit} gas={{ node, deposit }}> ... <WalletButton /> ... </WalletKit>
 *
 * Import '@paralith/wallet-kit/style.css' once per site. The gas protocol
 * client, without React, is '@paralith/wallet-kit/gas'; the AO signer is
 * '@paralith/wallet-kit/ao'.
 */
export * from './types';
export { RESTORE_MS, useWalletKit, type WalletAnalytics, type WalletKit as WalletKitController, type WalletKitConfig } from './controller';
export {
  AppLogo, ConnectModal, Glyph, themeStyle, useOptionalWallet, useWallet, WalletButton, WalletIcon, WalletKit, WalletKitProvider,
  type WalletButtonProps, type WalletKitProps,
} from './ui';
export {
  createExtensionRegistry, useWalletExtension, useWalletExtensions,
  type ExtensionRegistry, type ExtensionSnapshot, type WalletExtension, type WalletMenuItem,
} from './extensions';
export { aoSource, type AoOptions, type AoWalletApi } from './adapters/ao';
export { ensureNetwork, evmProvider, evmSource, safeIcon, type Eip1193, type EvmNetwork } from './adapters/evm';
export {
  SOLANA_NETWORK, standardSource, SUI_NETWORK,
  type StandardAccount, type StandardNetwork, type StandardRegistry, type StandardWallet,
} from './adapters/standard';
export { AO_WALLET_LOGO, CHAIN_LOGO } from './logos';
export { Gas, GasGate, type GasConfig, type GasNode, type GasProps } from './gas/Gas';
export { useGasMenu, type GasMenu, type GasSummary } from './gas/context';
export { FlowSteps, LanesCard, useLanesContext, useNeed, type Lanes, type LanesConfig, type UseNeed } from './gas/lanes';
export { classify, messageOf, short } from './errors';
export { hintDomain, parseHints, serializeHints, HINT_COOKIE } from './hint';

import { CHAIN_LOGO } from './logos';
import type { ChainInfo } from './types';

/** Common networks, with their marks. */
export const CHAINS = {
  ao: { id: 'ao', name: 'AO', icon: CHAIN_LOGO.ao },
  base: { id: 'base', name: 'Base', icon: CHAIN_LOGO.base },
  sepolia: { id: 'base', name: 'Base Sepolia', icon: CHAIN_LOGO.base },
  ethereum: { id: 'ethereum', name: 'Ethereum', icon: CHAIN_LOGO.ethereum },
  solana: { id: 'solana', name: 'Solana', icon: CHAIN_LOGO.solana },
  sui: { id: 'sui', name: 'Sui', icon: CHAIN_LOGO.sui },
} satisfies Record<string, ChainInfo>;
