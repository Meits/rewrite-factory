// Чисте ядро: без I/O. Вердикт виводиться з результатів воріт для конкретного SHA, а не зі слів моделі.

export type GateStatus = 'PASS' | 'FAIL' | 'NEVER_RAN' | 'ERROR';

/** Чия вина в ERROR: фабрики (infra) чи кандидата (candidate). */
export type GateCause = 'infra' | 'candidate';

export interface GateResult {
  readonly gate: string;
  readonly status: GateStatus;
  readonly sha: string;
  readonly evidence: readonly string[];
  /** Є лише в ERROR. */
  readonly cause?: GateCause;
  /** Дорадчі ворота: у звіті й фідбеку є, на вердикт не впливають. */
  readonly advisory?: true;
}

export type Verdict = 'ACCEPTED' | 'REJECTED' | 'NOT_EARNED' | 'INFRA_ERROR';

/**
 * ACCEPTED   — усі ворота профілю пройдено для цього SHA.
 * REJECTED   — хоча б одні ворота дали FAIL для цього SHA.
 * NOT_EARNED — підстав вирішити немає: ворота не виконано, звіт для іншого SHA, воріт у профілі немає.
 * INFRA_ERROR — ворота не змогли виконатись через збій фабрики: це не вердикт про кандидата і не витрачає раунд.
 * ERROR з cause=candidate рахується як FAIL. Результати чужого SHA ігноруються (принципи 5.3, 6.2).
 */
export function decide(expectedGates: readonly string[], results: readonly GateResult[], sha: string): Verdict {
  const own = results.filter((r) => r.sha === sha);
  if (own.some((r) => r.status === 'FAIL' || (r.status === 'ERROR' && r.cause === 'candidate'))) return 'REJECTED';
  if (own.some((r) => r.status === 'ERROR')) return 'INFRA_ERROR';
  if (expectedGates.length === 0) return 'NOT_EARNED';
  const passed = new Set(own.filter((r) => r.status === 'PASS').map((r) => r.gate));
  return expectedGates.every((g) => passed.has(g)) ? 'ACCEPTED' : 'NOT_EARNED';
}
