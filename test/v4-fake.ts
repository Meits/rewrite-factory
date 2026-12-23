import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunManifest } from '../src/core/manifest.ts';
import type { CatalogV2, Unit } from '../src/core/units.ts';
import type { GateResult, Verdict } from '../src/core/verdict.ts';
import type { DriverV2Deps, DriverV2Input } from '../src/shell/driver-v2.ts';
import type { AgentResult } from '../src/ports/code-agent.ts';
import type { RebaseResult, Workspace, WorkspacePort } from '../src/ports/workspace.ts';

export const MIN = 60_000;
export const manifest: RunManifest = { id: 'r4', sources: [{ role: 'mono', path: '/x' }], target: { description: 'd', stack: 's', roles: ['a'] },
  reference: { baseUrl: 'http://localhost:1' }, data: { kind: 'synthetic', note: '' }, budget: { maxAttempts: 1000, maxMs: 1000 * 3_600_000 }, visibleViewports: [1440] };
const okResult: AgentResult = { exitCode: 0, timedOut: false, transcriptPath: '/nonexistent', usage: { costUsd: null, turns: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, durationMs: null } };

export const routeU = (n: string): Unit => ({ id: `route:${n}`, kind: 'route', routeId: n, route: `/${n}`, primaryRole: 'a', roles: [], states: [], contexts: [], owns: [`web/${n}/**`], dependsOn: ['foundation'] });
export const catalogOf = (units: Unit[]): CatalogV2 => ({ version: 2, units: [{ id: 'foundation', kind: 'foundation', owns: [], dependsOn: [] }, ...units, { id: 'integration', kind: 'integration', dependsOn: units.map((u) => u.id) }] });

export const pass = (gate: string, evidence: string[] = ['ok'], advisory = false): GateResult => ({ gate, status: 'PASS', sha: '', evidence, ...(advisory ? { advisory: true as const } : {}) });
export const fail = (gate: string, evidence: string[], advisory = false): GateResult => ({ gate, status: 'FAIL', sha: '', evidence, ...(advisory ? { advisory: true as const } : {}) });

export interface FakeOpts {
  /** Фейковий годинник у мс; агент зсуває його на sessionMs. */
  clock?: { t: number };
  sessionMs?: number;
  /** Результати воріт за одиницею й номером оцінки; останній елемент повторюється. Немає запису = усе PASS. */
  results?: Record<string, GateResult[][]>;
  /** Вміст `.factory/requests/<slug>.md` у копії одиниці. */
  requests?: Record<string, string>;
  forecast?: () => string | null;
  /** Одиниці, які порт вважає вже злитими в main. */
  merged?: string[];
  /** Підміна rebase (наприклад, конфлікт). */
  rebase?: (ws: Workspace) => RebaseResult;
}

const slug = (s: string): string => s.replace(/[^\w.-]/g, '_');

/** Усе в пам'яті, крім справжніх тек копій (для файла запитів): оцінка за таблицею результатів. */
export function makeFake(runDir: string, o: FakeOpts = {}) {
  const clock = o.clock ?? { t: Date.parse('2026-12-22T10:00:00Z') };
  const agents: { unit: string; model: string; timeoutMs: number; prompt: string; at: number }[] = [];
  const evals: string[] = [];
  const idx: Record<string, number> = {};
  const workspace: WorkspacePort = {
    init: async () => ({ mainRef: 'm0' }), mainRef: async () => 'm0',
    open: async (id) => {
      const dir = join(runDir, 'ws', slug(id));
      await mkdir(join(dir, '.factory', 'requests'), { recursive: true });
      if (o.requests?.[id] !== undefined) await writeFile(join(dir, '.factory', 'requests', `${slug(id)}.md`), o.requests[id]!);
      return { unitId: id, dir, baseRef: 'b', changedFiles: async () => ['x'], diff: async () => '', commit: async () => 'h', checkpoint: async () => 'c' } satisfies Workspace;
    },
    rebase: async (ws) => o.rebase?.(ws) ?? { ok: true, head: ws.baseRef },
    merge: async () => ({ ok: true, head: 'm1' }),
    isMerged: async (id) => o.merged?.includes(id) ?? false,
  };
  const deps: DriverV2Deps = {
    workspace,
    agentFor: (model, dir) => ({ run: async (req) => {
      agents.push({ unit: /unit=(\S+)/.exec(req.prompt)?.[1] ?? dir, model, timeoutMs: req.timeoutMs ?? 0, prompt: req.prompt, at: clock.t });
      clock.t += o.sessionMs ?? 0;
      return okResult;
    } }),
    promptFor: async (t) => `unit=${t.unitId}\nfeedback=${t.feedback ?? ''}\ndebt=${(t.debt ?? []).join('|')}`,
    evaluate: async (id) => {
      evals.push(id);
      const table = o.results?.[id]; const i = (idx[id] ??= 0); idx[id] = i + 1;
      const rows = table === undefined ? [[pass('G2')]] : table;
      const sha = `s-${id}-${i}`;
      const results = (rows[Math.min(i, rows.length - 1)] ?? []).map((r) => ({ ...r, sha }));
      const verdict: Verdict = results.some((r) => r.advisory !== true && r.status === 'FAIL') ? 'REJECTED' : results.some((r) => r.status === 'ERROR') ? 'INFRA_ERROR' : 'ACCEPTED';
      return { verdict, sha, controlTampered: false, results };
    },
    matrix: async () => { throw new Error('MATRIX у v4 не викликається'); },
    fastCheck: async () => ({ ok: true, evidence: [] }),
    ...(o.forecast === undefined ? {} : { forecast: async () => o.forecast!() }),
    isApproved: async () => true,
    now: () => clock.t,
    sleep: async () => undefined,
  };
  return { deps, agents, evals, clock };
}

export const v4Input = (runDir: string, catalog: CatalogV2, over: Partial<DriverV2Input> = {}): DriverV2Input =>
  ({ runDir, manifest, catalog, v4: true, preCheck: false, transientPauseMs: 0, heartbeatMs: 3_600_000, pools: { agents: 1, evals: 1 }, ...over });
