export type ModelRole = 'executor' | 'reviewer' | 'catalog' | 'seam' | 'mechanical';

export interface ModelPolicy {
  readonly executor: string;
  readonly executorEscalated: string;
  /** Скільки невдалих раундів ТОГО Ж зрізу виконує базова модель, перш ніж піти на сильнішу. */
  readonly escalateAfterFailures: number;
  readonly reviewer: string;
  readonly catalog: string;
  readonly seam: string;
  readonly mechanical: string;
}

export const DEFAULT_MODEL_POLICY: ModelPolicy = {
  executor: 'claude-sonnet-5-5',
  executorEscalated: 'claude-opus-5-5',
  escalateAfterFailures: 2,
  reviewer: 'claude-opus-5-5',
  catalog: 'claude-sonnet-5-5',
  seam: 'claude-sonnet-5-5',
  mechanical: 'claude-haiku-5-5',
};

/**
 * Модель для ролі. Лише виконавець залежить від історії зрізу: `failedRounds` = раунди цього зрізу з REJECTED/NOT_EARNED.
 * Рецензент не ескалується і не залежить від виконавця: свіжу сесію забезпечує викликач, тут лише модель.
 */
export function modelFor(policy: ModelPolicy, role: ModelRole, failedRounds = 0): string {
  if (role === 'executor') return failedRounds >= policy.escalateAfterFailures ? policy.executorEscalated : policy.executor;
  return policy[role];
}

/** Політика з маніфесту/конфіга: відсутні поля беруться зі значень за замовчуванням, зайві чи некоректні = помилка (не мовчазна підміна). */
export function resolveModelPolicy(raw: unknown): { ok: true; value: ModelPolicy } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true, value: DEFAULT_MODEL_POLICY };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['models: очікується обʼєкт'] };
  const errors: string[] = [];
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!(k in DEFAULT_MODEL_POLICY)) errors.push(`models.${k}: невідоме поле`);
  const out: Record<string, string | number> = { ...DEFAULT_MODEL_POLICY };
  for (const [k, def] of Object.entries(DEFAULT_MODEL_POLICY)) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof def === 'number') {
      if (!Number.isInteger(v) || (v as number) < 1) errors.push(`models.${k}: потрібне ціле ≥ 1`);
      else out[k] = v as number;
    } else if (typeof v !== 'string' || v === '') errors.push(`models.${k}: потрібен непорожній рядок`);
    else out[k] = v;
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: out as unknown as ModelPolicy };
}
