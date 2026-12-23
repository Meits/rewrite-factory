/** Пороги фіксуються до запуску (хеш у Run) і виконавцем не редагуються (спосіб 5). */
export interface ThresholdSet {
  readonly pixelmatchThreshold: number; // 0 = кожен відтінок
  readonly maxDiffPixels: number;       // 0 = точний збіг
  readonly geometryTolerancePx: number; // 0
  readonly pageHeightTolerancePx: number; // 0
  /** Допуск структури (x/y/w/h); без поля діє geometryTolerancePx. */
  readonly structTolPx?: number;
  /** Допуск висоти сторінки; без поля діє pageHeightTolerancePx. */
  readonly structTolHeightPx?: number;
  /** Не рахувати згладжені (AA) пікселі як розбіжність; без поля = рахувати. */
  readonly ignoreAntialiasing?: boolean;
  /** Піксельна перевірка ключів, нестабільних в A/A; без поля = так (як було до політики). */
  readonly pixelForAaUnstable?: boolean;
  /** Найбільша частка елементів екрана, текст яких можна виключити через volatile; без поля 0.1. */
  readonly volatileMaxShare?: number;
  /** Найменша частка текстових вузлів оригіналу, що мають бути в кандидата (ворота GV); без поля 0.6. */
  readonly textRecallMin?: number;
}

export const STRICT: ThresholdSet = { pixelmatchThreshold: 0, maxDiffPixels: 0, geometryTolerancePx: 0, pageHeightTolerancePx: 0 };

/** Прийнята політика: структура й стилі з допуском, піксель лише для A/A-стабільних ключів; 0.01 ≈ до 2 рівнів з 255; AA ігнорується і до 50 пікселів на знімок допустимо, бо контур і тіні на дробових координатах растеризуються по-різному в іншому фреймворку. */
export const POLICY: ThresholdSet = { ...STRICT, pixelmatchThreshold: 0.01, maxDiffPixels: 50, ignoreAntialiasing: true, structTolPx: 0.5, structTolHeightPx: 1, pixelForAaUnstable: false, volatileMaxShare: 0.1 };

export const structTol = (t: ThresholdSet): { px: number; heightPx: number } => ({ px: t.structTolPx ?? t.geometryTolerancePx, heightPx: t.structTolHeightPx ?? t.pageHeightTolerancePx });
export const volatileMaxShare = (t: ThresholdSet): number => t.volatileMaxShare ?? 0.1;

export const EXCEPTION_REASONS = ['brand', 'absent-feature', 'stand-data', 'read-only reference', 'architecture'] as const;
export type ExceptionReason = (typeof EXCEPTION_REASONS)[number];

export interface ExceptionEntry {
  readonly scope: string; // `${gate}:${slice}:${state}:${viewport}`; * дозволено сегментом
  readonly reason: ExceptionReason;
  readonly owner: string; // людина, що дозволила
  readonly expires: string; // YYYY-MM-DD
}

export function parseExceptions(raw: unknown): { ok: true; value: ExceptionEntry[] } | { ok: false; errors: string[] } {
  if (!Array.isArray(raw)) return { ok: false, errors: ['exceptions: потрібен масив'] };
  const errors: string[] = [];
  raw.forEach((e, i) => {
    if (typeof e?.scope !== 'string' || e.scope === '') errors.push(`#${i} scope`);
    if (!EXCEPTION_REASONS.includes(e?.reason)) errors.push(`#${i} reason поза переліком`);
    if (typeof e?.owner !== 'string' || e.owner === '') errors.push(`#${i} owner`);
    if (typeof e?.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.expires)) errors.push(`#${i} expires`);
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as ExceptionEntry[] };
}

export function isExcepted(entries: readonly ExceptionEntry[], scope: string, today: string): boolean {
  const parts = scope.split(':');
  return entries.some((e) => {
    if (e.expires < today) return false;
    const ep = e.scope.split(':');
    return ep.length === parts.length && ep.every((seg, i) => seg === '*' || seg === parts[i]);
  });
}
