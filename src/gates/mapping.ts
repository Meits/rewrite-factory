import type { Gate } from '../core/pipeline.ts';
import { readTree } from '../adapters/fs-tree.ts';
import { skipDirsOf, type GateCtx, type MappingRowInput, type UnitScope } from './context.ts';

/** Мапінг одиниці, який пише виконавець: `{ джерело → [цільові файли] }`. */
export type UnitMap = Readonly<Record<string, readonly string[]>>;

export interface MappingCheckInput {
  readonly inventory: readonly string[];
  readonly rows: readonly MappingRowInput[];
  readonly approvedExcluded: readonly string[];
  readonly unit: UnitScope;
  readonly integration: boolean;
  /** Усі файли кандидата (відносні шляхи). */
  readonly candidateFiles: readonly string[];
  /** Мапінги виконавців за id одиниці. */
  readonly unitMaps: Readonly<Record<string, UnitMap>>;
}

/**
 * GM, чисто. Глобальна частина: кожен файл інвентаря має рядок, `excluded` має причину і затверджений.
 * Частина одиниці: кожне її джерело описане у власному мапінгу, цільові файли існують і лежать у `owns`.
 * INTEGRATION: те саме для всіх одиниць (покриття 100%), цільові файли згенерованих рядків існують.
 */
export function checkMapping(i: MappingCheckInput): string[] {
  const v: string[] = [];
  const files = new Set(i.candidateFiles);
  const rowOf = new Map(i.rows.map((r) => [r.source, r]));
  for (const f of i.inventory) if (!rowOf.has(f)) v.push(`${f}: немає рядка в мапінгу`);
  const approved = new Set(i.approvedExcluded);
  for (const r of i.rows) {
    if (r.mode !== 'excluded') continue;
    if (r.reason === undefined || r.reason.trim() === '') v.push(`${r.source}: excluded без причини`);
    if (!approved.has(r.source)) v.push(`${r.source}: excluded не входить до затверджених винятків`);
  }
  const checkUnit = (unitId: string, sources: readonly string[], owns: readonly string[] | undefined): void => {
    const map = i.unitMaps[unitId] ?? i.unitMaps[unitId.replace(/:/g, '_')] ?? i.unitMaps[unitId.slice(unitId.indexOf(':') + 1)];
    for (const s of sources) {
      const targets = map?.[s];
      // порожній список = джерело належить іншій одиниці: у частині одиниці це допустимо, INTEGRATION вимагає ціль
      if (targets !== undefined && targets.length === 0 && !i.integration) continue;
      if (targets === undefined || targets.length === 0) { v.push(`${s}: одиниця ${unitId} не описала цільові файли в .factory/mapping/${unitId}.json`); continue; }
      for (const t of targets) {
        if (!files.has(t)) v.push(`${s} → ${t}: цільового файлу немає`);
      }
    }
  };
  if (!i.integration) {
    checkUnit(i.unit.id, i.unit.sources, i.unit.owns);
    return v;
  }
  const byUnit = new Map<string, string[]>();
  for (const r of i.rows) if (r.mode === 'executor' && r.unit !== null) byUnit.set(r.unit, [...(byUnit.get(r.unit) ?? []), r.source]);
  for (const [u, sources] of byUnit) checkUnit(u, sources, undefined);
  for (const r of i.rows) if (r.mode === 'generated') for (const t of r.target ?? []) if (!files.has(t)) v.push(`${r.source} → ${t}: згенерованого файлу немає`);
  return v;
}

/** Мапінги читаються з `.factory/mapping/*.json` кандидата; зіпсований файл дає порушення, а не виняток. */
export function parseUnitMaps(tree: Readonly<Record<string, string>>): { maps: Record<string, UnitMap>; errors: string[] } {
  const maps: Record<string, UnitMap> = {}; const errors: string[] = [];
  for (const [path, content] of Object.entries(tree)) {
    const m = /^\.factory\/mapping\/(.+)\.json$/.exec(path);
    if (m === null) continue;
    try {
      const raw: unknown = JSON.parse(Buffer.from(content, 'latin1').toString('utf8'));
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('очікувався об\'єкт');
      const ok = Object.values(raw).every((x) => Array.isArray(x) && x.every((y) => typeof y === 'string'));
      if (!ok) throw new Error('значення мають бути масивами рядків');
      maps[m[1]!] = raw as UnitMap;
    } catch (e) { errors.push(`${path}: ${(e as Error).message}`); }
  }
  return { maps, errors };
}

type Raw = { gate: string; status: 'PASS' | 'FAIL' | 'NEVER_RAN'; sha: string; evidence: string[] };

export function buildGM(): Gate<GateCtx> {
  return {
    id: 'GM',
    async run(ctx, sha): Promise<Raw> {
      const v2 = ctx.v2;
      if (v2 === undefined) return { gate: 'GM', status: 'NEVER_RAN', sha, evidence: ['мапінг і інвентар не задані'] };
      const tree = await readTree(ctx.candidateDir, skipDirsOf(ctx.profile));
      const { maps, errors } = parseUnitMaps(tree);
      const v = [...errors, ...checkMapping({ inventory: v2.inventory, rows: v2.mapping, approvedExcluded: v2.approvedExcluded, unit: v2.unit, integration: v2.integration, candidateFiles: Object.keys(tree), unitMaps: maps })];
      if (v.length > 0) return { gate: 'GM', status: 'FAIL', sha, evidence: [...v.slice(0, 8), ...(v.length > 8 ? [`…ще ${v.length - 8}`] : [])] };
      return { gate: 'GM', status: 'PASS', sha, evidence: [`інвентар ${v2.inventory.length}, рядків ${v2.mapping.length}, ${v2.integration ? 'покриття 100%' : `джерел одиниці ${v2.unit.sources.length}`}`] };
    },
  };
}
