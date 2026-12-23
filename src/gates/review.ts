import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from '../adapters/exec.ts';
import type { Gate } from '../core/pipeline.ts';
import type { GateCtx } from './context.ts';
import type { Reviewer } from '../ports/reviewer.ts';

const ALLOWED_EXE = new Set(['node']);

/** G9 (4.4): контрприклад зараховується лише якщо контролер сам відтворив його на тому ж SHA. Невідтворений = ігнор, не відмова. */
export function g9Review(reviewer: Reviewer): Gate<GateCtx> {
  return {
    id: 'G9',
    async run(ctx, sha) {
      const built = ctx.state.builtDir;
      if (built === undefined) throw new Error('збірки немає');
      const found = await reviewer.review({ sha, candidateDir: ctx.candidateDir, builtDir: built });
      const reproduced: string[] = []; const ignored: string[] = [];
      for (const c of found) {
        const [exe, ...args] = c.command;
        if (exe === undefined || !ALLOWED_EXE.has(exe)) { ignored.push(`${c.claim}: команда поза дозволеним переліком`); continue; }
        const r = await run(exe, args, built, 30000);
        if (r.code !== 0 && !r.timedOut) reproduced.push(`${c.claim}: відтворено (код ${r.code})`);
        else ignored.push(`${c.claim}: не відтворено`);
      }
      if (reproduced.length > 0) return { gate: 'G9', status: 'FAIL', sha, evidence: reproduced };
      return { gate: 'G9', status: 'PASS', sha, evidence: [`контрприкладів запропоновано ${found.length}, відтворено 0${ignored.length ? '; ' + ignored.join('; ') : ''}`] };
    },
  };
}

/** G10: реліз лише з дозволом людини на цей SHA (5.3). Немає дозволу чи інший SHA = NEVER_RAN (WAIT_FOR_HUMAN). */
export const g10Permit: Gate<GateCtx> = {
  id: 'G10',
  async run(ctx, sha) {
    let permit: { sha?: string; approvedBy?: string };
    try { permit = JSON.parse(await readFile(join(ctx.control.dir, 'permit.json'), 'utf8')); } catch { return { gate: 'G10', status: 'NEVER_RAN', sha, evidence: ['WAIT_FOR_HUMAN: дозволу немає'] }; }
    if (permit.sha !== sha) return { gate: 'G10', status: 'NEVER_RAN', sha, evidence: ['WAIT_FOR_HUMAN: дозвіл виданий на інший SHA'] };
    return { gate: 'G10', status: 'PASS', sha, evidence: [`дозвіл на SHA від ${permit.approvedBy ?? '?'}`] };
  },
};
