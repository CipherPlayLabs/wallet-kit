import type { FailureKind } from './types';

/**
 * What went wrong, in the terms a person can act on.
 *
 * Wallets say "no" in a dozen spellings: EIP-1193 code 4001, Wallet Standard
 * and Wander rejections as plain messages ("User rejected", "denied",
 * "cancelled", "closed"). A locked wallet is likewise only ever a message.
 */
export function classify(reason: unknown): FailureKind {
  const code = (reason as { code?: unknown } | null)?.code;
  const text = reason instanceof Error ? reason.message : String(reason ?? '');
  if (code === 4001 || code === 'ACTION_REJECTED') return 'rejected';
  if (/\b(reject|rejected|denied|declined|cancel+ed|cancel|closed|dismissed|user abort)/i.test(text)) return 'rejected';
  if (/\block(ed)?\b|unlock/i.test(text)) return 'locked';
  if (code === 4902 || /unrecognized chain|wrong (network|chain)|switch (network|chain)/i.test(text)) return 'network';
  if (/not (detected|installed|found)|no .* (extension|wallet) (was )?detected/i.test(text)) return 'missing';
  return 'error';
}

export function messageOf(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : String(reason ?? '');
  return text.trim() || 'The wallet did not answer.';
}

export const short = (id: string) => (id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);
