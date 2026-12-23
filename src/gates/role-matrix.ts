import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareTracesPolicy, type TraceStep } from '../core/skeleton.ts';
import { structTol } from '../core/threshold.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx } from './context.ts';
import type { PageDiag } from '../adapters/browser.ts';

export type DeniedSnaps = { readonly refDir: string; readonly capDir: string; readonly skipped: ReadonlySet<string> } | { readonly infra: string };

export interface DeniedCell { readonly key: string; readonly ref?: readonly TraceStep[]; readonly got?: readonly TraceStep[] }

export interface DeniedCheck { readonly status: 'PASS' | 'FAIL' | 'NEVER_RAN'; readonly evidence: string[] }

/**
 * GR, чисто. Клітинка `denied`: скелет сторінки відмови кандидата дорівнює скелету відмови еталона.
 * Без еталона підстав судити немає (NEVER_RAN); без знімка кандидата це провал. Відсутність клітинок не є успіхом.
 */
export function checkDeniedCells(cells: readonly DeniedCell[], tolPx: number, heightTolPx: number): DeniedCheck {
  if (cells.length === 0) return { status: 'NEVER_RAN', evidence: ['клітинок denied немає: перевіряти нічого'] };
  const noRef = cells.filter((c) => c.ref === undefined);
  if (noRef.length > 0) return { status: 'NEVER_RAN', evidence: [`немає еталона для ${noRef.length} клітинок denied: ${noRef.slice(0, 5).map((c) => c.key).join(', ')}`] };
  const bad: string[] = [];
  for (const c of cells) {
    if (c.got === undefined) { bad.push(`${c.key}: немає знімка кандидата`); continue; }
    const d = compareTracesPolicy(c.ref!, c.got, tolPx, heightTolPx).diffs;
    if (d.length > 0) bad.push(`${c.key}: ${d.length} розбіжн. зі сторінкою відмови еталона; ${d[0]}`);
  }
  if (bad.length > 0) return { status: 'FAIL', evidence: [...bad.slice(0, 8), ...(bad.length > 8 ? [`…ще ${bad.length - 8}`] : [])] };
  return { status: 'PASS', evidence: [`клітинок denied ${cells.length}: скелет відмови збігається з еталоном`] };
}

/** Результат доступу клітинки denied: код відповіді документа й кінцевий шлях після перенаправлень. */
export interface DeniedAccess { readonly status: number | null; readonly finalUrl: string }

export interface DeniedAccessCell { readonly key: string; readonly ref?: DeniedAccess; readonly got?: DeniedAccess }

/** Хост і порт цілі та еталона різні за побудовою: порівнюється лише шлях із запитом. */
export function finalPath(url: string): string {
  try { const u = new URL(url); return (u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname) + u.search; } catch { return url; }
}

/**
 * GR v4, чисто. Клітинка `denied`: код відповіді й кінцевий URL кандидата дорівнюють еталонним.
 * Вигляд сторінки, на яку перенаправило, не порівнюється: доступ або відмовлено однаково, або ні.
 */
export function checkDeniedAccess(cells: readonly DeniedAccessCell[]): DeniedCheck {
  if (cells.length === 0) return { status: 'NEVER_RAN', evidence: ['клітинок denied немає: перевіряти нічого'] };
  const noRef = cells.filter((c) => c.ref === undefined);
  if (noRef.length > 0) return { status: 'NEVER_RAN', evidence: [`немає еталона для ${noRef.length} клітинок denied: ${noRef.slice(0, 5).map((c) => c.key).join(', ')}`] };
  const bad: string[] = [];
  for (const c of cells) {
    if (c.got === undefined) { bad.push(`${c.key}: немає результату доступу кандидата`); continue; }
    const rp = finalPath(c.ref!.finalUrl); const gp = finalPath(c.got.finalUrl);
    const why: string[] = [];
    if (c.ref!.status !== c.got.status) why.push(`код ${c.got.status} ≠ ${c.ref!.status}`);
    if (rp !== gp) why.push(`кінцевий URL ${gp} ≠ ${rp}`);
    if (why.length > 0) bad.push(`${c.key}: ${why.join('; ')}`);
  }
  if (bad.length > 0) return { status: 'FAIL', evidence: [...bad.slice(0, 8), ...(bad.length > 8 ? [`…ще ${bad.length - 8}`] : [])] };
  return { status: 'PASS', evidence: [`клітинок denied ${cells.length}: код відповіді й кінцевий URL збігаються з еталоном`] };
}

export interface RoleMatrixDeps {
  /** Знімок кандидата для видимих ширин (той самий, що використовують G5-G7). */
  readonly captureDir: (ctx: GateCtx) => Promise<string>;
  /** Ролі, вхід яких кандидат ще не реалізував: на рівні одиниці їхні клітинки відкладаються до INTEGRATION. */
  /** v4: еталон і кандидат для клітинок denied знімаються наживо; збій оригіналу повертається як infra. */
  readonly liveDenied?: (ctx: GateCtx, keys: readonly string[]) => Promise<DeniedSnaps>;
  readonly deferredRoles?: (ctx: GateCtx) => Promise<ReadonlySet<string>>;
}

const fileKey = (k: string): string => k.split(':').join('__');
const readDiag = (dir: string, key: string): Promise<DeniedAccess | undefined> =>
  readFile(join(dir, fileKey(key) + '.diag.json'), 'utf8').then((t) => { const d = JSON.parse(t) as PageDiag; return { status: d.status, finalUrl: d.finalUrl }; }, () => undefined);
const readTrace = (dir: string, key: string): Promise<TraceStep[] | undefined> =>
  readFile(join(dir, fileKey(key) + '.json'), 'utf8').then((t) => JSON.parse(t) as TraceStep[], () => undefined);

export function buildGR(deps: RoleMatrixDeps): Gate<GateCtx> {
  return {
    id: 'GR',
    async run(ctx, sha) {
      const all = ctx.v2?.deniedCells ?? [];
      // Маршрут без ролей із відмовою не має що перевіряти; відсутність клітинок на всьому прогоні ловить INTEGRATION.
      if (all.length === 0 && ctx.v2 !== undefined && !ctx.v2.integration) return { gate: 'GR', status: 'PASS', sha, evidence: ['у одиниці немає клітинок denied'] };
      const roleOf = (k: string): string => k.split(':')[0]!.split('.')[0]!;
      if (ctx.liveReference === true && deps.liveDenied !== undefined) {
        const deferred = deps.deferredRoles !== undefined ? await deps.deferredRoles(ctx) : new Set<string>();
        const keys = all.filter((k) => !deferred.has(roleOf(k)));
        if (keys.length === 0 && deferred.size > 0) return { gate: 'GR', status: 'PASS', sha, evidence: [`клітинки denied відкладено до INTEGRATION: ролі без входу в кандидаті ${[...deferred].join(', ')}`] };
        const snaps = await deps.liveDenied(ctx, keys);
        if ('infra' in snaps) return { gate: 'GR', status: 'ERROR', cause: 'infra', sha, evidence: [snaps.infra] };
        const live = keys.filter((k) => !snaps.skipped.has(roleOf(k)));
        if (live.length === 0) return { gate: 'GR', status: 'PASS', sha, evidence: [`клітинки denied відкладено до INTEGRATION: ролі без входу в кандидаті ${[...snaps.skipped].join(', ')}`] };
        const cells: DeniedAccessCell[] = [];
        for (const key of live) {
          ctx.onProgress?.({ type: 'key', gate: 'GR', key });
          const [ref, got] = await Promise.all([readDiag(snaps.refDir, key), readDiag(snaps.capDir, key)]);
          if (ref === undefined) return { gate: 'GR', status: 'ERROR', cause: 'infra', sha, evidence: [`оригінал не дав результату доступу для ${key}`] };
          cells.push({ key, ref, ...(got === undefined ? {} : { got }) });
        }
        const lr = checkDeniedAccess(cells);
        return { gate: 'GR', status: lr.status, sha, evidence: lr.evidence };
      }
      const refDir = join(ctx.control.dir, 'visible', 'ref');
      const allRefs = await Promise.all(all.map((k) => readTrace(refDir, k)));
      const haveRefs = all.length > 0 && allRefs.every((r) => r !== undefined);
      const deferred = haveRefs && deps.deferredRoles !== undefined ? await deps.deferredRoles(ctx) : new Set<string>();
      const keep = all.map((k) => !deferred.has(roleOf(k)));
      const keys = all.filter((_, i) => keep[i]);
      const refs = allRefs.filter((_, i) => keep[i]);
      if (keys.length === 0 && deferred.size > 0) return { gate: 'GR', status: 'PASS', sha, evidence: [`клітинки denied відкладено до INTEGRATION: ролі без входу в кандидаті ${[...deferred].join(', ')}`] };
      // Без еталона знімати кандидата марно: вердикт однаково NEVER_RAN.
      const capDir = haveRefs ? await deps.captureDir(ctx) : undefined;
      const cells: DeniedCell[] = [];
      for (const [i, key] of keys.entries()) {
        ctx.onProgress?.({ type: 'key', gate: 'GR', key });
        const got = capDir === undefined ? undefined : await readTrace(capDir, key);
        cells.push({ key, ...(refs[i] === undefined ? {} : { ref: refs[i] }), ...(got === undefined ? {} : { got }) });
      }
      const t = structTol(ctx.control.thresholds);
      const r = checkDeniedCells(cells, t.px, t.heightPx);
      return { gate: 'GR', status: r.status, sha, evidence: r.evidence };
    },
  };
}
