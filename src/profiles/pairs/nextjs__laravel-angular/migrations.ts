import type { Generator, GeneratedFile } from '../../../core/generator.ts';
import { cmp, phpFile } from './emit.ts';

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1).replace(/\.sql$/, '');

/**
 * Порядок міграцій Laravel задається префіксом імені, тож префікс сталий і залежить лише від номера в порядку файлів оригіналу:
 * час запуску в імені зробив би два прогони різними.
 */
export const migrationPhpName = (i: number, name: string): string => `2026_01_01_${String(i + 1).padStart(6, '0')}_${name}.php`;

export const sqlTarget = (src: string): string => `api/database/sql/${base(src)}.sql`;

export const migrations: Generator = {
  id: 'migrations',
  kinds: ['migration'],
  async generate(inv, _srcRoot, ctx) {
    const src = inv.files.filter((f) => f.kind === 'migration').map((f) => f.path).sort(cmp);
    const out: GeneratedFile[] = [];
    for (const [i, p] of src.entries()) {
      const name = base(p);
      out.push({ path: sqlTarget(p), content: await ctx.readText(p), from: [p] });
      out.push({
        path: `api/database/migrations/${migrationPhpName(i, name)}`,
        from: [p],
        content: phpFile(`use Illuminate\\Database\\Migrations\\Migration;\nuse Illuminate\\Support\\Facades\\DB;\n\nreturn new class extends Migration\n{\n    public function up(): void\n    {\n        DB::unprepared((string) file_get_contents(database_path('sql/${name}.sql')));\n    }\n};`),
      });
    }
    return out;
  },
};
