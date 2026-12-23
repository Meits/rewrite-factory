import { isAbsolute } from 'node:path';
import { canonicalJson, sha256Hex } from './hash.ts';

export interface SourceItem { readonly role: 'front' | 'back' | 'mono'; readonly path: string }

/** Вхід запуску: що переписуємо, у що, як запустити оригінал, дані, бюджет. Holdout-розміри сюди НЕ входять (вони в Control/holdout.json). */
export const DEFAULT_INTEGRATION_RESERVE_MS = 15 * 60_000;

export interface RunManifest {
  readonly id: string;
  readonly sources: readonly SourceItem[];
  readonly target: { readonly description: string; readonly stack: string; readonly roles: readonly string[] };
  readonly reference: { readonly baseUrl: string; readonly startCommand?: string; readonly commit?: string; readonly localDb?: LocalDb };
  readonly data: { readonly kind: 'synthetic' | 'sanitized-dump'; readonly note: string };
  readonly budget: { readonly maxAttempts: number; readonly maxMs: number; /** Запас часу на INTEGRATION, HOLDOUT і EXPORT: стіна BUILD настає раніше на цю величину. */ readonly integrationReserveMs?: number };
  readonly visibleViewports: readonly number[];
  /** Ім'я набору генераторів із реєстру профілю пари; без поля механічного перенесення немає. */
  readonly generators?: string;
  /** Ліміти пулів драйвера: одночасні виконавці й одночасні оцінки. */
  readonly concurrency?: { readonly agents: number; readonly evals: number };
  /** Куди стадія EXPORT знімає готовий проєкт: абсолютний шлях поза прогоном. */
  readonly export?: { readonly dir: string };
}

/** Локальна копія БД еталона для записуючих обмінів: контейнер і адреса, що мусить бути петлею. */
export interface LocalDb { readonly container: string; readonly host?: string; readonly port?: number; readonly database?: string }

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

function isHttpUrl(v: string): boolean {
  try { return ['http:', 'https:'].includes(new URL(v).protocol); } catch { return false; }
}

/**
 * Адреса еталона для підстановки в API_URL кандидатового web: лише петля, бо сторінки ганяють проти живого локального оригіналу,
 * а не проти чужого сервера. Без шляху й кінцевого слеша: статичний сервер дописує свій шлях сам.
 */
export function localReferenceUrl(m: RunManifest): string {
  const raw = m.reference.baseUrl;
  if (!isHttpUrl(raw)) throw new Error(`reference.baseUrl «${raw}» не http/https URL`);
  const u = new URL(raw);
  if (!LOCAL_HOSTS.has(u.hostname)) throw new Error(`reference.baseUrl «${raw}»: еталон для API_URL має бути локальним (localhost/127.0.0.1)`);
  return u.origin;
}

export function validateManifest(raw: unknown): { ok: true; value: RunManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const r = (raw ?? {}) as Record<string, any>;
  if (typeof r.id !== 'string' || r.id === '') errors.push('id');
  if (!Array.isArray(r.sources) || r.sources.length === 0) errors.push('sources: потрібен хоча б один шлях');
  else for (const s of r.sources) {
    if (!['front', 'back', 'mono'].includes(s?.role) || typeof s?.path !== 'string' || s.path === '') errors.push('sources: role/path');
  }
  if (typeof r.target?.stack !== 'string' || typeof r.target?.description !== 'string') errors.push('target.stack/description');
  if (!Array.isArray(r.target?.roles) || r.target.roles.length === 0) errors.push('target.roles');
  if (typeof r.reference?.baseUrl !== 'string' || !isHttpUrl(r.reference.baseUrl)) errors.push('reference.baseUrl: потрібен http/https URL');
  if (r.reference?.commit !== undefined && !/^[0-9a-f]{40}$/.test(String(r.reference.commit))) errors.push('reference.commit: потрібен повний 40-значний SHA');
  if (!['synthetic', 'sanitized-dump'].includes(r.data?.kind)) errors.push('data.kind: лише synthetic|sanitized-dump (ПДн не вантажимо)');
  if (!(r.budget?.maxAttempts >= 1) || !(r.budget?.maxMs > 0)) errors.push('budget');
  if (r.budget?.integrationReserveMs !== undefined && !(Number.isFinite(r.budget.integrationReserveMs) && r.budget.integrationReserveMs >= 0)) errors.push('budget.integrationReserveMs: число мс ≥ 0');
  if (!Array.isArray(r.visibleViewports) || r.visibleViewports.length === 0) errors.push('visibleViewports');
  if (r.generators !== undefined && (typeof r.generators !== 'string' || r.generators === '')) errors.push('generators: непорожній рядок');
  if (r.concurrency !== undefined && !(Number.isInteger(r.concurrency?.agents) && r.concurrency.agents >= 1 && Number.isInteger(r.concurrency?.evals) && r.concurrency.evals >= 1)) errors.push('concurrency: agents і evals цілі ≥ 1');
  if (r.reference?.localDb !== undefined && (typeof r.reference.localDb?.container !== 'string' || r.reference.localDb.container === '')) errors.push('reference.localDb.container');
  if (r.export !== undefined && (typeof r.export?.dir !== 'string' || !isAbsolute(r.export.dir))) errors.push('export.dir: потрібен абсолютний шлях');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as RunManifest };
}

export const manifestHash = (m: RunManifest): string => sha256Hex(canonicalJson(m));
