import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildInventory, type InputFile } from '../src/core/inventory.ts';
import type { RunManifest } from '../src/core/manifest.ts';
import type { RouteUnit, Unit } from '../src/core/units.ts';
import { pageStub, routerFromCatalog, routeEntryOf } from '../src/profiles/pairs/nextjs__laravel-angular/routes.ts';
import { loadControlV2, withV4Owns } from '../src/shell/control-v2.ts';
import { runFoundationStage } from '../src/shell/foundation-stage.ts';
import { collectStatus, formatStatus } from '../src/shell/status-cli.ts';
import { nextjsAppRouter } from '../src/sources/nextjs-app-router.ts';
import { readdir } from 'node:fs/promises';

const run = promisify(execFile);
const FIXTURE = fileURLToPath(new URL('./fixtures/next-mini', import.meta.url));
const PATTERNS = ['/app/employee/[id]', '/settings/integrations/[x]', '/login'];

const route = (id: string, r: string, roles: RouteUnit['roles'], extra: Partial<RouteUnit> = {}): RouteUnit => ({
  id: `route:${id}`, kind: 'route', routeId: id, route: r, primaryRole: 'superadmin', roles, states: [{ id: 'load', actions: [] }], contexts: [], owns: [], dependsOn: ['foundation'], ...extra,
});

test('каталог: два маршрути одного шаблону дають одну одиницю й один приклад', () => {
  const units: Unit[] = [
    { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] },
    route('app-employee-1', '/app/employee/1', [{ role: 'superadmin', expect: 'render' }]),
    route('app-employee-2', '/app/employee/2', [{ role: 'superadmin', expect: 'render' }]),
    { id: 'integration', kind: 'integration', dependsOn: ['route:app-employee-1', 'route:app-employee-2'] },
  ];
  const out = withV4Owns(units, PATTERNS);
  assert.deepEqual(out.map((u) => u.id), ['foundation', 'route:app-employee-1', 'integration']);
  const first = out[1] as RouteUnit;
  assert.deepEqual(first.samples, [{ id: 'route:app-employee-2', routeId: 'app-employee-2', route: '/app/employee/2', sampleOf: 'route:app-employee-1' }]);
  assert.deepEqual(out[2]!.dependsOn, ['route:app-employee-1']);
});

test('каталог: ролі, стани й контексти прикладу додаються до першої одиниці, суперечність записується', () => {
  const st = { id: 'menu', actions: [{ type: 'click' as const, selector: '#m' }] };
  const units: Unit[] = [
    route('s-1', '/settings/integrations/a', [{ role: 'admin', expect: 'render' }, { role: 'guest', expect: 'denied' }, { role: 'hr', expect: 'render', states: ['load'] }]),
    route('s-2', '/settings/integrations/b', [{ role: 'admin', expect: 'render', states: ['load', 'menu'] }, { role: 'guest', expect: 'render' }, { role: 'boss', expect: 'denied' }], { states: [{ id: 'load', actions: [] }, st], contexts: ['context:x'], dependsOn: ['foundation', 'context:x'] }),
  ];
  const [u] = withV4Owns(units, PATTERNS) as RouteUnit[];
  assert.deepEqual(u!.roles, [
    { role: 'admin', expect: 'render', states: ['load', 'menu'] }, { role: 'guest', expect: 'denied' }, { role: 'hr', expect: 'render', states: ['load'] }, { role: 'boss', expect: 'denied' },
  ]);
  assert.deepEqual(u!.states.map((s) => s.id), ['load', 'menu']);
  assert.deepEqual(u!.contexts, ['context:x']);
  assert.deepEqual(u!.dependsOn, ['foundation', 'context:x']);
  assert.deepEqual(u!.samples![0]!.roleConflicts, ['guest: render, а в route:s-1 denied']);
});

test('роутер: guard зі списком ролей render, перенаправлення з еталона, без нього запит', () => {
  const a = route('app-employee-1', '/app/employee/1', [{ role: 'hr', expect: 'render' }, { role: 'admin', expect: 'render' }, { role: 'guest', expect: 'denied' }], { entryRoute: '/app/employee/[id]' });
  const b = route('login', '/login', [{ role: 'guest', expect: 'render' }, { role: 'hr', expect: 'denied' }], { entryRoute: '/login' });
  const c = route('new', '/app/employee/new', [{ role: 'admin', expect: 'render' }, { role: 'hr', expect: 'denied' }], { entryRoute: '/app/employee/new' });
  const r = routerFromCatalog([a, b, c], { 'guest.app-employee-1': '/login' });
  assert.match(r.routes, /path: "app\/employee\/new",\n    canActivate: \[roleGuard\(\["admin"\]\)\]/);
  assert.match(r.routes, /path: "app\/employee\/:id",\n    canActivate: \[roleGuard\(\["admin","hr"\], "\/login"\)\]/);
  assert.match(r.routes, /import\('\.\/routes\/app-employee-id\/app-employee-id\.page'\)\.then\(\(m\) => m\.AppEmployeeIdPage\)/);
  assert.ok(r.routes.indexOf('app/employee/new') < r.routes.indexOf('app/employee/:id'));
  assert.match(r.requests!, /`login` \(route:login\): ролі з відмовою hr; цілі в еталоні: немає/);
  assert.match(r.requests!, /`app\/employee\/new`/);
  assert.doesNotMatch(r.requests!, /app\/employee\/:id/);
});

test('роутер: заглушки, guard і app.routes.ts компілюються tsc', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-router-'));
  const a = route('app-employee-1', '/app/employee/1', [{ role: 'admin', expect: 'render' }, { role: 'guest', expect: 'denied' }], { entryRoute: '/app/employee/[id]' });
  const b = route('login', '/login', [{ role: 'guest', expect: 'render' }], { entryRoute: '/login' });
  const r = routerFromCatalog([a, b], { 'guest.app-employee-1': '/login' });
  const put = async (p: string, t: string): Promise<void> => { await mkdir(dirname(join(dir, p)), { recursive: true }); await writeFile(join(dir, p), t); };
  await put('web/src/app/app.routes.ts', r.routes);
  await put('web/src/app/core/role.guard.ts', r.guard);
  for (const t of ['/app/employee/[id]', '/login']) await put(routeEntryOf(t).file, pageStub(t));
  await put('stubs.d.ts', `declare module '@angular/core' {
  export class InjectionToken<T> { constructor(desc: string, options?: { providedIn: 'root'; factory: () => T }); readonly t?: T }
  export function inject<T>(t: InjectionToken<T>): T;
  export function inject<T>(t: new (...a: never[]) => T): T;
  export const ChangeDetectionStrategy: { OnPush: number };
  export function Component(m: object): ClassDecorator;
}
declare module '@angular/router' {
  export interface UrlTree { readonly u: string }
  export class Router { parseUrl(u: string): UrlTree }
  export type CanActivateFn = () => boolean | UrlTree;
  export type Routes = { path?: string; canActivate?: CanActivateFn[]; loadComponent?: () => Promise<unknown> }[];
}
`);
  await put('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', experimentalDecorators: true, skipLibCheck: true, types: [] }, include: ['**/*.ts'] }));
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  await run(process.execPath, [tsc, '-p', dir]).catch((e: { stdout?: string }) => assert.fail(`tsc: ${e.stdout ?? e}`));
});

async function readTree(root: string): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (nextjsAppRouter.isSkipped(e.name)) continue;
      if (e.isDirectory()) await walk(join(d, e.name)); else out.push({ path: relative(root, join(d, e.name)).split('\\').join('/'), bytes: new Uint8Array(await readFile(join(d, e.name))) });
    }
  };
  await walk(root);
  return out;
}

test('foundation: app.routes.ts і guard за каталогом, дубль шаблону не дає другого запису', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'rf-found44-'));
  await mkdir(join(runDir, 'reference-src'), { recursive: true });
  await cp(FIXTURE, join(runDir, 'reference-src', 'next-mini'), { recursive: true });
  const control = join(runDir, 'staging-control');
  await mkdir(control, { recursive: true });
  const inv = buildInventory(await readTree(FIXTURE), nextjsAppRouter);
  await writeFile(join(control, 'inventory.json'), JSON.stringify(inv));
  await writeFile(join(control, 'contexts.draft.json'), JSON.stringify({ version: 1, fallback: 'platform', contexts: [], assignments: [], crossEdges: [], unassigned: [], seedConflicts: [], tables: [] }));
  await writeFile(join(control, 'mapping.draft.json'), '[]');
  await writeFile(join(control, 'schema.sql'), 'CREATE TABLE t (id int);');
  const render = (role: string): RouteUnit['roles'][number] => ({ role, expect: 'render' });
  await writeFile(join(control, 'catalog.json'), JSON.stringify({ version: 2, units: [
    { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] },
    route('app-employee-1', '/app/employee/1', [render('admin'), { role: 'guest', expect: 'denied' }]),
    route('app-employee-2', '/app/employee/2', [render('admin'), render('hr')]),
    route('login', '/login', [render('guest')]),
    { id: 'integration', kind: 'integration', dependsOn: ['route:app-employee-1', 'route:app-employee-2', 'route:login'] },
  ] }));
  const manifest = { id: 't', sources: [{ role: 'mono', path: '/x/next-mini' }], generators: 'nextjs__laravel-angular' } as unknown as RunManifest;
  const target = join(runDir, 'target');
  const res = await runFoundationStage({ runDir, manifest, controlV2: control, outDir: join(runDir, 'out'), target, snapshotter: async (f) => f.map((x) => x.sql).join('\n'), allowEmptySchema: true });
  const routes = await readFile(join(target, 'web/src/app/app.routes.ts'), 'utf8');
  assert.equal(routes.match(/path: /g)!.length, 2);
  assert.match(routes, /path: "app\/employee\/:id",\n    canActivate: \[roleGuard\(\["admin","hr"\]\)\]/);
  assert.match(await readFile(join(target, 'web/src/app/core/role.guard.ts'), 'utf8'), /export function roleGuard/);
  assert.match(await readFile(join(target, '.factory/requests/foundation.md'), 'utf8'), /app\/employee\/:id/);
  assert.ok(res.conflicts.some((c) => c.generator === 'router'));
});

test('status: «сторінок: N (прикладів того ж шаблону: M)»', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'rf-status44-'));
  await mkdir(join(runDir, 'store'), { recursive: true });
  await mkdir(join(runDir, 'control'), { recursive: true });
  await writeFile(join(runDir, 'store', 'driver-state.v2.json'), JSON.stringify({ stage: 'BUILD', units: { 'route:app-employee-1': { state: { status: 'todo', rounds: 0 } } } }));
  const c = join(runDir, 'control');
  await writeFile(join(c, 'catalog.json'), JSON.stringify({ version: 2, units: [
    { id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] },
    route('app-employee-1', '/app/employee/1', [{ role: 'admin', expect: 'render' }]),
    route('app-employee-2', '/app/employee/2', [{ role: 'admin', expect: 'render' }]),
    route('login', '/login', [{ role: 'admin', expect: 'render' }]),
  ] }));
  await writeFile(join(c, 'inventory.json'), JSON.stringify({ files: [{ path: 'app/app/employee/[id]/page.js', route: '/app/employee/[id]' }, { path: 'app/login/page.js', route: '/login' }] }));
  await writeFile(join(c, 'mapping.json'), '[]');
  const cv = await loadControlV2(c, { v4: true });
  assert.equal(cv.catalog.units.filter((u) => u.kind === 'route').length, 2);
  const v = await collectStatus(runDir, Date.now(), 0);
  assert.deepEqual(v!.pages, { total: 2, samples: 1 });
  assert.match(formatStatus(v!), /сторінок: 2 \(прикладів того ж шаблону: 1\)/);
});
