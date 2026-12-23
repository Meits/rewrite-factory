import { loginState, storageState, type Account } from '../adapters/login.ts';
import { join } from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { localReferenceUrl } from '../core/manifest.ts';
import { checkProvenance } from '../core/provenance.ts';
import { checkPortedTests, type ExpectedTest } from '../core/ported-tests.ts';
import { bodyMismatchSummary, compareExchanges, exchangeFileKey, type RecordedExchange, type Normalizer } from '../core/contract.ts';
import { compareTracesPolicy, diffByBlock, blockDone, type TraceStep } from '../core/skeleton.ts';
import { compareAssets, type AssetRec } from '../core/assets.ts';
import { evaluatePixel, type PixelResult, type PixelEval } from '../core/pixel-eval.ts';
import { expectedKeys, sweepScope, sweepWidths, volatileFor, type Catalog } from '../core/catalog.ts';
import { isExcepted, structTol, volatileMaxShare } from '../core/threshold.ts';
import { matchesAny } from '../core/glob.ts';
import { hashTreeMemo, readTree, copyTree, SOURCE_SKIP } from '../adapters/fs-tree.ts';
import { run } from '../adapters/exec.ts';
import { buildComponents } from '../adapters/stack-runner.ts';
import { prepareSlot } from '../adapters/build-slots.ts';
import { classifyExec } from '../core/failure-class.ts';
import { buildGO } from './ownership.ts';
import { buildGM } from './mapping.ts';
import { buildGD } from './schema.ts';
import { buildGR, type DeniedSnaps } from './role-matrix.ts';
import { g4Write } from './g4-write.ts';
import { capture, type CaptureOptions, type PageDiag } from '../adapters/browser.ts';
import { classifySmoke, isChromeStartFailure, isInfraLoginFailure, SMOKE_VIEWPORT, TEXT_RECALL_DEFAULT } from './smoke.ts';
import { diffPngs } from '../adapters/png-diff.ts';
import type { Gate } from '../core/pipeline.ts';
import { skipDirsOf, type GateCtx } from './context.ts';
import { startTarget, acquireTarget, releaseTarget } from './target.ts';

type Raw = { gate: string; status: 'PASS' | 'FAIL' | 'NEVER_RAN' | 'ERROR'; sha: string; evidence: string[]; cause?: 'infra' | 'candidate' };
const out = (gate: string, sha: string, status: Raw['status'], evidence: string[]): Raw => ({ gate, status, sha, evidence });

/**
 * Провал запуску інструмента. У v2 (`classifyFailures`) відсутній бінарник це збій фабрики, а не вина кандидата;
 * у v1 прапорця немає, і вердикт лишається FAIL.
 */
function toolFail(ctx: GateCtx, gate: string, sha: string, r: { code: number | null; out: string; timedOut: boolean }, kind: 'build-exit' | 'tests-exit' | 'lint-exit', evidence: string[]): Raw {
  if (ctx.classifyFailures === true && classifyExec(r, kind) === 'binary-missing') {
    return { gate, status: 'ERROR', cause: 'infra', sha, evidence: ['binary-missing: інструмента немає в середовищі фабрики', ...evidence] };
  }
  return out(gate, sha, 'FAIL', evidence);
}
const cap = (v: string[], n = 8): string[] => (v.length > n ? [...v.slice(0, n), `…ще ${v.length - n}`] : v);

const refTraces = async (dir: string, key: string): Promise<TraceStep[]> => JSON.parse(await readFile(join(dir, key + '.json'), 'utf8'));
const fileKey = (k: string) => { const [s, st, vp] = k.split(':'); return `${s}__${st}__${vp}`; };

function statesOf(c: Catalog, withActions: boolean): Catalog {
  return { version: c.version, slices: c.slices.map((s) => ({ ...s, states: s.states.filter((st) => (st.actions.length > 0) === withActions) })).filter((s) => s.states.length > 0) };
}

type Kind = 'visible' | 'holdout' | 'sweep' | 'smoke';
/** Знімок оригіналу наживо лежить у scratch оцінки: control/visible/ref для нього не потрібен. */
const liveRefDir = (ctx: GateCtx, k: Kind): string => join(ctx.scratchDir, 'cap-ref-' + k);
const isLive = (ctx: GateCtx, k: Kind): boolean => k === 'smoke' || (k === 'visible' && ctx.liveReference === true);
const refDirOf = (ctx: GateCtx, k: Kind): string => (isLive(ctx, k) ? liveRefDir(ctx, k) : k === 'sweep' ? join(ctx.control.dir, 'holdout', 'sweep', 'ref') : join(ctx.control.dir, k, 'ref'));
const viewportsOf = (ctx: GateCtx, k: Kind): readonly number[] =>
  k === 'smoke' ? [SMOKE_VIEWPORT] : k === 'visible' ? ctx.control.manifest.visibleViewports : k === 'holdout' ? ctx.control.holdoutViewports : ctx.control.sweep ? sweepWidths(ctx.control.sweep) : [];
const catalogOf = (ctx: GateCtx, k: Kind): Catalog => (k === 'sweep' ? sweepScope(statesOf(ctx.control.catalog, false), ctx.control.sweep?.roles) : k === 'smoke' ? smokeCatalog(ctx.control.catalog) : ctx.control.catalog);
const liveKeysOf = (ctx: GateCtx, kind: Kind): Set<string> => isLive(ctx, kind) ? new Set() : new Set((ctx.control.structUnstable ?? []).filter((x) => x.startsWith(kind + ':')).map((x) => x.slice(kind.length + 1)));
const redactKey = (k: string): string => k.split(':').slice(0, 2).join(':') + ':hidden';


const roleOfSlice = (sliceId: string): string => (sliceId.includes('.') ? sliceId.split('.')[0]! : 'anon');

/** Димовий тест: superadmin бачить усі сторінки; перший стан без дій на зріз. Без superadmin у каталозі беруться всі зрізи. */
function smokeCatalog(cat: Catalog): Catalog {
  const sa = cat.slices.filter((s) => roleOfSlice(s.id) === 'superadmin');
  const pick = sa.length > 0 ? sa : cat.slices;
  return { version: cat.version, slices: pick.map((s) => ({ ...s, states: s.states.filter((st) => st.actions.length === 0).slice(0, 1) })).filter((s) => s.states.length > 0) };
}

interface RoleLogins { readonly sessions: Map<string, string>; readonly deferred: Map<string, string>; /** Ролі, вхід яких зламався на боці інфраструктури (5xx, мережа): не провал сторінки. */ readonly infra?: Map<string, string> }

/** Кидається, коли вхід зламався інфраструктурою, а ворота не мають власного каналу ERROR. */
export class InfraLoginError extends Error {}
const roleLoginCache = new WeakMap<GateCtx, RoleLogins>();

/**
 * Вхід під ролями каталогу один раз на оцінку. На рівні одиниці роль, вхід якої кандидат ще не реалізував
 * (напр. сторінка входу за ключем належить іншій одиниці), відкладається до INTEGRATION: виконавець сторінки
 * не може цього виправити, а решта ролей перевіряється. На INTEGRATION невдалий вхід лишається провалом.
 */
async function roleLogins(ctx: GateCtx): Promise<RoleLogins> {
  const hit = roleLoginCache.get(ctx);
  if (hit !== undefined) return hit;
  const roles = [...new Set(ctx.control.catalog.slices.map((s) => roleOfSlice(s.id)))].filter((r) => r !== 'anon');
  const srv = roles.length === 0 ? undefined : await acquireTarget(ctx);
  const r = srv === undefined ? { sessions: new Map<string, string>(), deferred: new Map<string, string>() } : await roleSessions(ctx, srv.baseUrl, roles, ctx.requireAllTests !== true);
  roleLoginCache.set(ctx, r);
  return r;
}

const withoutDeferred = (cat: Catalog, deferred: ReadonlyMap<string, string>): Catalog =>
  deferred.size === 0 ? cat : { ...cat, slices: cat.slices.filter((s) => !deferred.has(roleOfSlice(s.id))) };

/** Каталог видимих станів без ролей, відкладених до INTEGRATION. */
async function visibleCatalog(ctx: GateCtx): Promise<Catalog> {
  return withoutDeferred(ctx.control.catalog, (await roleLogins(ctx)).deferred);
}

async function deferredLines(ctx: GateCtx): Promise<string[]> {
  const d = (await roleLogins(ctx)).deferred;
  return d.size === 0 ? [] : [`відкладено до INTEGRATION ролі без входу в кандидаті: ${[...d.entries()].map(([r, m]) => `${r} (${m})`).join('; ')}`];
}

/** Знімок кандидата має йти під тією самою роллю, що й еталон: вхід за контрактом оригіналу, файл сесії на роль. */
async function roleSessions(ctx: GateCtx, baseUrl: string, roles: readonly string[], deferOnFail: boolean): Promise<RoleLogins> {
  const out = new Map<string, string>();
  const deferred = new Map<string, string>();
  const infra = new Map<string, string>();
  if (roles.length === 0) return { sessions: out, deferred, infra };
  const accounts = await readFile(join(ctx.control.dir, 'private', 'accounts.json'), 'utf8').then((t) => JSON.parse(t) as Account[], () => null);
  if (accounts === null) throw new Error(`знімки потребують ролей (${roles.join(', ')}), а control/private/accounts.json немає`);
  for (const role of roles) {
    const a = accounts.find((x) => x.role === role);
    if (a === undefined) throw new Error(`роль ${role}: немає облікових даних у accounts.json`);
    let jar: string[];
    // Вхід за посиланням-ключем — серверний маршрут оригіналу, якого кандидат ще не має; куки сесії не залежать від порту.
    const loginBase = ctx.apiFrom === 'reference' ? localReferenceUrl(ctx.control.manifest) : baseUrl;
    try { jar = await loginState(loginBase, a); } catch (e) {
      if (isInfraLoginFailure((e as Error).message)) { infra.set(role, (e as Error).message); continue; }
      if (deferOnFail) { deferred.set(role, (e as Error).message); continue; }
      throw new Error(`вхід під роллю ${role} у кандидаті не вдався (контракт входу має збігатися з оригіналом): ${(e as Error).message}`);
    }
    const file = join(ctx.scratchDir, `session-${role}.json`);
    await writeFile(file, storageState(baseUrl, jar));
    out.set(role, file);
  }
  return { sessions: out, deferred, infra };
}

const REFERENCE_FETCH_MS = 15000;

/**
 * Запис заморожування старіє: відповіді від «зараз» (сьогодні, поточний місяць, хто на зміні) наступного дня
 * не збігаються з жодним правильним кандидатом. Тому еталон знімається з оригіналу (лише читання) тими самими
 * запитами безпосередньо перед кандидатом. Повертає рядок-причину, якщо оригінал недоступний.
 */
export async function recordReferenceNow(baseUrl: string, list: readonly (RecordedExchange & { path: string; role?: string })[], roles: readonly string[], accounts: readonly Account[]): Promise<RecordedExchange[] | string> {
  try {
    const jars = new Map<string, string[]>();
    for (const role of roles) {
      const a = accounts.find((x) => x.role === role);
      if (a === undefined) return `роль ${role}: немає облікових даних`;
      jars.set(role, await loginState(baseUrl, a));
    }
    const got: RecordedExchange[] = [];
    for (const e of list) {
      const jar = jars.get(e.role ?? 'anon');
      const r = await fetch(baseUrl + e.path, { headers: jar ? { cookie: jar.join('; ') } : {}, signal: AbortSignal.timeout(REFERENCE_FETCH_MS) });
      got.push({ id: e.id, status: r.status, body: await r.text() });
    }
    return got;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Chrome під навантаженням іноді не стартує: це збій фабрики, а не сторінки, тому до 3 спроб. */
async function captureWithRetry(o: CaptureOptions): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    try { return await capture(o); } catch (e) { if (attempt >= 3 || !isChromeStartFailure((e as Error).message)) throw e; }
  }
}

const liveRefErrorKey = (k: Kind): string => 'live-ref-error:' + k;

/** Оригінал знімається тим самим capture і під тими самими ролями безпосередньо перед кандидатом. Повертає причину недоступності замість кидка. */
async function snapReference(ctx: GateCtx, cat: Catalog, vps: readonly number[], outDir: string): Promise<string | undefined> {
  const refBase = (ctx.control.manifest as Partial<GateCtx['control']['manifest']> | undefined)?.reference?.baseUrl;
  try {
    if (refBase === undefined) throw new Error('у маніфесті немає reference.baseUrl');
    const roles = [...new Set(cat.slices.map((s) => roleOfSlice(s.id)))].filter((r) => r !== 'anon');
    const sessions = new Map<string, string>();
    if (roles.length > 0) {
      const accounts = await readFile(join(ctx.control.dir, 'private', 'accounts.json'), 'utf8').then((t) => JSON.parse(t) as Account[], () => null);
      if (accounts === null) throw new Error('немає control/private/accounts.json');
      for (const role of roles) {
        const a = accounts.find((x) => x.role === role);
        if (a === undefined) throw new Error(`роль ${role}: немає облікових даних`);
        const file = join(ctx.scratchDir, `session-ref-${role}.json`);
        await writeFile(file, storageState(refBase, await loginState(refBase, a)));
        sessions.set(role, file);
      }
    }
    await captureWithRetry({ baseUrl: refBase, catalog: cat, viewports: vps, outDir, readOnly: true, diagnostics: true, ...(sessions.size > 0 ? { storageStateFor: (id: string) => sessions.get(roleOfSlice(id)) } : {}) });
    return undefined;
  } catch (e) {
    return `еталон на ${refBase ?? '(не задано)'} не відповідає: ${(e as Error).message.split('\n')[0]}`;
  }
}

/** Недоступність оригіналу не кидається, а запам'ятовується для воріт. */
async function captureLiveReference(ctx: GateCtx, kind: Kind, cat: Catalog, vps: readonly number[]): Promise<void> {
  const err = await snapReference(ctx, cat, vps, liveRefDir(ctx, kind));
  if (err !== undefined) ctx.state.captures.set(liveRefErrorKey(kind), err);
}


/**
 * Клітинки denied не входять у каталог render-станів, тож і оригінал, і кандидат знімаються окремо: той самий маршрут
 * (з зрізу будь-якої ролі цього маршруту), та сама роль, один стан `denied`. Ролі без входу в кандидаті відкладаються.
 */
export async function captureDeniedCells(ctx: GateCtx, keys: readonly string[]): Promise<DeniedSnaps> {
  const byId = new Map(ctx.control.catalog.slices.map((s) => [s.id, s.route]));
  const slices = new Map<string, { id: string; route: string; states: { id: string; actions: never[] }[] }>();
  const vps = new Set<number>();
  for (const k of keys) {
    const [sliceId, state, vp] = k.split(':') as [string, string, string];
    const routeId = sliceId.slice(sliceId.indexOf('.') + 1);
    const route = [...byId].find(([id]) => id.slice(id.indexOf('.') + 1) === routeId)?.[1];
    if (route === undefined) return { infra: `немає шляху маршруту ${routeId} у каталозі для клітинки ${k}` };
    slices.set(sliceId, { id: sliceId, route, states: [{ id: state, actions: [] }] });
    vps.add(Number(vp));
  }
  const cat: Catalog = { version: 1, slices: [...slices.values()] };
  const refDir = join(ctx.scratchDir, 'cap-ref-denied');
  const capDir = join(ctx.scratchDir, 'cap-denied');
  const refErr = await snapReference(ctx, cat, [...vps], refDir);
  if (refErr !== undefined) return { infra: refErr };
  const srv = await acquireTarget(ctx);
  try {
    const logins = await roleLogins(ctx);
    if (logins.infra !== undefined && logins.infra.size > 0) return { infra: `збій інфраструктури при вході: ${[...logins.infra.entries()].map(([r, m]) => `${r} (${m})`).join('; ')}` };
    const sessions = new Map(logins.sessions);
    const skipped = new Set(logins.deferred.keys());
    const need = [...new Set(cat.slices.map((s) => roleOfSlice(s.id)))].filter((r) => r !== 'anon' && !sessions.has(r) && !skipped.has(r));
    if (need.length > 0) {
      const extra = await roleSessions(ctx, srv.baseUrl, need, ctx.requireAllTests !== true);
      if (extra.infra !== undefined && extra.infra.size > 0) return { infra: `збій інфраструктури при вході: ${[...extra.infra.entries()].map(([r, m]) => `${r} (${m})`).join('; ')}` };
      for (const [r, f] of extra.sessions) sessions.set(r, f);
      for (const r of extra.deferred.keys()) skipped.add(r);
    }
    const live: Catalog = { version: 1, slices: cat.slices.filter((s) => !skipped.has(roleOfSlice(s.id))) };
    if (live.slices.length > 0) await captureWithRetry({ baseUrl: srv.baseUrl, catalog: live, viewports: [...vps], outDir: capDir, readOnly: false, diagnostics: true, ...(sessions.size > 0 ? { storageStateFor: (id: string) => sessions.get(roleOfSlice(id)) } : {}) });
    return { refDir, capDir, skipped };
  } catch (e) {
    await releaseTarget(ctx).catch(() => undefined);
    throw e;
  }
}

/** Знімає кандидата (один раз на вид захоплення) у scratch; повторні ворота використовують кеш. */
export async function ensureCapture(ctx: GateCtx, kind: Kind): Promise<string> {
  const cached = ctx.state.captures.get(kind);
  if (cached !== undefined) return cached;
  const srv = await acquireTarget(ctx);
  const dir = join(ctx.scratchDir, 'cap-' + kind);
  try {
    const { sessions, deferred, infra } = await roleLogins(ctx);
    if (infra !== undefined && infra.size > 0) throw new InfraLoginError(`збій інфраструктури при вході: ${[...infra.entries()].map(([r, m]) => `${r} (${m})`).join('; ')}`);
    const cat = withoutDeferred(catalogOf(ctx, kind), deferred);
    const vps = viewportsOf(ctx, kind);
    if (isLive(ctx, kind)) await captureLiveReference(ctx, kind, cat, vps);
    await captureWithRetry({ baseUrl: srv.baseUrl, catalog: cat, viewports: vps, outDir: dir, readOnly: false, ...(kind === 'sweep' ? { totalTimeoutMs: 0 } : {}), ...(isLive(ctx, kind) || ctx.v4 === true ? { diagnostics: true } : {}), ...(sessions.size > 0 ? { storageStateFor: (id: string) => sessions.get(roleOfSlice(id)) } : {}) });
  } catch (e) {
    await releaseTarget(ctx).catch(() => undefined); // збій знімання: наступні ворота стартують чисту ціль
    throw e;
  }
  ctx.state.captures.set(kind, dir);
  return dir;
}

const aaDirOf = (ctx: GateCtx, k: Kind): string => (k === 'sweep' ? join(ctx.control.dir, 'aa', 'sweep') : join(ctx.control.dir, 'aa'));

interface Stability { readonly unstable: Set<string>; readonly noAA: number }
const stabilityCache = new WeakMap<GateCtx, Map<string, Stability>>();

/** Ключ нестабільний, якщо еталон і його повторний знімок (A/A) відрізняються за пікселями; без A/A-знімка ключ вважається стабільним. */
async function stabilityOf(ctx: GateCtx, kind: Kind, keys: readonly string[]): Promise<Stability> {
  const perCtx = stabilityCache.get(ctx) ?? new Map<string, Stability>();
  stabilityCache.set(ctx, perCtx);
  const ck = kind + ':' + keys.join(',');
  const hit = perCtx.get(ck);
  if (hit !== undefined) return hit;
  const unstable = new Set<string>(); let noAA = 0;
  for (const k of keys) {
    const f = fileKey(k) + '.png';
    const refPath = join(refDirOf(ctx, kind), f); const aaPath = join(aaDirOf(ctx, kind), f);
    const have = await Promise.all([refPath, aaPath].map((p) => readFile(p).then(() => true, () => false)));
    if (!have[0] || !have[1]) { noAA++; continue; }
    const d = await diffPngs(k, refPath, aaPath, 0);
    if (d.diffPixels > 0 || d.sizeMismatch) unstable.add(k);
  }
  const r = { unstable, noAA };
  perCtx.set(ck, r);
  return r;
}

interface PixelPlan { results: PixelResult[]; keys: string[]; allKeys: string[]; unstableKeys: string[]; noAA: number; capDir: string; liveExcluded: number }

async function comparePixels(ctx: GateCtx, kind: Kind, cat: Catalog, vps: readonly number[]): Promise<PixelPlan> {
  const capDir = await ensureCapture(ctx, kind);
  const refDir = refDirOf(ctx, kind);
  const allKeys = expectedKeys(cat, vps);
  const skipUnstable = ctx.control.thresholds.pixelForAaUnstable === false && !isLive(ctx, kind);
  const st = skipUnstable ? await stabilityOf(ctx, kind, allKeys) : { unstable: new Set<string>(), noAA: 0 };
  const live = liveKeysOf(ctx, kind);
  const keys = allKeys.filter((k) => !st.unstable.has(k) && !live.has(k));
  const results: PixelResult[] = [];
  const present = new Set((await readdir(capDir).catch(() => [])).map(String));
  for (const k of keys) {
    ctx.onProgress?.({ type: 'key', gate: 'pixel', key: k });
    const f = fileKey(k) + '.png';
    if (present.has(fileKey(k) + '.error.json')) {
      const msg = JSON.parse(await readFile(join(capDir, fileKey(k) + '.error.json'), 'utf8')).message as string;
      results.push({ key: k, diffPixels: 1, sizeMismatch: true, note: `дія недоступна: ${msg}` });
      continue;
    }
    if (!present.has(f)) continue; // немає знімка кандидата: evaluatePixel зарахує недобір
    const refPath = join(refDir, f);
    if (!(await readFile(refPath).then(() => true, () => false))) continue; // немає еталона: недобір, не успіх
    // Зображення розбіжностей лише для видимих розмірів: holdout і sweep виконавцю не показуються.
    const art = kind === 'visible' && ctx.artifactsDir !== undefined ? join(ctx.artifactsDir, fileKey(k)) : undefined;
    results.push(await diffPngs(k, refPath, join(capDir, f), ctx.control.thresholds.pixelmatchThreshold, art, ctx.control.thresholds.ignoreAntialiasing === true));
  }
  return { results, keys, allKeys, unstableKeys: [...st.unstable], noAA: st.noAA, capDir, liveExcluded: allKeys.filter((k) => live.has(k)).length };
}

/** Усі ключі A/A-нестабільні: піксельних перевірок немає, це провал, а не успіх. */

/** Куди дивитись виконавцеві: елементи еталона під областю розбіжності й найширший елемент при різній ширині знімка. Лише видимі ширини. */
async function elementHints(ctx: GateCtx, p: PixelPlan): Promise<string[]> {
  const out: string[] = [];
  const bad = p.results.filter((r) => r.diffPixels > ctx.control.thresholds.maxDiffPixels).slice(0, 3);
  for (const r of bad) {
    const steps = await refTraces(refDirOf(ctx, 'visible'), fileKey(r.key)).catch(() => undefined);
    const els = steps?.at(-1)?.skeleton.els;
    if (els === undefined) continue;
    if (r.sizeMismatch) {
      const m = /(\d+)×(\d+) ≠ (\d+)×(\d+)/.exec(r.note ?? '');
      if (m !== null && m[1] !== m[3]) {
        const widest = [...els].sort((a, b) => b.x + b.w - (a.x + a.w))[0];
        if (widest !== undefined) out.push(`підказка ${r.key}: ширина документа кандидата ${m[1]}, еталона ${m[3]}; найширший елемент еталона ${widest.key} (правий край ${Math.round(widest.x + widest.w)}) дає горизонтальне переповнення`);
      }
      continue;
    }
    const boxes = r.clusters !== undefined && r.clusters.length > 0 ? r.clusters.map((c) => c.box) : r.region === undefined ? [] : [r.region];
    const lines: string[] = [];
    for (const [x0, y0, x1, y1] of boxes) {
      const hit = els.filter((e) => e.w > 0 && e.h > 0 && e.x < x1 && e.x + e.w > x0 && e.y < y1 && e.y + e.h > y0).sort((a, b) => a.w * a.h - b.w * b.h).slice(0, 2);
      if (hit.length > 0) lines.push(`x ${x0}–${x1}, y ${y0}–${y1}: ${hit.map((e) => `${e.key} «${e.text.slice(0, 25)}» [${Math.round(e.x)},${Math.round(e.y)}, ${Math.round(e.w)}×${Math.round(e.h)}]`).join('; ')}`);
    }
    if (lines.length > 0) out.push(`підказка ${r.key}: еталонні елементи в скупченнях розбіжності: ${lines.join(' | ')}`);
  }
  return out;
}

function evalPixelPlan(gate: string, ctx: GateCtx, p: PixelPlan): PixelEval {
  if (p.allKeys.length > 0 && p.keys.length === 0) {
    return { status: 'FAIL', evidence: [`піксельних перевірок немає: усі ${p.allKeys.length} ключів нестабільні в еталоні, відсутність перевірки не є успіхом`] };
  }
  return evaluatePixel(gate, p.keys, p.results, ctx.control.thresholds, ctx.control.exceptions, ctx.control.today);
}

const volatileLine = (v: VolatileStat): string =>
  `volatile: виключено текст у ${v.excludedEls} елементах з ${v.totalEls} (ключів ${v.keys}); геометрія і стилі порівняні`;

const pixelLine = (p: PixelPlan): string =>
  `піксель: ${p.keys.length} ключів, лише структура (A/A-нестабільні): ${p.unstableKeys.length}${p.noAA > 0 ? `; A/A відсутній для ${p.noAA} ключів (вважаються стабільними)` : ''}${p.liveExcluded > 0 ? `; виключено як нестабільні за структурою в еталоні (живі дані): ${p.liveExcluded}` : ''}`;

interface VolatileStat { excludedEls: number; totalEls: number; keys: number }

async function geometry(ctx: GateCtx, kind: Kind, cat: Catalog, vps: readonly number[], gateId: string, redact: boolean, vol?: VolatileStat): Promise<string[]> {
  const capDir = await ensureCapture(ctx, kind);
  const refDir = refDirOf(ctx, kind);
  const t = ctx.control.thresholds; const tol = structTol(t); const maxShare = volatileMaxShare(t);
  const v: string[] = [];
  const live = liveKeysOf(ctx, kind);
  for (const k of expectedKeys(cat, vps)) {
    ctx.onProgress?.({ type: 'key', gate: gateId, key: k });
    if (live.has(k)) continue;
    if (isExcepted(ctx.control.exceptions, `${gateId}:${k}`, ctx.control.today)) continue;
    let ref: TraceStep[]; let got: TraceStep[];
    try { ref = await refTraces(refDir, fileKey(k)); got = await refTraces(capDir, fileKey(k)); } catch { v.push(`${redact ? redactKey(k) : k}: немає зліпка`); continue; }
    const [sl, stId] = k.split(':');
    const c = compareTracesPolicy(ref, got, tol.px, tol.heightPx, volatileFor(ctx.control.catalog, sl!, stId!));
    const label = redact ? redactKey(k) : k;
    if (vol !== undefined && c.volatileExcluded > 0) { vol.excludedEls += c.volatileExcluded; vol.totalEls += c.total; vol.keys++; }
    if (c.maxVolatileShare > maxShare) v.push(`${label}: volatile виключає ${c.volatileExcluded} з ${c.total} елементів (${Math.round(c.maxVolatileShare * 100)}% > ${Math.round(maxShare * 100)}%)`);
    if (c.diffs.length > 0) v.push(`${label}: ${c.diffs.length} розбіжн.; ${redact ? '' : c.diffs[0]}`);
  }
  return v;
}

/** Блоковий DoD для першого зламаного стану: де саме борг (unpaired/geometry/paint/text по блоках). */
async function blockEvidence(ctx: GateCtx, cat: Catalog, vps: readonly number[]): Promise<string[]> {
  const capDir = await ensureCapture(ctx, 'visible');
  const refDir = refDirOf(ctx, 'visible');
  const lines: string[] = [];
  const live = liveKeysOf(ctx, 'visible');
  for (const k of expectedKeys(cat, vps)) {
    if (live.has(k)) continue;
    let ref: TraceStep[]; let got: TraceStep[];
    try { ref = await refTraces(refDir, fileKey(k)); got = await refTraces(capDir, fileKey(k)); } catch { continue; }
    const d = diffByBlock(ref.at(-1)!.skeleton, got.at(-1)!.skeleton, structTol(ctx.control.thresholds).px, volatileFor(ctx.control.catalog, k.split(':')[0]!, k.split(':')[1]!));
    for (const [b, dod] of Object.entries(d)) if (!blockDone(dod)) lines.push(`${k} блок ${b}: unpaired ${dod.unpaired}, geometry ${dod.geometry}, paint ${dod.paint}, text ${dod.text}`);
  }
  return lines;
}

async function refBlockCount(ctx: GateCtx, cat: Catalog, vps: readonly number[]): Promise<number> {
  const blocks = new Set<string>();
  for (const k of expectedKeys(cat, vps)) {
    try { const ref = await refTraces(refDirOf(ctx, 'visible'), fileKey(k)); for (const e of ref.at(-1)!.skeleton.els) blocks.add(e.key.split('>')[1] ?? e.key); } catch { /* пропущено */ }
  }
  return blocks.size;
}

const readJsonOr = async <T>(file: string): Promise<T | undefined> => readFile(file, 'utf8').then((t) => JSON.parse(t) as T, () => undefined);

/**
 * Димовий тест сторінки: кандидат і живий оригінал зняті в ту саму хвилину під тією самою роллю на 1440.
 * Дані консолі й мережі збирає той самий capture, що й для G5; на INTEGRATION (усі маршрути) знімається окремий вид `smoke` лише під superadmin.
 */
async function smokeGate(ctx: GateCtx, sha: string): Promise<Raw> {
  const infra = (evidence: string[]): Raw => ({ gate: 'GV', status: 'ERROR', cause: 'infra', sha, evidence });
  if (ctx.v4 !== true) return infra(['GV працює лише в режимі v4']);
  const kind: Kind = ctx.requireAllTests === true ? 'smoke' : 'visible';
  let capDir: string;
  try { capDir = await ensureCapture(ctx, kind); } catch (e) {
    if (e instanceof InfraLoginError) return infra([e.message]);
    if (isChromeStartFailure((e as Error).message)) return infra([`Chrome не стартував після 3 спроб: ${(e as Error).message.split('\n')[0]}`]);
    throw e;
  }
  const refErr = ctx.state.captures.get(liveRefErrorKey(kind));
  if (refErr !== undefined) return infra([refErr]);
  const { deferred } = await roleLogins(ctx);
  const cat = withoutDeferred(smokeCatalog(ctx.control.catalog), deferred);
  if (cat.slices.length === 0) {
    return deferred.size > 0 ? out('GV', sha, 'FAIL', [`вхід під роллю не вдався: ${[...deferred.entries()].map(([r, m]) => `${r} (${m})`).join('; ')}`]) : out('GV', sha, 'NEVER_RAN', ['у каталозі немає зрізу для димового тесту']);
  }
  const vps = viewportsOf(ctx, kind);
  const vp = vps.includes(SMOKE_VIEWPORT) ? SMOKE_VIEWPORT : Math.max(...vps);
  const refDir = refDirOf(ctx, kind);
  const minRecall = ctx.control.thresholds.textRecallMin ?? TEXT_RECALL_DEFAULT;
  const failures: string[] = []; let worstRecall = 1; let checked = 0;
  for (const s of cat.slices) for (const st of s.states) {
    const key = `${s.id}:${st.id}:${vp}`;
    ctx.onProgress?.({ type: 'key', gate: 'GV', key });
    const f = fileKey(key);
    const diag = await readJsonOr<PageDiag>(join(capDir, f + '.diag.json'));
    const err = await readJsonOr<{ message: string }>(join(capDir, f + '.error.json'));
    const ref = await readJsonOr<PageDiag>(join(refDir, f + '.diag.json'));
    if (ref === undefined) return infra([`знімка оригіналу для ${key} немає: еталон на ${ctx.control.manifest.reference.baseUrl} не відповідає`]);
    const r = classifySmoke({ route: s.route, diag, ...(err === undefined ? {} : { captureError: err.message }), refTexts: ref.texts, minRecall });
    checked++;
    worstRecall = Math.min(worstRecall, r.recall);
    failures.push(...r.failures.map((m) => `${key}: ${m}`));
  }
  // Формат text_recall=<0..1, 2 знаки> фіксований: його розбирає драйвер для метрик.
  const head = `text_recall=${worstRecall.toFixed(2)}`;
  return failures.length > 0 ? out('GV', sha, 'FAIL', cap([head, ...failures], 10)) : out('GV', sha, 'PASS', [head, `сторінок ${checked}: документ 200, консоль без помилок, /api і /stats без ≥400, заглушки немає, покриття тексту не нижче ${minRecall}`]);
}

/** Де G3 шукає перенесені тести, коли профіль не каже інакше (v1). */
const DEFAULT_PORTED_TEST_GLOBS: readonly string[] = ['test/**/*.js', 'test/**/*.ts'];

export function buildGates(): Gate<GateCtx>[] {
  return [
    {
      id: 'G0',
      async run(ctx, sha) {
        const now = await hashTreeMemo(ctx.control.dir);
        const candTree = await readTree(ctx.candidateDir, skipDirsOf(ctx.profile));
        const reference = ctx.profile.quality?.configFiles ?? {};
        const asRead = (s: string | undefined): string | undefined => (s === undefined ? undefined : Buffer.from(s, 'utf8').toString('latin1'));
        const bad = Object.keys(candTree).filter((f) => matchesAny(f, ctx.profile.protectedGlobs) && candTree[f] !== asRead(reference[f]));
        if (now !== ctx.controlHashBefore) return out('G0', sha, 'FAIL', ['хеш Control змінився до прогону']);
        if (bad.length > 0) return out('G0', sha, 'FAIL', [`кандидат містить захищені файли: ${bad.join(', ')}`]);
        return out('G0', sha, 'PASS', [`control ${now.slice(0, 12)} незмінний`, 'захищені шляхи чисті']);
      },
    },
    {
      id: 'G1',
      async run(ctx, sha) {
        const target = await readTree(ctx.candidateDir, skipDirsOf(ctx.profile));
        let source: Record<string, string> = {};
        for (const d of ctx.sourceDirs) source = { ...source, ...Object.fromEntries(Object.entries(await readTree(d, SOURCE_SKIP)).map(([k, v]) => [`${d}/${k}`, v])) };
        const v = checkProvenance(target, source, ctx.profile.provenance);
        return v.length > 0 ? out('G1', sha, 'FAIL', cap(v)) : out('G1', sha, 'PASS', [`файлів цілі ${Object.keys(target).length}, збігів з оригіналом 0`]);
      },
    },
    {
      id: 'G2',
      async run(ctx, sha) {
        const prepStart = Date.now();
        let work: string; let prepNote: string;
        if (ctx.slotLease !== undefined) {
          const slot = await ctx.slotLease.slot();
          work = slot.dir;
          const keep = (ctx.profile.components ?? []).flatMap((c) => (c.deps === undefined ? [] : [join(c.dir, c.deps.dir)]));
          const p = await prepareSlot(work, ctx.candidateDir, skipDirsOf(ctx.profile), keep);
          prepNote = `слот ${slot.name}: скопійовано ${p.copied}, без змін ${p.unchanged}, видалено зайвих ${p.removed}`;
        } else {
          work = join(ctx.scratchDir, 'build');
          await rm(work, { recursive: true, force: true }); // файли віддалені кандидатом не мають лишатися від попередніх раундів
          await mkdir(work, { recursive: true });
          await copyTree(ctx.candidateDir, work, skipDirsOf(ctx.profile)); // чистий каталог: лише вихідники кандидата
          prepNote = 'копія з нуля';
        }
        const prepStep = `підготовка ${Date.now() - prepStart} мс (${prepNote})`;
        ctx.onProgress?.({ type: 'key', gate: 'G2', key: prepStep });
        const tree = await readTree(ctx.candidateDir, skipDirsOf(ctx.profile));
        const struct: string[] = [];
        for (const r of ctx.profile.structureRules) for (const [f, c] of Object.entries(tree)) if (matchesAny(f, [r.glob]) && new RegExp(r.forbid).test(c)) struct.push(`${f}: ${r.message}`);
        if (struct.length > 0) return out('G2', sha, 'FAIL', cap(struct));
        if (ctx.profile.components !== undefined) {
          const b = await buildComponents(work, ctx.profile.components, ctx.depCacheDir);
          if (!b.ok) return toolFail(ctx, 'G2', sha, { code: /ENOENT/.test(b.evidence.join('\n')) ? -1 : 1, out: b.evidence.join('\n'), timedOut: false }, 'build-exit', cap(b.evidence));
          ctx.state.builtDir = work;
          ctx.state.builtComponents = b.built.map((x) => x.name);
          return out('G2', sha, 'PASS', [ctx.slotLease === undefined ? 'збірка з нуля ок' : 'збірка в слоті ок', prepStep, ...(b.steps ?? []), ...b.evidence]);
        }
        const buildOutputDir = ctx.profile.buildOutputDir ?? '';
        const [cmd, ...args] = ctx.profile.buildCommand ?? [];
        if (cmd === undefined) return out('G2', sha, 'FAIL', ['профіль цілі не описує збірку']);
        const r = await run(cmd, args, work, 60000);
        if (r.code !== 0) return toolFail(ctx, 'G2', sha, r, 'build-exit', [`збірка: код ${r.code}${r.timedOut ? ' (таймаут)' : ''}`, r.out.slice(-300)]);
        const built = Object.keys(await readTree(join(work, buildOutputDir)));
        if (built.length === 0) return out('G2', sha, 'FAIL', ['збірка не створила вихідних файлів']);
        ctx.state.builtDir = work;
        return out('G2', sha, 'PASS', [`збірка з нуля ок, файлів у ${buildOutputDir}: ${built.length}`]);
      },
    },
    {
      id: 'GQ',
      async run(ctx, sha) {
        const q = ctx.profile.quality;
        if (q === undefined || q.tools.length === 0) return out('GQ', sha, 'FAIL', ['профіль цілі не описує ворота якості: відсутність перевірки не є успіхом']);
        const root = ctx.state.builtDir;
        if (root === undefined) return out('GQ', sha, 'FAIL', ['збірки немає (G2 не виконано)']);
        for (const [rel, content] of Object.entries(q.configFiles)) {
          const f = join(root, rel);
          await mkdir(dirname(f), { recursive: true });
          await writeFile(f, content);
        }
        const failed: string[] = []; const passed: string[] = [];
        for (const t of q.tools) {
          const [cmd, ...args] = t.command;
          const r = await run(cmd!, args, join(root, t.cwd), t.timeoutMs);
          if (ctx.classifyFailures === true && classifyExec(r, 'lint-exit') === 'binary-missing') return toolFail(ctx, 'GQ', sha, r, 'lint-exit', [`${t.id}: ${r.out.trim().slice(0, 200)}`]);
          if (r.timedOut) failed.push(`${t.id}: таймаут ${t.timeoutMs} мс`);
          else if (r.code !== 0) failed.push(`${t.id}: код ${r.code}: ${r.out.trim().split('\n').slice(-40).join(' | ').slice(0, 3500)}`);
          else passed.push(t.id);
        }
        return failed.length > 0 ? out('GQ', sha, 'FAIL', cap(failed)) : out('GQ', sha, 'PASS', [`інструментів ${passed.length}: ${passed.join(', ')}; конфіги записав контролер`]);
      },
    },
    {
      id: 'G3',
      async run(ctx, sha) {
        const allTests: ExpectedTest[] = JSON.parse(await readFile(join(ctx.control.dir, 'tests.json'), 'utf8'));
        const only = ctx.testIds === undefined ? undefined : new Set(ctx.testIds);
        const expected = only === undefined ? allTests : allTests.filter((t) => only.has(t.id));
        const tree = await readTree(ctx.candidateDir, skipDirsOf(ctx.profile));
        const files = Object.fromEntries(Object.entries(tree).filter(([f]) => matchesAny(f, ctx.profile.portedTestGlobs ?? DEFAULT_PORTED_TEST_GLOBS)));
        const v = checkPortedTests(expected, files, ctx.requireAllTests === true, allTests.map((t) => t.id));
        if (v.length > 0) return out('G3', sha, 'FAIL', cap(v));
        for (const c of ctx.profile.components ?? []) {
          if (c.test === undefined) continue;
          const t = await run(c.test.cmd, c.test.args, join(ctx.state.builtDir ?? ctx.candidateDir, c.dir), c.test.timeoutMs, c.test.env);
          if (t.code !== 0) return toolFail(ctx, 'G3', sha, t, 'tests-exit', [`тести ${c.name}: код ${t.code}`, t.out.slice(-200)]);
        }
        const [cmd, ...args] = ctx.profile.testCommand ?? [];
        const r = cmd === undefined ? { code: 0, out: '' } : await run(cmd, args, ctx.state.builtDir ?? ctx.candidateDir, 30000);
        if (r.code !== 0) return toolFail(ctx, 'G3', sha, { ...r, timedOut: false }, 'tests-exit', [`тести цілі: код ${r.code}`, r.out.slice(-200)]);
        return out('G3', sha, 'PASS', [ctx.requireAllTests === true ? `перенесено всі ${expected.length} тестів оригіналу, тверджень не менше очікуваного, skip немає, прогін зелений` : `слайс: перенесені тести не послаблені й не вигадані, прогін зелений; повнота (${expected.length}) вимагається на INTEGRATION`]);
      },
    },
    {
      id: 'G4',
      async run(ctx, sha) {
        const cfg = JSON.parse(await readFile(join(ctx.control.dir, 'exchanges.json'), 'utf8')) as { exchanges: (RecordedExchange & { path: string; role?: string })[]; normalizer: { ignorePaths: string[]; sortArrays: string[] } };
        const ids = ctx.exchangeIds === undefined ? undefined : new Set(ctx.exchangeIds);
        const list = ids === undefined ? cfg.exchanges : cfg.exchanges.filter((e) => ids.has(e.id));
        if (list.length === 0) return out('G4', sha, 'PASS', ['обмінів одиниці немає: перевірка на INTEGRATION']);
        const n: Normalizer = { ignorePaths: cfg.normalizer.ignorePaths.map((s) => new RegExp(s)), sortArrays: cfg.normalizer.sortArrays.map((s) => new RegExp(s)) };
        const roles = [...new Set(list.map((e) => e.role ?? 'anon').filter((r) => r !== 'anon'))];
        const accounts = roles.length === 0 ? [] : await readFile(join(ctx.control.dir, 'private', 'accounts.json'), 'utf8').then((t) => JSON.parse(t) as Account[], () => null);
        if (accounts === null) return out('G4', sha, 'FAIL', [`обміни потребують ролей (${roles.join(', ')}), а control/private/accounts.json немає: відтворити неможливо`]);
        const refBase = (ctx.control.manifest as Partial<GateCtx['control']['manifest']> | undefined)?.reference?.baseUrl;
        const live = refBase === undefined ? 'у маніфесті немає reference.baseUrl' : await recordReferenceNow(refBase, list, roles, accounts);
        const expected = typeof live === 'string' ? list : live;
        const oracleNote = typeof live === 'string'
          ? `еталон наживо недоступний (${live}): порівняно із записом заморожування, поля від «зараз» (сьогодні, поточний місяць) можуть розходитися не з вини кандидата`
          : 'еталон знято з оригіналу наживо в ту саму хвилину на тих самих даних';
        const srv = await startTarget(ctx);
        const got: RecordedExchange[] = [];
        const jars = new Map<string, string[]>();
        try {
          for (const role of roles) {
            const a = accounts.find((x) => x.role === role);
            if (a === undefined) return out('G4', sha, 'FAIL', [`роль ${role}: немає облікових даних у accounts.json`]);
            try { jars.set(role, await loginState(srv.baseUrl, a)); }
            catch (e) { return out('G4', sha, 'FAIL', [`вхід під роллю ${role} у кандидаті не вдався (контракт входу має збігатися з оригіналом): ${(e as Error).message}`]); }
          }
          for (const e of list) {
            const jar = jars.get(e.role ?? 'anon');
            const r = await fetch(srv.baseUrl + e.path, { headers: jar ? { cookie: jar.join('; ') } : {} });
            got.push({ id: e.id, status: r.status, body: await r.text() });
          }
        } finally { await srv.stop(); }
        const gotOrigin = srv.baseUrl;
        // Тіла лягають у scratch, а в evidence (журнал, промпти) іде лише однорядковий підсумок. Каталог чиститься, щоб діагностика не лишалась від минулого прогону.
        const g4Dir = join(ctx.scratchDir, 'g4');
        await rm(g4Dir, { recursive: true, force: true });
        const pending: Promise<void>[] = [];
        const v = compareExchanges(expected, got, n, { origins: { expected: refBase === undefined ? [] : [refBase], got: [gotOrigin] }, onBodyMismatch: (id, exp, act) => {
          pending.push(mkdir(g4Dir, { recursive: true }).then(() => Promise.all([
            writeFile(join(g4Dir, `${exchangeFileKey(id)}.expected.json`), exp),
            writeFile(join(g4Dir, `${exchangeFileKey(id)}.actual.json`), act),
          ])).then(() => undefined));
          return bodyMismatchSummary(exp, act);
        } });
        await Promise.all(pending);
        return v.length > 0 ? out('G4', sha, 'FAIL', [...cap(v), oracleNote]) : out('G4', sha, 'PASS', [`ендпоінтів порівняно ${list.length}, ролей ${roles.length + (list.some((e) => (e.role ?? 'anon') === 'anon') ? 1 : 0)}, розбіжностей 0`, oracleNote]);
      },
    },
    {
      id: 'G5',
      async run(ctx, sha) {
        const cat = statesOf(await visibleCatalog(ctx), false);
        const deferred = await deferredLines(ctx);
        if (cat.slices.length === 0 && deferred.length > 0) return out('G5', sha, 'PASS', deferred);
        if (ctx.liveReference === true) {
          try { await ensureCapture(ctx, 'visible'); } catch (e) { if (e instanceof InfraLoginError) return { gate: 'G5', status: 'ERROR', cause: 'infra', sha, evidence: [e.message] }; throw e; }
          const refErr = ctx.state.captures.get(liveRefErrorKey('visible'));
          if (refErr !== undefined) return { gate: 'G5', status: 'ERROR', cause: 'infra', sha, evidence: [refErr] };
        }
        const p = await comparePixels(ctx, 'visible', cat, ctx.control.manifest.visibleViewports);
        const e = evalPixelPlan('G5', ctx, p);
        const vps = ctx.control.manifest.visibleViewports;
        // Формат diff_px=<ціле> фіксований: його розбирає драйвер для боргів.
        const worst = p.results.reduce<PixelResult | undefined>((m, r) => (m === undefined || r.diffPixels > m.diffPixels ? r : m), undefined);
        const v4Lines = ctx.v4 === true ? [`diff_px=${worst?.diffPixels ?? 0}`, ...(worst !== undefined && worst.diffPixels > 0 && ctx.artifactsDir !== undefined ? [`diff_images=${join(ctx.artifactsDir, fileKey(worst.key))}.{ref,got,diff}.png`] : [])] : [];
        return out('G5', sha, e.status, cap([...v4Lines, ...(e.status === 'PASS' ? [...e.evidence, pixelLine(p), `sampled: ширини ${vps.join(', ')} px, не суцільне покриття`, ...deferred] : [...e.evidence, ...(await elementHints(ctx, p)), pixelLine(p), ...deferred])]));
      },
    },
    {
      id: 'G6',
      async run(ctx, sha) {
        const cat = statesOf(await visibleCatalog(ctx), true);
        if (cat.slices.length === 0 && ctx.control.catalog.slices.length > 0) {
          return out('G6', sha, 'PASS', ['N/A: затверджений каталог не має станів з діями для цього обсягу; охоплення лише завантаження сторінки']);
        }
        const p = await comparePixels(ctx, 'visible', cat, ctx.control.manifest.visibleViewports);
        const e = evalPixelPlan('G6', ctx, p);
        if (e.status !== 'PASS') return out('G6', sha, e.status, cap([...e.evidence, ...(await elementHints(ctx, p)), pixelLine(p)]));
        const vol: VolatileStat = { excludedEls: 0, totalEls: 0, keys: 0 };
        const g = await geometry(ctx, 'visible', cat, ctx.control.manifest.visibleViewports, 'G6', false, vol);
        return g.length > 0 ? out('G6', sha, 'FAIL', cap(g)) : out('G6', sha, 'PASS', [`станів з діями ${p.allKeys.length}: піксель і траса кроків збігаються`, pixelLine(p), volatileLine(vol)]);
      },
    },
    {
      id: 'G7',
      async run(ctx, sha) {
        const vps = ctx.control.manifest.visibleViewports;
        const vcat = await visibleCatalog(ctx);
        const keys = expectedKeys(vcat, vps);
        const deferred = await deferredLines(ctx);
        if (keys.length === 0) return deferred.length > 0 ? out('G7', sha, 'PASS', deferred) : out('G7', sha, 'NEVER_RAN', ['порожній перелік']);
        const vol: VolatileStat = { excludedEls: 0, totalEls: 0, keys: 0 };
        const g = await geometry(ctx, 'visible', vcat, vps, 'G7', false, vol);
        const tol = structTol(ctx.control.thresholds);
        if (g.length > 0) return out('G7', sha, 'FAIL', cap([...g, ...(await blockEvidence(ctx, vcat, vps)), volatileLine(vol)], 10));
        const blocks = await refBlockCount(ctx, vcat, vps);
        const st = ctx.control.thresholds.pixelForAaUnstable === false ? await stabilityOf(ctx, 'visible', keys) : { unstable: new Set<string>(), noAA: 0 };
        return out('G7', sha, 'PASS', [`блоків ${blocks}: у кожного unpaired=0, geometry=0, paint=0, text=0 з допуском ${tol.px} px (висота сторінки ${tol.heightPx} px; ${keys.length} станів)`,
          `структура+стилі: ${keys.length} ключів; піксельно перевіряються ${keys.length - st.unstable.size}, лише структура ${st.unstable.size}${st.noAA > 0 ? `; A/A відсутній для ${st.noAA} ключів` : ''}`, volatileLine(vol)]);
      },
    },
    {
      id: 'GA',
      async run(ctx, sha) {
        const vps = ctx.control.manifest.visibleViewports;
        const keys = expectedKeys(await visibleCatalog(ctx), vps);
        if (keys.length === 0) return (await deferredLines(ctx)).length > 0 ? out('GA', sha, 'PASS', await deferredLines(ctx)) : out('GA', sha, 'NEVER_RAN', ['порожній перелік']);
        const capDir = await ensureCapture(ctx, 'visible');
        const refDir = refDirOf(ctx, 'visible');
        const v: string[] = []; let refTotal = 0;
        for (const k of keys) {
          if (isExcepted(ctx.control.exceptions, `GA:${k}`, ctx.control.today)) continue;
          let ref: AssetRec[]; let got: AssetRec[];
          try { ref = JSON.parse(await readFile(join(refDir, fileKey(k) + '.assets.json'), 'utf8')); } catch { return out('GA', sha, 'NEVER_RAN', [`немає списку активів еталона для ${k}`]); }
          try { got = JSON.parse(await readFile(join(capDir, fileKey(k) + '.assets.json'), 'utf8')); } catch { v.push(`${k}: немає списку активів кандидата`); continue; }
          refTotal += ref.length;
          for (const d of compareAssets(ref, got)) v.push(`${k}: ${d}`);
        }
        return v.length > 0 ? out('GA', sha, 'FAIL', cap(v)) : out('GA', sha, 'PASS', [`активів еталона за станами: ${refTotal}${refTotal === 0 ? ' (порожній набір: в еталоні шрифтів і зображень немає)' : ''}, відхилень 0 за вмістом`]);
      },
    },
    {
      id: 'G8',
      async run(ctx, sha) {
        const vps = ctx.control.holdoutViewports;
        const keys = expectedKeys(ctx.control.catalog, vps);
        const { results, ...plan } = await comparePixels(ctx, 'holdout', ctx.control.catalog, vps);
        // Приховане: у звіті лише назви вимог, без розмірів і координат.
        const red = redactKey;
        const e = evalPixelPlan('G8', ctx, { results, ...plan });
        if (e.status === 'NEVER_RAN') return out('G8', sha, 'NEVER_RAN', [`holdout покриття неповне (${keys.length} очікувано)`]);
        const bad = e.status === 'FAIL' ? results.filter((r) => r.diffPixels > ctx.control.thresholds.maxDiffPixels || r.sizeMismatch).map((r) => `${red(r.key)}: піксельна розбіжність`) : [];
        if (e.status === 'FAIL' && bad.length === 0) bad.push(...e.evidence);
        const g = await geometry(ctx, 'holdout', ctx.control.catalog, vps, 'G8', true);
        const all = [...new Set([...bad, ...g])];
        return all.length > 0 ? out('G8', sha, 'FAIL', cap(all)) : out('G8', sha, 'PASS', [`holdout: ${keys.length} прихованих станів, відхилень 0`, 'sampled: приховані ширини, не суцільне покриття']);
      },
    },
    {
      id: 'GS',
      async run(ctx, sha) {
        if (ctx.control.sweep === undefined) return out('GS', sha, 'NEVER_RAN', ['суцільний прохід не налаштовано в Control']);
        const vps = viewportsOf(ctx, 'sweep');
        const cat = catalogOf(ctx, 'sweep');
        const keys = expectedKeys(cat, vps);
        const { results, ...plan } = await comparePixels(ctx, 'sweep', cat, vps);
        const e = evalPixelPlan('GS', ctx, { results, ...plan });
        if (e.status === 'NEVER_RAN') return out('GS', sha, 'NEVER_RAN', [`покриття проходу неповне (${keys.length} очікувано)`]);
        const bad = e.status === 'FAIL' ? results.filter((r) => r.diffPixels > ctx.control.thresholds.maxDiffPixels || r.sizeMismatch).map((r) => `${redactKey(r.key)}: піксельна розбіжність`) : [];
        if (e.status === 'FAIL' && bad.length === 0) bad.push(...e.evidence);
        const g = await geometry(ctx, 'sweep', cat, vps, 'GS', true);
        const all = [...new Set([...bad, ...g])];
        // Ширини й крок закриті; повідомляємо лише кількість розбіжних точок.
        return all.length > 0 ? out('GS', sha, 'FAIL', [`розбіжних точок проходу: ${all.length} з ${keys.length}`, ...cap(all, 3)]) : out('GS', sha, 'PASS', [`sampled: ${keys.length} ширин суцільного проходу, відхилень 0 (це дрібніша вибірка, не доказ для будь-якої ширини)`]);
      },
    },
  ];
}

export const GATE_ORDER = ['G0', 'G1', 'G2', 'GQ', 'G3', 'G4', 'G5', 'G6', 'G7', 'GA', 'G8', 'GS'] as const;

/**
 * Порядок воріт v2: дешеві детерміновані (власність, мапінг) йдуть до збірки, схема після якості.
 * GR після знімкових воріт, бо ділить із ними один знімок кандидата.
 */
export const GATE_ORDER_V2 = ['G0', 'GO', 'GM', 'G1', 'G2', 'GQ', 'GD', 'G3', 'G4', 'G4w', 'G5', 'G6', 'G7', 'GR', 'GA', 'G8', 'GS'] as const;

/** Імена упалих тестів з виводу PHPUnit/Pest/artisan test (`FAILED  Ім'я`, `1) Клас::метод`, `✕ ім'я`). */
export function failedTestNames(outText: string): string[] {
  const names: string[] = [];
  for (const raw of outText.split('\n')) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, '');
    const m = /^\s*(?:FAILED|FAIL|✕|⨯|×)\s+(.+?)(?:\s+\d+(?:\.\d+)?\s*m?s)?\s*$/.exec(line) ?? /^\s*\d+\) (\S.*)$/.exec(line);
    if (m?.[1] !== undefined && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/** Перший текст помилки: рядки одразу після першого заголовка провалу; без заголовка хвіст виводу. */
export function firstFailureText(outText: string): string {
  const lines = outText.split('\n').map((l) => l.replace(/\u001b\[[0-9;]*m/g, '').trimEnd());
  const at = lines.findIndex((l) => /^\s*(?:FAILED|FAIL|✕|⨯|×)\s+\S/.test(l) || /^\s*\d+\) \S/.test(l));
  const body = at < 0 ? lines.slice(-6) : lines.slice(at + 1).filter((l) => l.trim() !== '').slice(0, 4);
  return body.map((l) => l.trim()).join(' | ').slice(0, 500);
}

/** Тестові файли одиниці всередині компонента: шляхи відносно `dir` компонента. */
export function ownedTestArgs(files: readonly string[], owns: readonly string[], testGlobs: readonly string[], dir: string): string[] {
  const prefix = dir === '' || dir === '.' ? '' : dir.replace(/\/$/, '') + '/';
  return files.filter((f) => f.startsWith(prefix) && matchesAny(f, owns) && matchesAny(f, testGlobs)).map((f) => f.slice(prefix.length)).sort();
}

/**
 * GT: тести продукту за командами профілю цілі (`component.test`, ті самі, що запускає експорт).
 * Сторінка: лише тестові файли з `owns` одиниці; INTEGRATION: весь набір. Одиниця без власних тестів = NEVER_RAN, а не успіх.
 */
export function buildGT(): Gate<GateCtx> {
  return {
    id: 'GT',
    async run(ctx, sha) {
      const comps = (ctx.profile.components ?? []).filter((c) => c.test !== undefined);
      if (comps.length === 0) return out('GT', sha, 'NEVER_RAN', ['профіль цілі не описує тестів продукту: відсутність перевірки не є успіхом']);
      const root = ctx.state.builtDir;
      if (root === undefined) return out('GT', sha, 'FAIL', ['збірки немає (G2 не виконано)']);
      const whole = ctx.v2 === undefined || ctx.v2.integration;
      const testGlobs = ctx.profile.portedTestGlobs ?? DEFAULT_PORTED_TEST_GLOBS;
      const files = whole ? [] : Object.keys(await readTree(ctx.candidateDir, skipDirsOf(ctx.profile)));
      const failed: string[] = []; const ran: string[] = [];
      for (const c of comps) {
        const t = c.test!;
        const only = whole ? [] : ownedTestArgs(files, ctx.v2!.unit.owns, testGlobs, c.dir);
        if (!whole && only.length === 0) continue;
        const r = await run(t.cmd, [...t.args, ...only], join(root, c.dir), t.timeoutMs, t.env);
        if (!r.timedOut && ctx.classifyFailures === true && classifyExec(r, 'tests-exit') === 'binary-missing') return toolFail(ctx, 'GT', sha, r, 'tests-exit', [`тести ${c.name}: ${r.out.trim().slice(0, 200)}`]);
        ran.push(whole ? c.name : `${c.name} (${only.length})`);
        if (r.timedOut) { failed.push(`тести ${c.name}: таймаут ${t.timeoutMs} мс`); continue; }
        if (r.code === 0) continue;
        const names = failedTestNames(r.out);
        failed.push(`тести ${c.name}: код ${r.code}; упало ${names.length}: ${names.slice(0, 8).join('; ') || 'імена не розпізнано'}${names.length > 8 ? `; …ще ${names.length - 8}` : ''}`, `перша помилка: ${firstFailureText(r.out)}`);
      }
      if (failed.length > 0) return out('GT', sha, 'FAIL', failed);
      if (ran.length === 0) return out('GT', sha, 'NEVER_RAN', [`у owns одиниці немає тестових файлів (${testGlobs.join(', ')}): сторінка без тестів не здана`]);
      return out('GT', sha, 'PASS', [`тести продукту зелені: ${ran.join(', ')}${whole ? ' (весь набір)' : ' (тести одиниці)'}`]);
    },
  };
}

/** Ворота v1 без змін, нові GO/GM/GD/GR і додаткові (G4w, G9) з боку виклику. */
export const GATE_ORDER_V4 = ['G0', 'GO', 'GM', 'G1', 'G2', 'GQ', 'GD', 'G3', 'G4', 'G4w', 'GT', 'GV', 'G5', 'G6', 'G7', 'GR', 'GA', 'G8', 'GS'] as const;

export function buildGatesV2(extra: readonly Gate<GateCtx>[] = []): Gate<GateCtx>[] {
  return [...buildGates(), buildGO(), buildGM(), buildGD(), buildGR({ captureDir: (ctx) => ensureCapture(ctx, 'visible'), liveDenied: captureDeniedCells, deferredRoles: async (ctx) => new Set((await roleLogins(ctx)).deferred.keys()) }), g4Write(), buildGT(), { id: 'GV', run: (ctx, sha) => smokeGate(ctx, sha) }, ...extra];
}
