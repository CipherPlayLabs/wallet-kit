/**
 * What the wallet menu needs to know about gas: the node this site writes to,
 * what the connected wallet has left there, and how to open the gas dialog.
 * Kept apart from the gas module so a site without gas bundles none of it.
 */
import { createContext, useContext } from 'react';

export interface GasSummary {
  node: string;
  /** The node's label, or its host. */
  host: string;
  /** off: no desk on the node; shadow: metered, not charged; enforce: writes are paid. */
  mode: 'off' | 'shadow' | 'enforce' | null;
  /** Actions left at the prices in force; null while unread or when the node does not charge. */
  actions: number | null;
  /** Fewer actions left than one session of the site takes (`want`). */
  low: boolean;
  /** Writes one session takes there: the site's declared actions, or a default. */
  want: number;
  /** Every node the site writes to; the summary itself is the one most in need. */
  nodes?: GasSummary[];
}

export interface GasMenu {
  summary: GasSummary | null;
  /** Where a running gas flow stands ("Moving PUSD", "Sign in wallet"), or null. */
  status: { text: string; tone?: 'warn' | 'bad' } | null;
  open(): void;
  /**
   * Move `quantity` (default: everything) the wallet holds on ledger `from` to
   * the gas ledger, through another ledger where it must, shown in the dialog.
   * false when it cannot (yet): no route read, not enough, or a move already running.
   */
  move(from: string, quantity?: bigint): boolean;
}
export const GasMenuContext = createContext<GasMenu | null>(null);
export const useGasMenu = () => useContext(GasMenuContext);
