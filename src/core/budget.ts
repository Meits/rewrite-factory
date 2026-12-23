export interface Budget {
  readonly maxAttempts: number;
  readonly maxMs: number;
}

export interface BudgetState {
  readonly attempts: number;
  readonly startedAt: number;
  readonly stopped: boolean;
}

export type BudgetCheck = { readonly ok: true } | { readonly ok: false; readonly reason: 'stopped' | 'attempts' | 'time' };

export function newBudgetState(now: number): BudgetState {
  return { attempts: 0, startedAt: now, stopped: false };
}

/** Чи можна починати ще одну спробу (принцип 3.3). STOP перемагає все. */
export function checkBudget(b: Budget, s: BudgetState, now: number): BudgetCheck {
  if (s.stopped) return { ok: false, reason: 'stopped' };
  if (s.attempts >= b.maxAttempts) return { ok: false, reason: 'attempts' };
  if (now - s.startedAt >= b.maxMs) return { ok: false, reason: 'time' };
  return { ok: true };
}

export function recordAttempt(s: BudgetState): BudgetState {
  return { ...s, attempts: s.attempts + 1 };
}

export function stopBudget(s: BudgetState): BudgetState {
  return { ...s, stopped: true };
}
