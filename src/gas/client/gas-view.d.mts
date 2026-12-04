import type { GasAccount, GasPrices } from './gas.mjs';

export type { GasAccount, GasPool, GasPrices } from './gas.mjs';

/** One row of `GET /~gas-ledger@1.0/top?n=`. */
export interface GasTopRow { account: string; 'spent-24h': number | string; 'writes-24h': number | string; kind: string }

export interface TokenRow { id: string; symbol: string; decimals: number; rate: [number, number] }

export const LOW: number;
export function toUnits(value: unknown): bigint;
export function writesFor(pusdUnits: unknown, prices: GasPrices | null | undefined, process?: string | null): number | null;
export function pusdToken(prices: GasPrices | null | undefined): TokenRow | null;
export function payToken(prices: GasPrices | null | undefined): TokenRow | null;
export function toPusdUnits(units: unknown, token: Pick<TokenRow, 'rate'> | null | undefined): bigint;
export function writesPerDollar(prices: GasPrices | null | undefined, process?: string | null): number | null;
export function parseUnits(text: string, decimals: number): bigint | null;
export function formatUnits(units: unknown, decimals: number, maxFrac?: number): string;
export function parseWallets(text: string): { wallets: string[]; bad: string[]; tooMany: boolean };
export function gasEnforced(account: GasAccount | null | undefined): boolean;
export function meterState(account: GasAccount | null | undefined, prices: GasPrices | null | undefined,
  process?: string | null): { count: number; welcome: boolean; low: boolean; perDollar: number | null } | null;
export function topUpNode(err: { node?: string | null } | null | undefined, graph?: unknown): string | null;
export function daysLeft(balance: unknown, burn24h: unknown): number | null;
