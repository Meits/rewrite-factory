import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LARAVEL_ANGULAR } from '../profiles/laravel-angular.ts';
import { profileByName } from './compose.ts';
import { ChainedLog } from '../adapters/chain-log.ts';
import { ExportRefused, runExport } from './export.ts';

const USAGE = 'використання: export <runDir> --to <абсолютна тека> [--sha <gitSha>] [--skip-build] [--profile <name>]';

export async function main(argv: readonly string[]): Promise<number> {
  let runDir: string | undefined; let to: string | undefined; let sha: string | undefined; let profileName: string | undefined; let skipBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--to') to = argv[++i];
    else if (a === '--sha') sha = argv[++i];
    else if (a === '--profile') profileName = argv[++i];
    else if (a === '--skip-build') skipBuild = true;
    else if (!a.startsWith('--') && runDir === undefined) runDir = a;
    else { console.log(`невідомий аргумент ${a}\n${USAGE}`); return 2; }
  }
  if (runDir === undefined || to === undefined) { console.log(USAGE); return 2; }
  try {
    const dir = resolve(runDir);
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as { profile?: string };
    const profile = profileByName(profileName ?? manifest.profile ?? LARAVEL_ANGULAR.name);
    const r = await runExport({ runDir: dir, to, profile, skipBuild, ...(sha === undefined ? {} : { gitSha: sha }) });
    console.log(`${r.ok ? 'ЕКСПОРТ ЗЕЛЕНИЙ' : 'ЕКСПОРТ З ПРОВАЛАМИ'}: ${r.files} файлів, коміт ${r.gitSha}, ${r.dir}\nзвіт: ${r.reportPath}`);
    for (const f of r.failures) console.log(`  - ${f}`);
    // Прибирання шукає теку експорту за цією подією; стадія драйвера пише таку саму.
    if (r.ok) await new ChainedLog(join(dir, 'store', 'events.jsonl')).append({ runId: (manifest as { id?: string }).id ?? 'export', type: 'exported', data: { dir: r.dir, sha: r.gitSha, files: r.files, reportPath: r.reportPath } });
    return r.ok ? 0 : 1;
  } catch (e) {
    console.log(`${e instanceof ExportRefused ? 'відмова' : 'помилка'}: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
