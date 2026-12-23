import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { run, freePort } from './exec.ts';
import type { DatabaseProvider, ProvisionedDatabase } from '../ports/database.ts';
import type { DatabaseSpec } from '../gates/context.ts';
import { pgAdmin } from './pg-snapshot.ts';

const DB = 'app'; const USER = 'app'; const DEFAULT_IMAGE = 'postgres:17';

/** Шлях до docker шукається через `which`: процеси фабрики стартують без оболонки і PATH може бути урізаний. */
function dockerBin(): string {
  return execFileSync('/usr/bin/which', ['docker'], { encoding: 'utf8' }).trim();
}

/** Свіжий контейнер postgres на вільному порту з відновленим дампом. Контейнер має префікс rf-eval-, dispose зупиняє лише його. */
export function dockerPostgres(readyTimeoutMs = 60_000): DatabaseProvider {
  return {
    async provision(spec: DatabaseSpec): Promise<ProvisionedDatabase> {
      const docker = dockerBin();
      const name = `rf-eval-${randomBytes(4).toString('hex')}`;
      const password = randomBytes(8).toString('hex');
      const port = await freePort();
      const image = spec.image ?? DEFAULT_IMAGE;
      let created = false;
      const dispose = async (): Promise<void> => { if (created) { created = false; await run(docker, ['rm', '-f', '-v', name], '.', 60_000); } };
      try {
        const r = await run(docker, ['run', '-d', '--name', name, '-e', `POSTGRES_PASSWORD=${password}`, '-e', `POSTGRES_USER=${USER}`, '-e', `POSTGRES_DB=${DB}`,
          '-p', `127.0.0.1:${port}:5432`, image], '.', 120_000);
        if (r.code !== 0) throw new Error(`docker run: ${r.out.trim().slice(-300)}`);
        created = true;
        const t0 = Date.now();
        for (;;) {
          const p = await run(docker, ['exec', name, 'pg_isready', '-U', USER, '-d', DB, '-h', '127.0.0.1'], '.', 10_000);
          if (p.code === 0) break;
          if (Date.now() - t0 > readyTimeoutMs) throw new Error(`postgres не готовий за ${readyTimeoutMs} мс`);
          await new Promise((res) => setTimeout(res, 500));
        }
        const cp = await run(docker, ['cp', spec.dumpPath, `${name}:/tmp/restore.dump`], '.', 60_000);
        if (cp.code !== 0) throw new Error(`docker cp: ${cp.out.trim().slice(-300)}`);
        const rs = await run(docker, ['exec', name, 'pg_restore', '-U', USER, '-d', DB, '--no-owner', '--no-privileges', '/tmp/restore.dump'], '.', 300_000);
        if (rs.code !== 0) throw new Error(`pg_restore: код ${rs.code}: ${rs.out.trim().slice(-300)}`);
        for (const [i, f] of (spec.seedSql ?? []).entries()) {
          const c = await run(docker, ['cp', f, `${name}:/tmp/seed-${i}.sql`], '.', 60_000);
          if (c.code !== 0) throw new Error(`docker cp seed: ${c.out.trim().slice(-300)}`);
          const q = await run(docker, ['exec', name, 'psql', '-U', USER, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-f', `/tmp/seed-${i}.sql`], '.', 120_000);
          if (q.code !== 0) throw new Error(`seed ${f}: код ${q.code}: ${q.out.trim().slice(-300)}`);
        }
      } catch (e) { await dispose(); throw e; }
      const n = spec.envForComponents;
      return { admin: pgAdmin({ container: name, user: USER, docker, workDb: DB, templateDb: 'rf_g4w_tpl', ownedContainer: true }), env: { [n.host]: '127.0.0.1', [n.port]: String(port), [n.database]: DB, [n.user]: USER, [n.password]: password }, dispose };
    },
  };
}
