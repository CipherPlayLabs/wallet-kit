import type { GasSend } from './gas.mjs';
export const READ_GRANT_UNITS: number;
export const READ_GRANT_LOW: number;
export const READ_KEY_TTL_MS: number;
export const READ_GRANT_RETRY_MS: number;
export interface FreeRead { process?: string; path: string }
export function matchesFreeRead(list: FreeRead[] | null | undefined, path: string, method?: string): boolean;
export function readNeedsSignature(prices: unknown, path: string): boolean;
export function newReadKey(subtle?: SubtleCrypto): Promise<JsonWebKey>;
export function addressOf(n: string, subtle?: SubtleCrypto): Promise<string>;
export function signReadHeaders(jwk: JsonWebKey, path: string, subtle?: SubtleCrypto): Promise<Record<string, string>>;
export interface ReadSigner {
  headersFor(url: string): Promise<Record<string, string> | null>;
  address(): string | null;
  revoke(): Promise<void>;
}
export function createReadSigner(options: {
  node: string;
  account: string;
  send: GasSend<unknown>;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  subtle?: SubtleCrypto;
  fetch?: typeof fetch;
  grantUnits?: number;
  lowUnits?: number;
  ttlMs?: number;
  now?: () => number;
  recheckMs?: number;
  grantWaitMs?: number;
}): ReadSigner;
