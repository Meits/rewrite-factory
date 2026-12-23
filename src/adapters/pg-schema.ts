import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.ts';

export interface SqlFile { readonly name: string; readonly sql: string }

/** Знімає `pg_dump --schema-only` після застосування файлів по черзі, кожен в окремій транзакції (так їх виконують і migrate.mjs оригіналу, і Laravel). */
export type SchemaSnapshotter = (files: readonly SqlFile[]) => Promise<string>;

const IMAGE = 'postgres:17';

/** `run` з exec.ts лишає хвіст виводу в 4000 символів, а дамп схеми набагато більший. */
function dumpAll(bin: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 256 * 1024 * 1024, timeout: 300_000 }, (e, out, err) => (e === null ? resolve(out) : reject(new Error(`pg_dump: ${err.trim().slice(-400) || e.message}`))));
  });
}

/**
 * Один тимчасовий контейнер із префіксом rf-schema-; на кожен знімок окрема порожня БД. Порт назовні не публікується.
 * Контейнер видаляється в finally; чужі контейнери не чіпаються, бо ім'я випадкове й власне.
 */
export function dockerSchemaSnapshotter(): { snapshot: SchemaSnapshotter; close(): Promise<void> } {
  const docker = execFileSync('/usr/bin/which', ['docker'], { encoding: 'utf8' }).trim();
  const name = `rf-schema-${randomBytes(4).toString('hex')}`;
  let started = false; let n = 0;
  const sh = async (args: string[], t = 120_000): Promise<string> => {
    const r = await run(docker, args, '.', t);
    if (r.code !== 0) throw new Error(`docker ${args[0]}: код ${r.code}: ${r.out.trim().slice(-400)}`);
    return r.out;
  };
  async function start(): Promise<void> {
    if (started) return;
    await sh(['run', '-d', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_USER=app', IMAGE]);
    started = true;
    const t0 = Date.now();
    for (;;) {
      const r = await run(docker, ['exec', name, 'psql', '-U', 'app', '-d', 'postgres', '-tAc', 'select 1'], '.', 10_000);
      const log = await run(docker, ['logs', name], '.', 10_000);
      // Образ спершу піднімає тимчасовий сервер для initdb і перезапускає його: select 1 проходить ще до перезапуску.
      if (r.code === 0 && r.out.trim() === '1' && /init process complete/.test(log.out)) return;
      if (Date.now() - t0 > 60_000) throw new Error('postgres не готовий за 60 с');
      await new Promise((res) => setTimeout(res, 700));
    }
  }
  return {
    async snapshot(files) {
      await start();
      const db = `s${n++}`;
      await sh(['exec', name, 'psql', '-U', 'app', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `create database ${db}`]);
      const dir = await mkdtemp(join(tmpdir(), 'rf-schema-'));
      const remote = `/tmp/${db}`;
      await sh(['exec', name, 'mkdir', remote]);
      for (const [i, f] of files.entries()) {
        const local = join(dir, `${String(i).padStart(4, '0')}.sql`);
        await writeFile(local, f.sql);
        await sh(['cp', local, `${name}:${remote}/${String(i).padStart(4, '0')}.sql`]);
        const r = await run(docker, ['exec', name, 'psql', '-U', 'app', '-d', db, '-q', '-1', '-v', 'ON_ERROR_STOP=1', '-f', `${remote}/${String(i).padStart(4, '0')}.sql`], '.', 300_000);
        if (r.code !== 0) throw new Error(`${f.name}: ${r.out.trim().slice(-400)}`);
      }
      const dump = await dumpAll(docker, ['exec', name, 'pg_dump', '-U', 'app', '-d', db, '--schema-only', '--no-owner', '--no-privileges']);
      // Обрізаний дамп дав би однаково обрізані знімки з обох боків і хибний PASS.
      if (!dump.includes('PostgreSQL database dump complete')) throw new Error('pg_dump: дамп неповний (немає завершального рядка)');
      // `\restrict <токен>` pg_dump генерує випадково на кожен запуск: з ним два знімки однієї схеми різнилися б побайтно.
      return dump.split('\n').filter((l) => !/^\\(un)?restrict\b/.test(l)).join('\n');
    },
    async close() { if (started) { started = false; await run(docker, ['rm', '-f', '-v', name], '.', 60_000); } },
  };
}
