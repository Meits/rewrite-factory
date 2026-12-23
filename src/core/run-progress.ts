import type { RunState } from './run-machine.ts';
import type { SliceStatus } from './slice-machine.ts';

export const RUN_ORDER: readonly RunState[] = [
  'INIT', 'CAPTURING', 'CATALOG_REVIEW', 'SPEC_FROZEN', 'SCAFFOLD', 'SLICES', 'INTEGRATION', 'HOLDOUT', 'RELEASE_REVIEW', 'DONE',
];

export interface SliceProgress {
  readonly id: string;
  readonly status: SliceStatus;
  readonly rounds: number;
  readonly model?: string;
  readonly lastGate?: string;
}

/** Знімок стану прогону для переглядача. Пише драйвер у store/run-progress.json; тут лише форма і читання. */
export interface RunProgress {
  readonly runId: string;
  readonly state: RunState;
  readonly startedAt: string;
  readonly updatedAt: string;
  /** Коли востаннє була реальна робота (ворота, знятий ключ, байти агента). Таймерне оновлення updatedAt її не підміняє. */
  readonly lastWorkAt?: string;
  readonly waitingFor?: string;
  readonly budget: { readonly maxMs: number; readonly usedMs: number; readonly maxAttempts: number; readonly usedAttempts: number };
  readonly slices: readonly SliceProgress[];
  readonly catalog?: { readonly expected: number; readonly covered: number };
}

export type RunHealth = 'running' | 'waiting-human' | 'stalled' | 'finished';

export const STALL_MS = 3 * 60 * 1000;

/** Момент останньої ознаки життя: реальна робота, якщо драйвер її пише, інакше час запису стану. */
export function pulseAt(p: Pick<RunProgress, 'updatedAt' | 'lastWorkAt'>): number {
  const work = p.lastWorkAt === undefined ? Number.NaN : Date.parse(p.lastWorkAt);
  return Number.isNaN(work) ? Date.parse(p.updatedAt) : work;
}

export const withWork = (p: RunProgress, nowIso: string): RunProgress => ({ ...p, lastWorkAt: nowIso });

/** Завислий прогін видно по віку останнього запису (verification.md п.8), а не по тому, що написано в стані. */
export function progressHealth(p: RunProgress, now: number): RunHealth {
  if (p.state === 'DONE' || p.state === 'STOPPED') return 'finished';
  if (p.waitingFor !== undefined) return 'waiting-human';
  return now - pulseAt(p) > STALL_MS ? 'stalled' : 'running';
}

export function sliceCounts(p: RunProgress): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const s of p.slices) out[s.status] = (out[s.status] ?? 0) + 1;
  return out;
}

export function isRunProgress(x: unknown): x is RunProgress {
  const r = x as Partial<RunProgress> | null;
  return typeof r === 'object' && r !== null && typeof r.runId === 'string' && RUN_ORDER.concat('STOPPED').includes(r.state as RunState)
    && typeof r.updatedAt === 'string' && !Number.isNaN(Date.parse(r.updatedAt)) && typeof r.startedAt === 'string'
    && Array.isArray(r.slices) && typeof r.budget?.maxMs === 'number' && typeof r.budget?.usedMs === 'number';
}
