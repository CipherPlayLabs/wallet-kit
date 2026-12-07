export interface Signer { signDataItem(item: { data: string | Uint8Array; target?: string; tags?: Array<{ name: string; value: string }> }): Promise<ArrayBuffer> }
type Tags = Array<{ name: string; value: string }> | Record<string, string>;
export const ADMISSION_BUDGET_MS: number;
export const REPLY_MS: number;
export function scheduleSigned(args: { node: string; process: string; signed: ArrayBuffer | Uint8Array; fetch?: typeof fetch; budgetMs?: number; announce?: boolean }): Promise<number>;
export function sendSigned(args: { node: string; process: string; tags: Tags; data?: string | Uint8Array; signer: Signer; fetch?: typeof fetch; budgetMs?: number; onSigned?: () => void }): Promise<number>;
export class ReplyTimeoutError extends Error { name: 'ReplyTimeoutError'; slot: number }
export function parseReply(text: string): unknown;
export function readReply(node: string, process: string, slot: number, options?: { fetch?: typeof fetch; timeoutMs?: number }): Promise<Record<string, unknown>>;
export function sendAndReply(args: { node: string; process: string; tags: Tags; data?: string | Uint8Array; signer: Signer; fetch?: typeof fetch; budgetMs?: number; onSigned?: () => void }): Promise<{ slot: number; reply: Record<string, unknown> }>;
