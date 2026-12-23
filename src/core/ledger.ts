export interface LedgerRow { readonly slice: string; readonly attempt: number; readonly tokens: number; readonly seconds: number; readonly accepted: boolean }

/** Ціна прийнятого зрізу = усі токени/хвилини разом із невдалими / кількість прийнятих (6.3). 0 прийнятих → null. */
export function costPerAccepted(rows: readonly LedgerRow[]): { tokens: number; minutes: number } | null {
  const accepted = new Set(rows.filter((r) => r.accepted).map((r) => r.slice)).size;
  if (accepted === 0) return null;
  const tokens = rows.reduce((a, r) => a + r.tokens, 0);
  const seconds = rows.reduce((a, r) => a + r.seconds, 0);
  return { tokens: tokens / accepted, minutes: seconds / 60 / accepted };
}
