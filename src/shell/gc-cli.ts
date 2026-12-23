import { applyGc, planGc, type GcOptions, type GcPlan } from './gc.ts';

const fmt = (n: number | null, truncated: boolean): string => (n === null ? '-' : `${truncated ? '≥ ' : ''}${n}`);

export function formatPlan(plan: GcPlan): string {
  const rows = [['що', 'дія', 'файлів', 'байтів', 'умова'], ...plan.items.map((i) => [i.what, i.action, fmt(i.files, i.truncated), fmt(i.bytes, i.truncated) + (i.truncated ? ' (підрахунок обірвано)' : ''), i.cond])];
  const w = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  const lines = rows.map((r) => r.map((cell, c) => cell.padEnd(w[c]!)).join(' | ').trimEnd());
  return [lines[0]!, w.map((x) => '-'.repeat(x)).join('-+-'), ...lines.slice(1), ...plan.notes.map((n) => `* ${n}`)].join('\n');
}

export async function main(argv: readonly string[], deps?: GcOptions['deps']): Promise<number> {
  const flags = argv.filter((a) => a.startsWith('--'));
  const pos = argv.filter((a) => !a.startsWith('--'));
  const known = new Set(['--apply', '--siblings', '--no-export-check', '--archive']);
  const bad = flags.find((f) => !known.has(f));
  if (pos.length !== 1 || bad !== undefined) { console.error(`використання: gc <runDir> [--apply] [--siblings] [--archive] [--no-export-check]${bad ? `; невідомий прапорець ${bad}` : ''}`); return 2; }
  const apply = flags.includes('--apply');
  const noExportCheck = flags.includes('--no-export-check');
  if (apply && noExportCheck) { console.error('--no-export-check дозволено лише для dry-run, не з --apply'); return 2; }
  const opts: GcOptions = { siblings: flags.includes('--siblings'), archive: flags.includes('--archive'), noExportCheck, deps };
  const plan = await planGc(pos[0]!, opts);
  if (plan.refused !== undefined) { console.error(`gc відмовлено: ${plan.refused}`); return 1; }
  console.log(formatPlan(plan));
  if (!apply) { console.log('\ndry-run: нічого не змінено; для виконання додай --apply'); return 0; }
  const r = await applyGc(plan, opts);
  console.log(`\nвиконано: ${r.done.length}, помилок: ${r.failed.length}; звіт: ${r.reportPath}`);
  return r.failed.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
