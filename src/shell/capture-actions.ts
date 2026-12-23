import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { launch, RENDER_PROFILE } from '../adapters/browser.ts';
import { loginState, storageState, type Account } from '../adapters/login.ts';
import { routeUnits, type CatalogV2 } from '../core/units.ts';
import type { CatalogStateV2 } from '../core/catalog.ts';
import { validateManifest, type RunManifest } from '../core/manifest.ts';
import { collectRaw, draftStates, toElements, type WritePlanRow } from './discover-interactive.ts';
import { recordWrites, type WritesPlan } from './freeze-v2.ts';

const arg = (a: readonly string[], n: string): string | undefined => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
const readJson = async <T>(f: string): Promise<T> => JSON.parse(await readFile(f, 'utf8')) as T;
const ROUTE_DEADLINE_MS = 90_000;

export interface DiscoverResult { readonly routes: number; readonly interactive: number; readonly statesDraft: number; readonly ambiguous: number; readonly failed: readonly { routeId: string; message: string }[] }

/** Розвідка під основною роллю на 1440: лише читання (не-GET блокуються), нічого не натискається. */
export async function discover(o: { runDir: string; catalogPath: string; outDir: string; accountsPath: string; viewport?: number; fillValue?: string; log?: (m: string) => void }): Promise<DiscoverResult> {
  const manifest = await readJson<RunManifest>(join(o.runDir, 'manifest.json'));
  const catalog = await readJson<CatalogV2>(o.catalogPath);
  const accounts = await readJson<Account[]>(o.accountsPath);
  const units = routeUnits(catalog);
  const jars = new Map<string, string[]>();
  const browser = await launch();
  const selectors = new Set<string>(); const states: Record<string, { route: string; primaryRole: string; states: CatalogStateV2[] }> = {};
  const writes: WritePlanRow[] = []; const failed: { routeId: string; message: string }[] = [];
  let ambiguous = 0;
  try {
    for (const u of units) {
      let state: ReturnType<typeof JSON.parse> | undefined;
      if (u.primaryRole !== 'anon') {
        if (!jars.has(u.primaryRole)) {
          const a = accounts.find((x) => x.role === u.primaryRole);
          if (a === undefined) { failed.push({ routeId: u.routeId, message: `немає облікових даних ролі ${u.primaryRole}` }); continue; }
          jars.set(u.primaryRole, await loginState(manifest.reference.baseUrl, a));
        }
        state = JSON.parse(storageState(manifest.reference.baseUrl, jars.get(u.primaryRole)!));
      }
      const ctx = await browser.newContext({ ...(state ? { storageState: state } : {}), viewport: { width: o.viewport ?? 1440, height: RENDER_PROFILE.height }, locale: RENDER_PROFILE.locale, timezoneId: RENDER_PROFILE.timezoneId });
      try {
        await ctx.addInitScript(() => { window.print = () => undefined; window.alert = () => undefined; window.confirm = () => false; window.onbeforeunload = null; });
        await ctx.route('**/*', (r) => { const m = r.request().method(); return m === 'GET' || m === 'HEAD' ? r.continue() : r.abort(); });
        const page = await ctx.newPage();
        const work = (async () => {
          await page.goto(manifest.reference.baseUrl + u.route, { waitUntil: 'networkidle', timeout: 60_000 });
          await page.waitForTimeout(500);
          const els = toElements(await collectRaw(page));
          const kept = [];
          for (const e of els) { const n = await page.locator(e.selector).count().catch(() => 0); if (n === 0) continue; if (n > 1) ambiguous++; kept.push(e); }
          return kept;
        })();
        let timer: NodeJS.Timeout | undefined;
        const els = await Promise.race([work, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`TIMEOUT ${ROUTE_DEADLINE_MS} мс`)), ROUTE_DEADLINE_MS); })]).finally(() => clearTimeout(timer));
        for (const e of els) selectors.add(e.selector);
        const d = draftStates(els, { fillValue: o.fillValue });
        states[u.routeId] = { route: u.route, primaryRole: u.primaryRole, states: d.states };
        for (const w of d.writes) writes.push({ routeId: u.routeId, selector: w.selector, label: w.label, reason: 'submit' });
        o.log?.(`${u.routeId}: elements=${els.length} states=${d.states.length} writes=${d.writes.length}`);
      } catch (e) { failed.push({ routeId: u.routeId, message: String((e as Error).message).split('\n')[0]! }); }
      finally { await ctx.close(); }
    }
  } finally { await browser.close(); }
  await mkdir(o.outDir, { recursive: true });
  await writeFile(join(o.outDir, 'discovered-interactive.json'), JSON.stringify([...selectors].sort(), null, 2));
  await writeFile(join(o.outDir, 'states-draft.json'), JSON.stringify(states, null, 2));
  await writeFile(join(o.outDir, 'write-plan.draft.json'), JSON.stringify({ note: 'Кнопки відправлення зі сторінок: людина вирішує, які з них стають записами плану (control-v2/writes-plan.json).', rows: writes }, null, 2));
  const statesDraft = Object.values(states).reduce((n, s) => n + s.states.length, 0);
  const res: DiscoverResult = { routes: units.length, interactive: selectors.size, statesDraft, ambiguous, failed };
  await writeFile(join(o.outDir, 'discover-report.json'), JSON.stringify({ ...res, writeCandidates: writes.length }, null, 2));
  return res;
}

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const runDir = a[0] && !a[0].startsWith('--') ? resolve(a[0]) : undefined;
  if (runDir === undefined) throw new Error('використання: capture-actions <runDir> (--discover | --record-writes) [опції]');
  const catalogPath = resolve(arg(a, '--catalog') ?? join(runDir, 'control/catalog.json'));
  const outDir = resolve(arg(a, '--out') ?? dirname(catalogPath));
  const accountsPath = resolve(arg(a, '--accounts') ?? join(runDir, 'control/private/accounts.json'));
  if (a.includes('--discover')) {
    const r = await discover({ runDir, catalogPath, outDir, accountsPath, log: (m) => console.error(m) });
    console.log(`routes=${r.routes} interactive=${r.interactive} statesDraft=${r.statesDraft}${r.failed.length > 0 ? ` failed=${r.failed.length}` : ''}`);
    if (r.failed.length > 0) for (const f of r.failed) console.error(`FAILED ${f.routeId}: ${f.message}`);
    return;
  }
  if (a.includes('--record-writes')) {
    const m = validateManifest(await readJson(join(runDir, 'manifest.json')));
    if (!m.ok) throw new Error('manifest: ' + m.errors.join('; '));
    const container = arg(a, '--local-db-container') ?? m.value.reference.localDb?.container;
    if (container === undefined) throw new Error('потрібен --local-db-container або reference.localDb.container');
    const sourceDb = arg(a, '--source-db') ?? m.value.reference.localDb?.database ?? 'app';
    const manifest: RunManifest = { ...m.value, reference: { ...m.value.reference, localDb: { host: '127.0.0.1', ...m.value.reference.localDb, container, database: sourceDb } } };
    const plan = await readJson<WritesPlan>(resolve(arg(a, '--writes-plan') ?? join(outDir, 'writes-plan.json')));
    const refUrl = arg(a, '--ref-url'); const workDb = arg(a, '--work-db');
    if (refUrl === undefined || workDb === undefined) throw new Error('потрібні --ref-url і --work-db (копія застосунку на копії БД)');
    const seed = (arg(a, '--seed') ?? '').split(',').filter(Boolean).map((f) => resolve(f));
    const accounts = a.includes('--with-accounts') ? await readJson<Account[]>(accountsPath) : undefined;
    const r = await recordWrites({ manifest, plan, outDir, refUrl, workDb, sourceDb, pg: { container, user: arg(a, '--db-user') ?? 'app' }, seedSql: seed, ...(accounts ? { accounts } : {}), log: (x) => console.error(x) });
    console.log(`recorded=${r.recorded} aaUnstable=${r.aaUnstable} refDbChecksum before${r.checksumBefore === r.checksumAfter ? '==' : '!='}after`);
    return;
  }
  throw new Error('потрібен --discover або --record-writes');
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(String((e as Error).message)); process.exit(1); });
}
