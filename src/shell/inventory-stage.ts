import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { RunManifest } from '../core/manifest.ts';
import { hashTree, DEFAULT_SKIP } from '../adapters/fs-tree.ts';
import { buildContextDraft, buildInventory, buildMappingDraft, contextUnitId, countUnmapped, routeUnitId, testContext, type ContextDraft, type ContextSeeds, type InputFile, type Inventory, type MappingRow } from '../core/inventory.ts';
import { BACKEND_KINDS, type ClassifiedTest, type SourceProfile, type TestClass } from '../sources/types.ts';
import { nextjsAppRouter } from '../sources/nextjs-app-router.ts';
import { classifyTestFile } from './extractors/classify.ts';
import { TEST_EXTRACTORS } from './extractors/index.ts';

export interface InventoryStageOpts {
  readonly runDir: string;
  readonly manifest: RunManifest;
  readonly seeds: ContextSeeds;
  readonly outDir: string;
  readonly profile?: SourceProfile;
}

export interface TestRecord extends ClassifiedTest { readonly context: string | null; readonly contextTie?: true }

export interface InventoryStageResult {
  readonly inventory: Inventory;
  readonly mapping: readonly MappingRow[];
  readonly contexts: ContextDraft;
  readonly tests: readonly TestRecord[];
  readonly unmapped: number;
  readonly controlUnchanged: boolean;
  readonly summary: string;
}

const CLASSES: readonly TestClass[] = ['behavior', 'source-text', 'agent', 'db', 'ui-dom'];
const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';

async function listFiles(root: string, profile: SourceProfile): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (profile.isSkipped(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out.push(relative(root, p).split(sep).join('/'));
    }
  }
  await walk(root);
  return out.sort();
}

/**
 * Хеш Control без частин, які цьому етапу читати не належить: `private` і `holdout*` лежать у Control, але закриті від того, хто будує інвентар.
 * Імена беруться зі списку теки, вміст не читається.
 */
async function publicControlHash(control: string): Promise<string> {
  const hidden = (await readdir(control)).filter((n) => n === 'private' || n.startsWith('holdout'));
  return hashTree(control, new Set([...DEFAULT_SKIP, ...hidden]));
}

export async function runInventoryStage(opts: InventoryStageOpts): Promise<InventoryStageResult> {
  const profile = opts.profile ?? nextjsAppRouter;
  const { runDir, manifest } = opts;
  if (manifest.sources.length !== 1) throw new Error(`інвентар поки приймає один репозиторій, у маніфесті ${manifest.sources.length}`);
  const root = join(runDir, 'reference-src', basename(manifest.sources[0]!.path));
  const control = join(runDir, 'control');
  const out = resolve(opts.outDir);
  if (out === resolve(control) || out.startsWith(resolve(control) + sep)) throw new Error('вихід інвентаря не може лежати в Control: він змінив би хеш');

  const before = await publicControlHash(control);

  const paths = await listFiles(root, profile);
  const bytes = new Map<string, Uint8Array>();
  const files: InputFile[] = [];
  for (const p of paths) { const b = await readFile(join(root, p)); bytes.set(p, b); files.push({ path: p, bytes: b }); }
  const inventory = buildInventory(files, profile);
  const known = new Set(paths);
  const text = (p: string): string => new TextDecoder().decode(bytes.get(p)!);

  const backend = inventory.files.filter((f) => BACKEND_KINDS.has(f.kind));
  const contexts = buildContextDraft({
    inventory, seeds: opts.seeds,
    texts: new Map(backend.map((f) => [f.path, text(f.path)])),
    migrations: inventory.files.filter((f) => f.kind === 'migration').map((f) => ({ path: f.path, text: text(f.path) })),
  });
  const ctxOfModule = new Map(contexts.assignments.map((a) => [a.module, a.context]));
  const contextOf = (p: string): string | undefined => ctxOfModule.get(p);

  const classified: ClassifiedTest[] = [];
  const env = { exists: (p: string) => known.has(p), resolveImport: (from: string, spec: string) => profile.resolveImport(from, spec, (p) => known.has(p)) };
  for (const f of inventory.files.filter((x) => x.kind === 'test')) {
    const relToTests = f.path.slice('tests/'.length);
    const extractor = TEST_EXTRACTORS.find((x) => x.accepts(relToTests));
    if (extractor === undefined) continue;
    classified.push(...classifyTestFile(f.path, text(f.path), extractor.extract(relToTests, text(f.path)), env));
  }
  const ids = new Set<string>();
  for (const t of classified) { if (ids.has(t.id)) throw new Error(`id тесту не унікальний: ${t.id}`); ids.add(t.id); }
  const tests: TestRecord[] = classified.map((t) => {
    const c = testContext(t.touches, contextOf, opts.seeds.fallback);
    return { ...t, context: c.context, ...(c.tie ? { contextTie: true as const } : {}) };
  });

  const testsByFile = new Map<string, ClassifiedTest[]>();
  for (const t of tests) (testsByFile.get(t.file) ?? testsByFile.set(t.file, []).get(t.file)!).push(t);
  const kindOf = new Map(inventory.files.map((f) => [f.path, f.kind]));
  const UI_KINDS = new Set(['ui', 'i18n', 'nav', 'page', 'style']);
  const fileUnit = (file: string): string | null => {
    const touches = (testsByFile.get(file) ?? []).filter((t) => t.class === 'behavior').flatMap((t) => [...t.touches]);
    const c = testContext(touches, contextOf, opts.seeds.fallback).context;
    if (c !== null) return contextUnitId(c);
    return touches.some((p) => UI_KINDS.has(kindOf.get(p) ?? '')) ? 'shared-ui' : null;
  };
  const mapping = buildMappingDraft(inventory, { contextOf: (p) => contextOf(p) ?? opts.seeds.fallback, testsByFile, testUnitOf: fileUnit, fallbackUnit: contextUnitId(opts.seeds.fallback) });

  const slugOwner = new Map<string, string>();
  for (const f of inventory.files) {
    if (f.kind !== 'page' || f.route === undefined) continue;
    const id = routeUnitId(f.route); const prev = slugOwner.get(id);
    if (prev !== undefined) throw new Error(`id одиниці ${id} збігається для ${prev} і ${f.route}`);
    slugOwner.set(id, f.route);
  }

  const unmapped = countUnmapped(mapping);
  const tally = (cls: TestClass): number => tests.filter((t) => t.class === cls).length;
  const c = inventory.counts;
  const summary = `pages=${c.page ?? 0} api=${c.api ?? 0} lib=${c.lib ?? 0} migrations=${c.migration ?? 0} unmapped=${unmapped} tests=${tests.length} (${CLASSES.map((k) => `${k}=${tally(k)}`).join(', ')})`;

  const controlTests = await readFile(join(control, 'tests.json'), 'utf8').then((s) => (JSON.parse(s) as { id: string }[]).map((t) => t.id)).catch(() => null);
  const agentPrefix = tests.filter((t) => t.id.startsWith('agent-'));
  const report = {
    summary, counts: inventory.counts,
    mapping: Object.fromEntries(['generated', 'executor', 'excluded'].map((m) => [m, mapping.filter((r) => r.mode === m).length])),
    unmappedFiles: mapping.filter((r) => r.unit === null && r.mode !== 'excluded').map((r) => r.source),
    tests: {
      total: tests.length,
      byClass: Object.fromEntries(CLASSES.map((k) => [k, tally(k)])),
      byGranularity: { test: tests.filter((t) => t.granularity === 'test').length, file: tests.filter((t) => t.granularity === 'file').length },
      skippedInSource: tests.filter((t) => t.skipped).length,
      agentIdPrefix: { total: agentPrefix.length, byClass: Object.fromEntries(CLASSES.map((k) => [k, agentPrefix.filter((t) => t.class === k).length])) },
      behaviorWithoutContext: tests.filter((t) => t.class === 'behavior' && t.context === null).length,
      behaviorContextTie: tests.filter((t) => t.class === 'behavior' && t.contextTie === true).length,
      fileUnitFallback: mapping.filter((r) => r.kind === 'test' && r.reason?.includes('тимчасово fallback') === true).length,
      controlTestsJson: controlTests === null ? null : { inControlOnly: controlTests.filter((i) => !ids.has(i)).length, inInventoryOnly: tests.filter((t) => !new Set(controlTests).has(t.id)).length },
    },
    contexts: Object.fromEntries(contexts.contexts.map((x) => [x.name, { modules: x.modules.length, tables: x.tables.length }])),
    unassigned: contexts.unassigned.length, seedConflicts: contexts.seedConflicts.length,
  };

  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'inventory.json'), json(inventory));
  await writeFile(join(out, 'mapping.draft.json'), json(mapping));
  await writeFile(join(out, 'contexts.draft.json'), json(contexts));
  await writeFile(join(out, 'tests-classified.json'), json(tests));
  await writeFile(join(out, 'inventory-report.json'), json(report));

  const after = await publicControlHash(control);
  return { inventory, mapping, contexts, tests, unmapped, controlUnchanged: before === after, summary };
}
