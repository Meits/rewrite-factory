import { isAbsolute, resolve } from 'node:path';
import { startServer, type RunningServer } from '../adapters/exec.ts';
import { startStack } from '../adapters/stack-runner.ts';
import { localReferenceUrl } from '../core/manifest.ts';
import type { GateCtx } from './context.ts';

/**
 * Піднімає ціль із зібраного дерева і віддає baseUrl. Одно-компонентний профіль: node-сервер за startArgs.
 * `apiFrom === 'reference'`: стартує лише web (компоненти з іменем api пропускаються), `{url:api}` = еталон з маніфесту, БД не піднімається.
 * З components: БД → компоненти зі start по порядку; stop() прибирає процеси, потім БД, навіть якщо підйом провалився.
 */
export async function startTarget(ctx: GateCtx, timeoutMs = 10000): Promise<RunningServer> {
  const built = ctx.state.builtDir;
  if (built === undefined) throw new Error('збірки немає (G2 не виконано)');
  const { components, database } = ctx.profile;
  if (components === undefined) return startServer(ctx.profile.startArgs ?? [], built, timeoutMs);
  if (ctx.apiFrom === 'reference') {
    const refUrl = localReferenceUrl(ctx.control.manifest);
    const stack = await startStack(built, components.filter((c) => c.name !== 'api'), {}, undefined, { api: refUrl });
    return { baseUrl: stack.baseUrl, stop: stack.stop };
  }
  let dispose: (() => Promise<void>) | undefined;
  let dbAdmin: RunningServer['dbAdmin'];
  let dbEnv: Record<string, string> = {};
  try {
    if (database !== undefined) {
      if (ctx.databaseProvider === undefined) throw new Error('профіль описує базу, а провайдера бази немає');
      const dumpPath = isAbsolute(database.dumpPath) ? database.dumpPath : resolve(ctx.control.dir, database.dumpPath);
      const seedSql = (database.seedSql ?? []).map((f) => (isAbsolute(f) ? f : resolve(ctx.control.dir, f)));
      const db = await ctx.databaseProvider.provision({ ...database, dumpPath, seedSql });
      dispose = db.dispose; dbEnv = db.env; dbAdmin = db.admin;
    }
    const stack = await startStack(built, components, dbEnv);
    return { baseUrl: stack.baseUrl, ...(dbAdmin === undefined ? {} : { dbAdmin }), stop: async () => { try { await stack.stop(); } finally { await dispose?.(); } } };
  } catch (e) { await dispose?.(); throw e; }
}

/** Одна ціль на оцінку для знімків: піднімається при першому зверненні, далі переюзується, зупиняється в releaseTarget. */
export async function acquireTarget(ctx: GateCtx): Promise<RunningServer> {
  return ctx.state.target ??= await startTarget(ctx);
}

export async function releaseTarget(ctx: GateCtx): Promise<void> {
  const t = ctx.state.target;
  delete ctx.state.target;
  if (t !== undefined) await t.stop();
}
