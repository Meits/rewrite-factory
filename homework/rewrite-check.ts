// Незалежна оцінка будь-якого кандидата переписаного застосунку тими самими воротами і тим самим Control, що й у прогоні drive2.
// node homework/rewrite-check.ts <тека прогону> <тека кандидата> [файл результату.json]
// Коди: 0 ACCEPTED, 1 REJECTED, 2 NOT_EARNED або збій.
import { writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { cloneCachedDeps } from '../src/adapters/stack-runner.ts';
import { hashTree } from '../src/adapters/fs-tree.ts';
import { GATE_ORDER_V4, buildGatesV2 } from '../src/gates/gates.ts';
import { LARAVEL_ANGULAR, withApprovedExemptions } from '../src/profiles/laravel-angular.ts';
import { makeEvaluator } from '../src/shell/compose.ts';
import { loadControlV2 } from '../src/shell/control-v2.ts';
import { evaluatorV2, HOLDOUT_ID } from '../src/shell/unit-eval.ts';

const [run, candidate, out] = process.argv.slice(2);
if (run === undefined || candidate === undefined) { console.error('rewrite-check <тека прогону> <тека кандидата> [результат.json]'); process.exit(2); }
const runDir = resolve(run);
const candidateDir = resolve(candidate);
const controlDir = join(runDir, 'control');

const profile = withApprovedExemptions(LARAVEL_ANGULAR, { d6SqlCopy: true });
const control = await loadControlV2(controlDir, { v4: true });
await cloneCachedDeps(candidateDir, profile.components!, join(runDir, 'cache', 'deps'));
// Рецензент-модель тут не бере участі: рішення для контрольних помилок виносить лише код.
const evaluate = makeEvaluator({ runDir, controlDir, profile, gates: buildGatesV2(), expected: [...GATE_ORDER_V4], v2: evaluatorV2(control, { v4: true }) });

const before = await hashTree(controlDir);
const ev = await evaluate(HOLDOUT_ID, candidateDir, { scratchDir: join(runDir, 'scratch', `check-${basename(candidateDir)}`) });
const after = await hashTree(controlDir);
const failed = ev.results.find((g) => g.advisory !== true && g.status !== 'PASS');
const result = {
  sha: ev.sha, verdict: ev.verdict, firstFail: failed?.gate ?? null, control: before, controlUnchanged: before === after,
  gates: ev.results.map((g) => ({ gate: g.gate, status: g.status, advisory: g.advisory === true, evidence: g.gate === 'G8' ? ['приховано'] : g.evidence.slice(0, 8) })),
};
if (out !== undefined) await writeFile(resolve(out), JSON.stringify(result, null, 2) + '\n');
console.log(`${ev.verdict} ${ev.sha}\nControl ${before.slice(0, 12)}, ${before === after ? 'не змінився' : 'ЗМІНИВСЯ'}`);
for (const g of result.gates) console.log(`  ${g.gate.padEnd(4)}${g.status}${g.status === 'PASS' ? '' : `  ${g.evidence.slice(0, 2).join(' | ')}`}`);
process.exit(ev.verdict === 'ACCEPTED' ? 0 : ev.verdict === 'REJECTED' ? 1 : 2);
