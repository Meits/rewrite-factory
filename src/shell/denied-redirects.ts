import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { captureV2 } from '../adapters/browser.ts';
import { loginState, storageState, type Account } from '../adapters/login.ts';
import { validateManifest } from '../core/manifest.ts';
import { validateCatalogV2, type RouteUnit } from '../core/units.ts';
import { finalPath } from '../gates/role-matrix.ts';
import { withV4Owns } from './control-v2.ts';

export const DENIED_REDIRECTS_FILE = 'denied-redirects.json';
export const DENIED_DETAILS_FILE = 'denied-redirects.details.json';
const VIEWPORT = 1440;
const STATE_ID = 'denied';

/** Клітинка каталогу `expect: denied`: ключ такий самий, як у foundation (`роль.routeId`). */
export interface DeniedCell { readonly key: string; readonly role: string; readonly routeId: string; readonly route: string }

/** Що побачив браузер еталона: код відповіді документа й кінцевий URL після перенаправлень. */
export interface DeniedProbe { readonly status: number | null; readonly finalUrl: string }
export type ProbeResult = { readonly probe: DeniedProbe } | { readonly error: string };

export type ProbeFn = (cells: readonly DeniedCell[]) => Promise<ReadonlyMap<string, ProbeResult>>;

export interface DeniedDetail { readonly status: number | null; readonly finalUrl: string; readonly target: string; readonly note?: string }
export interface DeniedRedirectsResult {
  readonly redirects: Readonly<Record<string, string>>;
  readonly details: Readonly<Record<string, DeniedDetail>>;
  /** Клітинки, для яких адресу однозначно визначити не можна, з причиною. */
  readonly undetermined: Readonly<Record<string, string>>;
}

/** Одиниці каталогу, злиті за шаблоном так само, як у foundation: ролі прикладів належать першій одиниці, і ключ береться з неї. */
export function deniedCellsOfCatalog(catalogJson: unknown, patterns: readonly string[]): DeniedCell[] {
  const cat = validateCatalogV2(catalogJson);
  if (!cat.ok) throw new Error('catalog.json: ' + cat.errors.join('; '));
  const units = withV4Owns(cat.value.units, patterns).filter((u): u is RouteUnit => u.kind === 'route');
  return units.flatMap((u) => u.roles.filter((r) => r.expect === 'denied').map((r) => ({ key: `${r.role}.${u.routeId}`, role: r.role, routeId: u.routeId, route: u.route })));
}

const queryValues = (search: string): string[] => [...new URLSearchParams(search).values()];

/**
 * Адреса перенаправлення з результату доступу. Однозначною вважається лише відмінна від запитаної адреса того ж джерела,
 * яка не залежить від конкретного маршруту. Інакше причина, чому цього не видно.
 */
export function redirectTargetOf(requested: string, requestedOrigin: string, probe: DeniedProbe): { target: string; note?: string } | { reason: string } {
  let u: URL;
  try { u = new URL(probe.finalUrl); } catch { return { reason: `кінцевий URL «${probe.finalUrl}» не розбирається` }; }
  if (u.origin !== requestedOrigin) return { reason: `перенаправлення на інше джерело ${u.origin}` };
  const reqPath = finalPath(new URL(requested, requestedOrigin).href);
  const gotPath = finalPath(probe.finalUrl);
  if (gotPath === reqPath) return { reason: `перенаправлення немає: відповідь на тому самому шляху ${reqPath} (код ${probe.status})` };
  const path = finalPath(u.origin + u.pathname);
  if (path === reqPath) return { reason: `шлях той самий, відрізняється query «${u.search}» (код ${probe.status})` };
  if (path.startsWith(reqPath + '/')) return { reason: `ціль ${path} залежить від конкретного маршруту ${reqPath}` };
  if (u.search === '') return { target: path };
  const vals = queryValues(u.search);
  if (vals.length > 0 && vals.every((v) => v === reqPath || v === requested)) return { target: path, note: `query ${u.search} відкинуто: у ньому лише адреса запиту` };
  return { reason: `ціль ${path}${u.search} має query, що не зводиться до адреси запиту` };
}

/** Чистий розбір: клітинки + результати проб → файл адрес і причини для тих, що не визначені. */
export function resolveRedirects(cells: readonly DeniedCell[], results: ReadonlyMap<string, ProbeResult>, origin: string): DeniedRedirectsResult {
  const redirects: Record<string, string> = {};
  const details: Record<string, DeniedDetail> = {};
  const undetermined: Record<string, string> = {};
  for (const c of cells) {
    const r = results.get(c.key);
    if (r === undefined) { undetermined[c.key] = 'проба не повернула результату'; continue; }
    if ('error' in r) { undetermined[c.key] = r.error; continue; }
    const t = redirectTargetOf(c.route, origin, r.probe);
    if ('reason' in t) { undetermined[c.key] = t.reason; continue; }
    redirects[c.key] = t.target;
    details[c.key] = { status: r.probe.status, finalUrl: r.probe.finalUrl, target: t.target, ...(t.note === undefined ? {} : { note: t.note }) };
  }
  return { redirects, details, undetermined };
}

/** Один сеанс браузера на всі клітинки: вхід під роллю за контрактом оригіналу, GET маршруту, читання `.diag.json` знімача. */
export function browserProbe(baseUrl: string, accounts: readonly Account[]): ProbeFn {
  return async (cells) => {
    const out = new Map<string, ProbeResult>();
    const tmp = await mkdtemp(join(tmpdir(), 'rf-denied-'));
    try {
      const sessions = new Map<string, string>();
      for (const role of new Set(cells.map((c) => c.role))) {
        if (role === 'anon') continue;
        const a = accounts.find((x) => x.role === role);
        if (a === undefined) continue;
        let jar: string[];
        try { jar = await loginState(baseUrl, a); } catch (e) { throw new Error(`еталон недоступний або вхід не вдався (${role}): ${(e as Error).message}`); }
        const f = join(tmp, `session-${role}.json`);
        await writeFile(f, storageState(baseUrl, jar));
        sessions.set(role, f);
      }
      const live = cells.filter((c) => {
        if (c.role === 'anon' || sessions.has(c.role)) return true;
        out.set(c.key, { error: `немає облікових даних ролі ${c.role}` });
        return false;
      });
      if (live.length === 0) return out;
      const outDir = join(tmp, 'cap');
      await captureV2({ baseUrl, catalog: { slices: live.map((c) => ({ id: c.key, route: c.route, states: [{ id: STATE_ID, actions: [] }] })) }, viewports: [VIEWPORT], outDir, readOnly: true, tolerateFailures: true, diagnostics: true, gotoTimeoutMs: 60_000, storageStateFor: (id) => sessions.get(id.split('.')[0]!) });
      for (const c of live) {
        const base = join(outDir, `${c.key}__${STATE_ID}__${VIEWPORT}`);
        const diag = await readFile(base + '.diag.json', 'utf8').then((t) => JSON.parse(t) as { status: number | null; finalUrl: string }, () => null);
        if (diag !== null) { out.set(c.key, { probe: { status: diag.status, finalUrl: diag.finalUrl } }); continue; }
        const err = await readFile(base + '.error.json', 'utf8').then((t) => (JSON.parse(t) as { message: string }).message, () => 'знімок не створено');
        out.set(c.key, { error: `знімання не вдалось: ${err}` });
      }
      return out;
    } finally { await rm(tmp, { recursive: true, force: true }); }
  };
}

export interface DeniedRedirectsOpts {
  readonly runDir: string;
  /** Тека з catalog.json, inventory.json; сюди ж пишеться результат. За замовчуванням `<runDir>/control`. */
  readonly controlDir?: string;
  /** Підміна проби (тести); за замовчуванням браузер з обліковими записами з `<runDir>/control/private/accounts.json`. */
  readonly probe?: ProbeFn;
  /** Підміна адреси еталона; за замовчуванням `reference.baseUrl` маніфесту. */
  readonly baseUrl?: string;
}

export interface DeniedRedirectsRun extends DeniedRedirectsResult { readonly file: string; readonly detailsFile: string; readonly cells: number }

async function readJson<T>(p: string, what: string): Promise<T> {
  const t = await readFile(p, 'utf8').catch((e: NodeJS.ErrnoException) => { throw new Error(`немає ${what}: ${p} (${e.code ?? e.message})`); });
  return JSON.parse(t) as T;
}

export async function runDeniedRedirects(o: DeniedRedirectsOpts): Promise<DeniedRedirectsRun> {
  const runDir = resolve(o.runDir);
  const controlDir = resolve(o.controlDir ?? join(runDir, 'control'));
  const inv = await readJson<{ files: { path: string; route?: string }[] }>(join(controlDir, 'inventory.json'), 'inventory.json (потрібен для шаблонів маршрутів)');
  const patterns = inv.files.filter((f) => f.route !== undefined && /(^|\/)page\.(js|jsx|ts|tsx)$/.test(f.path)).map((f) => f.route!);
  const cells = deniedCellsOfCatalog(await readJson<unknown>(join(controlDir, 'catalog.json'), 'catalog.json'), patterns);
  if (cells.length === 0) throw new Error('у каталозі немає клітинок expect: denied: перевіряти нічого');
  let baseUrl = o.baseUrl;
  if (baseUrl === undefined) {
    const mp = [join(runDir, 'manifest.json'), join(runDir, 'control', 'manifest.json')];
    const text = await readFile(mp[0]!, 'utf8').catch(() => readFile(mp[1]!, 'utf8').catch(() => null));
    if (text === null) throw new Error(`немає manifest.json у ${runDir} і в control`);
    const m = validateManifest(JSON.parse(text));
    if (!m.ok) throw new Error('manifest: ' + m.errors.join('; '));
    baseUrl = m.value.reference.baseUrl;
  }
  const probe = o.probe ?? browserProbe(baseUrl, await readJson<Account[]>(join(runDir, 'control', 'private', 'accounts.json'), 'control/private/accounts.json'));
  const results = await probe(cells);
  if (![...results.values()].some((r) => 'probe' in r)) {
    const why = [...new Set([...results.values()].map((r) => ('error' in r ? r.error : '')))].filter((x) => x !== '').slice(0, 3).join('; ');
    throw new Error(`еталон ${baseUrl} не дав жодного результату доступу${why === '' ? '' : `: ${why}`}; файл не записано`);
  }
  const r = resolveRedirects(cells, results, new URL(baseUrl).origin);
  const file = join(controlDir, DENIED_REDIRECTS_FILE);
  const detailsFile = join(controlDir, DENIED_DETAILS_FILE);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(r.redirects, null, 2) + '\n');
  await writeFile(detailsFile, JSON.stringify({ details: r.details, undetermined: r.undetermined }, null, 2) + '\n');
  return { ...r, file, detailsFile, cells: cells.length };
}

export async function main(argv: readonly string[]): Promise<number> {
  const i = argv.indexOf('--control');
  const controlDir = i >= 0 ? argv[i + 1] : undefined;
  const pos = argv.filter((a, k) => !a.startsWith('--') && argv[k - 1] !== '--control');
  if (pos.length !== 1 || (i >= 0 && controlDir === undefined)) { console.error('використання: denied-redirects <runDir> [--control <тека з catalog.json і inventory.json>]'); return 2; }
  try {
    const r = await runDeniedRedirects({ runDir: pos[0]!, ...(controlDir === undefined ? {} : { controlDir }) });
    console.log(`клітинок denied: ${r.cells}; адрес визначено: ${Object.keys(r.redirects).length}; не визначено: ${Object.keys(r.undetermined).length}`);
    for (const [k, v] of Object.entries(r.redirects)) console.log(`  ${k} → ${v} (код ${r.details[k]!.status})`);
    for (const [k, why] of Object.entries(r.undetermined)) console.log(`  ${k}: не визначено: ${why}`);
    console.log(`записано: ${r.file}`);
    return 0;
  } catch (e) { console.error(`denied-redirects: ${(e as Error).message}`); return 1; }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
