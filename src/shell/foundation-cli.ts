import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { validateManifest } from '../core/manifest.ts';
import { runFoundationStage } from './foundation-stage.ts';

const [manifestPath] = process.argv.slice(2);
const flag = (f: string): string | undefined => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
const controlV2 = flag('--control-v2'); const outDir = flag('--out'); const target = flag('--target');
const dry = process.argv.includes('--dry-run');

if (manifestPath === undefined || manifestPath.startsWith('--') || controlV2 === undefined || outDir === undefined || (dry && target !== undefined) || (!dry && target === undefined)) {
  console.log('використання: foundation-cli.ts <live>/manifest.json --control-v2 <тека T1> --out <тека> (--dry-run | --target <тека кандидата>)');
  process.exit(2);
}
const v = validateManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
const r = await runFoundationStage({ runDir: dirname(resolve(manifestPath)), manifest: v.value, controlV2, outDir, ...(target === undefined ? {} : { target }) });
console.log(r.summary);
console.log(r.gdLine);
for (const c of r.conflicts.slice(0, 20)) console.log(`  [${c.kind}] ${c.generator ?? ''} ${c.source ?? c.path ?? ''}: ${c.message}`);
process.exit(r.gd.status === 'PASS' ? 0 : 1);
