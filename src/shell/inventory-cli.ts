import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { validateManifest } from '../core/manifest.ts';
import { validateSeeds } from '../core/inventory.ts';
import { runInventoryStage } from './inventory-stage.ts';

const [manifestPath] = process.argv.slice(2);
const flag = (f: string): string | undefined => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : undefined; };
const seedsPath = flag('--seeds'); const outDir = flag('--out');

if (manifestPath === undefined || manifestPath.startsWith('--') || seedsPath === undefined || outDir === undefined) {
  console.log('використання: inventory-cli.ts <live>/manifest.json --seeds <contexts-seeds.json> --out <тека>');
  process.exit(2);
}
const v = validateManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
if (!v.ok) { console.log('manifest помилки:\n- ' + v.errors.join('\n- ')); process.exit(1); }
const r = await runInventoryStage({ runDir: dirname(resolve(manifestPath)), manifest: v.value, seeds: validateSeeds(JSON.parse(await readFile(seedsPath, 'utf8'))), outDir });
console.log(r.summary);
console.log(r.controlUnchanged ? 'control hash unchanged' : 'control hash CHANGED');
process.exit(r.controlUnchanged ? 0 : 1);
