import { run } from '../adapters/exec.ts';
import { matchesAny } from '../core/glob.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx } from './context.ts';

/** Службовий каталог виконавця (мапінг, запити на чужі зміни) не належить жодній одиниці, але й порушенням не є. */
// Журнал метрик виконавець веде за глобальним правилом сесії Claude; це телеметрія, а не код одиниці.
export const ALWAYS_ALLOWED: readonly string[] = ['.factory/**', '**/.deptrac.cache', '**/.phpunit.result.cache', '**/.phpunit.cache/**', '**/.php-cs-fixer.cache', '**/.eslintcache', 'docs/tasks/*.agent-metrics.tsv'];

const norm = (f: string): string => f.replace(/^\.\//, '');

/** Чисто: змінені файли мають лежати в `owns` одиниці. Зміна поза межами = порушення власності. */
export function checkOwnership(changed: readonly string[], owns: readonly string[], unitId: string): string[] {
  const allowed = [...owns, ...ALWAYS_ALLOWED];
  return [...new Set(changed.map(norm))].sort().filter((f) => !matchesAny(f, allowed)).map((f) => `${f}: поза owns одиниці ${unitId}`);
}

/** Зміни відносно бази: закомічені, незакомічені й нові файли. Лише читання git. */
export async function changedFilesFromGit(dir: string, baseRef: string): Promise<string[]> {
  const files = new Set<string>();
  for (const args of [['diff', '--name-only', `${baseRef}...HEAD`], ['diff', '--name-only', 'HEAD'], ['ls-files', '--others', '--exclude-standard']]) {
    const r = await run('git', args, dir, 60_000);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: код ${r.code}: ${r.out.trim().slice(-200)}`);
    for (const l of r.out.split('\n')) if (l.trim() !== '') files.add(l.trim());
  }
  return [...files];
}

type Raw = { gate: string; status: 'PASS' | 'FAIL' | 'NEVER_RAN'; sha: string; evidence: string[] };

export function buildGO(): Gate<GateCtx> {
  return {
    id: 'GO',
    async run(ctx, sha): Promise<Raw> {
      const v2 = ctx.v2;
      if (v2 === undefined) return { gate: 'GO', status: 'NEVER_RAN', sha, evidence: ['одиниця для воріт власності не задана'] };
      if (v2.changedFiles === undefined && v2.baseRef === undefined) return { gate: 'GO', status: 'NEVER_RAN', sha, evidence: ['немає ні списку змін, ні бази для git diff'] };
      const changed = v2.changedFiles !== undefined ? await v2.changedFiles() : await changedFilesFromGit(ctx.candidateDir, v2.baseRef!);
      const bad = checkOwnership(changed, v2.unit.owns, v2.unit.id);
      if (bad.length > 0) return { gate: 'GO', status: 'FAIL', sha, evidence: [...bad.slice(0, 8), ...(bad.length > 8 ? [`…ще ${bad.length - 8}`] : []), 'зміну чужого файлу описують у .factory/requests/<одиниця>.md'] };
      return { gate: 'GO', status: 'PASS', sha, evidence: [`змінених файлів ${changed.length}, усі в owns одиниці ${v2.unit.id}`] };
    },
  };
}
