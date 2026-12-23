import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { loadControlV2 } from './control-v2.ts';
import type { RouteUnit } from '../core/units.ts';
import { countByClass, readDebts, type Debt, type DebtClass } from '../core/debts.ts';
import { countRequests, readRegistry, type RequestCounts } from './requests-stage.ts';

const run = promisify(execFile);

export interface GateRow { readonly gate: string; readonly status: string; readonly advisory: boolean; readonly durationMs?: number }
export interface UnitRow {
  readonly id: string; readonly kind: string; readonly status: string; readonly rounds: number; readonly model: string | null;
  /** Лише hard: те, що справді відхилило. */
  readonly hardFail: readonly string[];
  readonly advisoryFail: readonly string[];
  readonly lastActivity: string | null; readonly changedFiles: number | null;
  /** Відносний шлях у Store (`/data/...`), якщо оцінка вже була. */
  readonly report: string | null;
}
export interface StatusCore {
  readonly stage: string; readonly now: string; readonly runId: string | null;
  readonly counts: { readonly accepted: number; readonly inProgress: number; readonly blocked: number; readonly todo: number; readonly total: number; /** Одиниці стану, яких немає в каталозі: у total не входять. */ readonly dropped?: number };
  readonly units: readonly UnitRow[];
}
/** v4: запарковані сторінки, борги за класами і час до дедлайну. Без v4 боргів немає, дедлайн null. */
export interface StatusView extends StatusCore {
  readonly parked: number;
  /** Сторінки каталогу (шаблони маршрутів) і приклади того ж шаблону; null, якщо каталогу в прогоні немає. */
  readonly pages: { readonly total: number; readonly samples: number } | null;
  /** Реєстр запитів виконавців (store/requests.json); null, якщо його ще немає або він порожній. */
  readonly requests?: RequestCounts | null;
  readonly deadline: string | null;
  readonly minutesToDeadline: number | null;
  readonly debts: { readonly total: number; readonly byClass: Readonly<Record<DebtClass, number>>; /** red-борги одиниць, які ще не прийняті. */ readonly redOpen: number; readonly items: readonly Debt[] };
}

interface RawUnit {
  dropped?: boolean; state?: { status?: string; rounds?: number }; model?: string; lastGate?: string;
  history?: { round: number; model: string; verdict: string; firstFail: string | null; ts: string }[];
}
interface Ev { ts: string; runId?: string; type: string; data?: Record<string, unknown> }

/** Той самий slug, що й у driver-v2: тека worktree одиниці. */
export const unitSlug = (id: string): string => id.replace(/[^\w.-]/g, '_');

export const kindOf = (id: string): string => id.split(':')[0] ?? id;

/** Дорадчість береться з подій воріт: щойно воротам видали advisory:true, їхній FAIL не вважається відхиленням. */
export function aggregate(state: { stage?: string; units?: Record<string, RawUnit> }, events: readonly Ev[], now: number): Omit<StatusCore, 'units'> & { units: UnitRow[] } {
  const units = state.units ?? {};
  // Остання подія sha на одиницю: ворота лише з найсвіжішого sha, щоб старі раунди не змішувались з поточним.
  const lastSha = new Map<string, string>();
  const gates = new Map<string, Map<string, GateRow>>();
  let runId: string | null = null;
  for (const e of events) {
    runId ??= e.type === 'slice_round' && e.runId ? e.runId : null;
    if (e.type === 'slice_verdict' && typeof e.data?.sliceId === 'string' && typeof e.data.sha === 'string') lastSha.set(e.data.sliceId, e.data.sha);
  }
  const prefix = (runId ?? '') + '-';
  const gateSha = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'gate' || !e.runId?.startsWith(prefix) || !e.data) continue;
    const unit = e.runId.slice(prefix.length); const sha = String(e.data.sha ?? '');
    if (gateSha.get(unit) !== sha) { gateSha.set(unit, sha); gates.set(unit, new Map()); }
    const d = e.data;
    gates.get(unit)!.set(String(d.gate), { gate: String(d.gate), status: String(d.status), advisory: d.advisory === true, ...(typeof d.durationMs === 'number' ? { durationMs: d.durationMs } : {}) });
  }
  const rows: UnitRow[] = Object.entries(units).map(([id, u]) => {
    const hist = u.history ?? [];
    // Порожня history = одиницю скинули: ворота в журналі належать відкинутій спробі.
    const g = hist.length === 0 ? [] : [...(gates.get(id)?.values() ?? [])].filter((x) => x.status !== 'PASS' && x.status !== 'NEVER_RAN');
    const lastFirstFail = hist[hist.length - 1]?.firstFail ?? null;
    const hardFail = g.filter((x) => !x.advisory).map((x) => x.gate);
    const sha = gateSha.get(id) ?? lastSha.get(id);
    return {
      id, kind: kindOf(id), status: u.dropped === true ? 'dropped' : (u.state?.status ?? 'todo'), rounds: u.state?.rounds ?? 0, model: u.model ?? null,
      hardFail: hardFail.length || !lastFirstFail || g.some((x) => x.advisory && x.gate === lastFirstFail) ? hardFail : [lastFirstFail],
      advisoryFail: g.filter((x) => x.advisory).map((x) => x.gate),
      lastActivity: null, changedFiles: null,
      report: sha && runId ? `${sha}/${runId}-${id}/report.json` : null,
    };
  });
  const n = (f: (s: string) => boolean): number => rows.filter((r) => f(r.status)).length;
  return {
    stage: state.stage ?? '?', now: new Date(now).toISOString(), runId,
    counts: { accepted: n((s) => s === 'ACCEPTED'), inProgress: n((s) => s === 'in-progress' || s === 'candidate' || s === 'gating'), blocked: n((s) => s === 'blocked'), todo: n((s) => s === 'todo'), total: rows.filter((r) => r.status !== 'dropped').length, ...(n((s) => s === 'dropped') > 0 ? { dropped: n((s) => s === 'dropped') } : {}) },
    units: rows,
  };
}

const SKIP = new Set(['vendor', 'node_modules', '.git']);

/** Найсвіжіший mtime файлу без залежностей і .git: ознака, що агент справді пише. */
export async function newestMtime(dir: string): Promise<number | null> {
  let best: number | null = null;
  const walk = async (d: string): Promise<void> => {
    let names;
    try { names = await readdir(d, { withFileTypes: true }); } catch { return; }
    await Promise.all(names.map(async (e) => {
      if (SKIP.has(e.name)) return;
      const p = join(d, e.name);
      if (e.isDirectory()) { await walk(p); return; }
      try { const m = (await stat(p)).mtimeMs; if (best === null || m > best) best = m; } catch { /* файл зник між readdir і stat */ }
    }));
  };
  await walk(dir);
  return best;
}

export async function changedFiles(dir: string): Promise<number | null> {
  try {
    const { stdout } = await run('git', ['status', '--porcelain'], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
    return stdout.split('\n').filter(Boolean).length;
  } catch { return null; }
}

const cache = new Map<string, { at: number; v: { mtime: number | null; changed: number | null } }>();
export const ACTIVITY_TTL_MS = 15_000;

/** Обхід дерева дорогий, а переглядач опитує кожні 10 с: кеш 15 с на теку. */
export async function activityOf(dir: string, now: number, ttl = ACTIVITY_TTL_MS): Promise<{ mtime: number | null; changed: number | null }> {
  const hit = cache.get(dir);
  if (hit && now - hit.at < ttl) return hit.v;
  const [mtime, changed] = await Promise.all([newestMtime(dir), changedFiles(dir)]);
  const v = { mtime, changed };
  cache.set(dir, { at: now, v });
  return v;
}

async function readJson<T>(p: string): Promise<T | null> {
  try { return JSON.parse(await readFile(p, 'utf8')) as T; } catch { return null; }
}

/** runDir = тека прогону (поруч store/ і work/). null, якщо драйвер v2 ще не писав стан. */
export async function collectStatus(runDir: string, now = Date.now(), ttl = ACTIVITY_TTL_MS): Promise<StatusView | null> {
  const store = join(runDir, 'store');
  const state = await readJson<{ stage?: string; deadline?: string; units?: Record<string, RawUnit> }>(join(store, 'driver-state.v2.json'));
  if (!state) return null;
  let events: Ev[] = [];
  try { events = (await readFile(join(store, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Ev]; } catch { return []; } }); } catch { /* журналу ще немає */ }
  const view = aggregate(state, events, now);
  const units = await Promise.all(view.units.map(async (u) => {
    const a = await activityOf(join(runDir, 'work', unitSlug(u.id)), now, ttl);
    return { ...u, lastActivity: a.mtime === null ? null : new Date(a.mtime).toISOString(), changedFiles: a.changed };
  }));
  const debts = await readDebts(store).catch(() => [] as Debt[]);
  const open = new Set(units.filter((u) => u.status !== 'ACCEPTED').map((u) => u.id));
  const reg = await readRegistry(store).catch(() => null);
  const requests = reg === null || (reg.requests.length === 0 && reg.unparsed.length === 0) ? null : countRequests(reg);
  const dl = state.deadline !== undefined && !Number.isNaN(Date.parse(state.deadline)) ? state.deadline : null;
  const pages = await loadControlV2(join(runDir, 'control'), { v4: true }).then((cv) => {
    const routes = cv.catalog.units.filter((u): u is RouteUnit => u.kind === 'route');
    return { total: routes.length, samples: routes.reduce((n, u) => n + (u.samples?.length ?? 0), 0) };
  }, () => null);
  return {
    ...view, units, pages, requests, parked: units.filter((u) => u.status === 'parked').length, deadline: dl, minutesToDeadline: dl === null ? null : Math.round((Date.parse(dl) - now) / 60000),
    debts: { total: debts.length, byClass: countByClass(debts), redOpen: debts.filter((d) => d.class === 'red' && open.has(d.unit)).length, items: debts },
  };
}

const ago = (iso: string | null, now: string): string => {
  if (!iso) return '—';
  const m = Math.max(0, Math.round((Date.parse(now) - Date.parse(iso)) / 60000));
  return m < 60 ? `${m} хв тому` : `${Math.floor(m / 60)} год ${m % 60} хв тому`;
};

export function formatStatus(v: StatusView): string {
  const c = v.counts;
  const v4 = v.parked > 0 || v.deadline !== null || v.debts.total > 0;
  const dl = v.minutesToDeadline === null ? '' : ` · до дедлайну ${v.minutesToDeadline} хв`;
  const head = `стадія ${v.stage} · прийнято ${c.accepted}/${c.total} · в роботі ${c.inProgress} · заблоковано ${c.blocked} · todo ${c.todo}${(c.dropped ?? 0) > 0 ? ` · dropped ${c.dropped}` : ''}${v4 ? ` · parked ${v.parked}` : ''}${dl}`;
  const d = v.debts.byClass;
  const debtLine = v.debts.total === 0 ? [] : [`борги: ${v.debts.total} (red ${d.red}, з них відкритих ${v.debts.redOpen}; parity ${d.parity}; tests ${d.tests}; request ${d.request})`];
  const rows = v.units.map((u) => [u.id, u.kind, u.status, String(u.rounds), u.model ?? '—',
    (u.hardFail.join(',') || '—') + (u.advisoryFail.length ? ` (дорадчі: ${u.advisoryFail.join(',')})` : ''),
    ago(u.lastActivity, v.now), u.changedFiles === null ? '—' : String(u.changedFiles)]);
  const hdr = ['одиниця', 'вид', 'статус', 'раунд', 'модель', 'перші непройдені', 'активність', 'змін'];
  const w = hdr.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (r: string[]): string => r.map((x, i) => x.padEnd(w[i]!)).join('  ').trimEnd();
  const q = v.requests;
  const reqLine = q === undefined || q === null ? [] : [`запити: ${q.total} (ask ${q.asks}, deviation ${q.deviations})${Object.entries(q.byStatus).map(([k, n]) => `, ${k} ${n}`).join('')}${q.unparsed > 0 ? `; нерозібрано ${q.unparsed}` : ''}${q.merged > 0 ? `; злито дублікатів ${q.merged}` : ''}`];
  const pageLine = v.pages === null ? [] : [`сторінок: ${v.pages.total} (прикладів того ж шаблону: ${v.pages.samples})`];
  return [head, ...pageLine, ...reqLine, ...debtLine, line(hdr), ...rows.map(line)].join('\n');
}

export async function statusCli(runDir: string): Promise<number> {
  const v = await collectStatus(runDir);
  if (!v) { console.log(`немає ${join(runDir, 'store', 'driver-state.v2.json')}: драйвер v2 ще не запускався`); return 1; }
  console.log(formatStatus(v));
  return 0;
}
