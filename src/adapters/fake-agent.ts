import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TargetProfile } from '../gates/context.ts';
import type { AgentRequest, AgentResult, CodeAgent } from '../ports/code-agent.ts';

/** Профіль без збірки: лише для прогону драйвера на фікстурах, де ворота зводяться до власності й мапінгу. */
export const FAKE_PROFILE: TargetProfile = {
  name: 'fake', provenance: { requiredGlobs: [], forbiddenGlobs: [], maxBase64Run: 400, maxLineOverlap: 0.8 },
  protectedGlobs: [], structureRules: [], dependencyDirs: [],
};

export interface FakeTask { readonly unitId: string; readonly owns: readonly string[]; readonly sources: readonly string[] }

/**
 * Агент-імітація: у межах `owns` пише один файл і мапінг `.factory/mapping/<одиниця>.json`, де кожне джерело веде на цей файл.
 * Завдання приходить у промпті як JSON, тож реальний Claude не викликається.
 */
export class FakeAgent implements CodeAgent {
  readonly calls: FakeTask[] = [];
  async run(req: AgentRequest): Promise<AgentResult> {
    const task = JSON.parse(req.prompt) as FakeTask;
    this.calls.push(task);
    req.onActivity?.();
    const base = task.owns.find((o) => o.endsWith('/**'))?.slice(0, -3);
    if (base !== undefined) {
      const file = `${base}/impl.txt`;
      await mkdir(dirname(join(req.cwd, file)), { recursive: true });
      await writeFile(join(req.cwd, file), `реалізація ${task.unitId}\n`);
      const map = Object.fromEntries(task.sources.map((s) => [s, [file]]));
      await mkdir(join(req.cwd, '.factory', 'mapping'), { recursive: true });
      await writeFile(join(req.cwd, '.factory', 'mapping', `${task.unitId}.json`), JSON.stringify(map, null, 2));
    }
    return { exitCode: 0, timedOut: false, transcriptPath: '/nonexistent', usage: { costUsd: null, turns: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, durationMs: null } };
  }
}
