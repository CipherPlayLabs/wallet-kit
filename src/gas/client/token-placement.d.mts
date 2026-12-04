export interface TokenGraph {
  node?: string;
  marketNode?: string;
  processes?: {
    rune?: string;
    berries?: Record<string, string>;
    rng?: { token?: string };
    rugless?: { winToken?: string };
    yap?: { token?: string; legacyToken?: string };
    pusd?: string;
    pusdLedger?: string;
    pusdLedgers?: Array<{ id?: string }>;
  };
  protocolNodes?: { rng?: string; rugless?: string; yap?: string };
}
export type TokenShape = 'bucket' | 'map' | 'key' | 'probe';
export function tokenBalanceKey(address: string): string;
export function tokenPlacement(graph: TokenGraph, token: string): { node: string; shape: TokenShape };
export function readHeldAtoms(
  shape: TokenShape,
  readKey: (key: string) => Promise<unknown> | unknown,
  address: string,
): Promise<{ atoms: string | null; layout: 'bucket' | 'map' | 'key' | null }>;
