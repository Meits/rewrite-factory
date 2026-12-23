import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInventory, type InputFile } from '../src/core/inventory.ts';
import type { RunManifest } from '../src/core/manifest.ts';
import { keyedPaths } from '../src/profiles/pairs/nextjs__laravel-angular/scaffold.ts';
import { pageStub, routeEntryOf } from '../src/profiles/pairs/nextjs__laravel-angular/routes.ts';
import { runFoundationStage } from '../src/shell/foundation-stage.ts';
import { nextjsAppRouter } from '../src/sources/nextjs-app-router.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/next-mini', import.meta.url));

async function readTree(root: string): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (nextjsAppRouter.isSkipped(e.name)) continue;
      if (e.isDirectory()) await walk(join(d, e.name));
      else out.push({ path: relative(root, join(d, e.name)).split('\\').join('/'), bytes: new Uint8Array(await readFile(join(d, e.name))) });
    }
  };
  await walk(root);
  return out;
}

async function stage(): Promise<{ run: string; manifest: RunManifest; control: string }> {
  const run = await mkdtemp(join(tmpdir(), 'rf-found4-'));
  await mkdir(join(run, 'reference-src'), { recursive: true });
  await cp(FIXTURE, join(run, 'reference-src', 'next-mini'), { recursive: true });
  const control = join(run, 'staging-control');
  await mkdir(control, { recursive: true });
  const inv = buildInventory(await readTree(FIXTURE), nextjsAppRouter);
  await writeFile(join(control, 'inventory.json'), JSON.stringify(inv));
  await writeFile(join(control, 'contexts.draft.json'), JSON.stringify({ version: 1, fallback: 'platform', contexts: [], assignments: [], crossEdges: [], unassigned: [], seedConflicts: [], tables: [] }));
  await writeFile(join(control, 'mapping.draft.json'), '[]');
  await writeFile(join(control, 'schema.sql'), 'CREATE TABLE t (id int);');
  const manifest = { id: 't', sources: [{ role: 'mono', path: '/x/next-mini' }], generators: 'nextjs__laravel-angular' } as unknown as RunManifest;
  return { run, manifest, control };
}
const snap = async (files: readonly { sql: string }[]): Promise<string> => files.map((f) => f.sql).join('\n');

test('заглушка: клас із суфіксом Component і реекспорт під іменем роутера', () => {
  const src = pageStub('/app/employee/[id]');
  assert.match(src, /export class AppEmployeeIdPageComponent \{\}/);
  assert.match(src, /export \{ AppEmployeeIdPageComponent as AppEmployeeIdPage \};/);
  assert.match(src, /selector: 'app-route-stub-app-employee-id'/);
  assert.equal(routeEntryOf('/app/employee/[id]').file, 'web/src/app/routes/app-employee-id/app-employee-id.page.ts');
});

test('proxy: лише обробники /<сегмент>/[ключ] поза /api', () => {
  assert.deepEqual(keyedPaths(['app/stats/[key]/route.js', 'app/api/employee/[id]/route.js', 'app/api/auth/route.js', 'app/a/[...rest]/route.js']), ['/stats/*']);
});

test('foundation: роутер, заглушки на кожен маршрут, glob сторінок в api.php, proxy', async () => {
  const { run, manifest, control } = await stage();
  const target = join(run, 'target');
  await runFoundationStage({ runDir: run, manifest, controlV2: control, outDir: join(run, 'out'), target, snapshotter: snap, allowEmptySchema: true });
  const router = await readFile(join(target, 'web/src/app/app.routes.generated.ts'), 'utf8');
  for (const [route, path] of [['/', ''], ['/login', 'login'], ['/app', 'app'], ['/app/employee/[id]', 'app/employee/:id']] as const) {
    const { slug, cls, file } = routeEntryOf(route);
    assert.ok(router.includes(`path: ${JSON.stringify(path)}`), path);
    assert.ok(router.includes(`./routes/${slug}/${slug}.page`), slug);
    const stub = await readFile(join(target, file), 'utf8');
    assert.match(stub, new RegExp(`export class ${cls}Component \\{\\}`));
    assert.match(stub, new RegExp(`as ${cls} \\};`));
  }
  assert.match(await readFile(join(target, 'api/routes/api.php'), 'utf8'), /glob\(base_path\('routes\/pages\/\*\.php'\)\)/);
  const proxy = JSON.parse(await readFile(join(target, 'web/proxy.conf.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(proxy), ['/api', '/health']);
});

test('foundation: повторний запуск не затирає заглушку, яку вже заповнив виконавець', async () => {
  const { run, manifest, control } = await stage();
  const target = join(run, 'target');
  const o = { runDir: run, manifest, controlV2: control, snapshotter: snap, allowEmptySchema: true, target };
  await runFoundationStage({ ...o, outDir: join(run, 'o1') });
  const file = join(target, routeEntryOf('/login').file);
  await writeFile(file, 'export class LoginPageComponent {}\n');
  await runFoundationStage({ ...o, outDir: join(run, 'o2') });
  assert.equal(await readFile(file, 'utf8'), 'export class LoginPageComponent {}\n');
});
