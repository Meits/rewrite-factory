import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { maskSecrets } from '../core/secrets.ts';
import { parseStreamUsage } from '../core/stream-json.ts';
import { buildWorkerSettings, type GuardConfig, type SandboxExtras } from '../core/write-guard.ts';
import type { AgentRequest, AgentResult, CodeAgent } from '../ports/code-agent.ts';

/** Живі групи процесів агентів (pid лідера = pgid): драйвер гасить їх усі на SIGTERM, щоб не лишати сиріт, що палять токени. */
const LIVE_GROUPS = new Set<number>();

function killGroup(pid: number): void {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* група вже завершилась */ }
}

/** Гасить усі живі групи агентів; повертає скільком надіслано сигнал. */
export function killAllAgents(): number {
  const pids = [...LIVE_GROUPS];
  for (const pid of pids) killGroup(pid);
  LIVE_GROUPS.clear();
  return pids.length;
}

export const liveAgentGroups = (): readonly number[] => [...LIVE_GROUPS];

export interface ClaudeCliOptions {
  readonly claudeBin?: string;
  readonly model?: string;
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly guard: GuardConfig;
  readonly stateDir: string;           // settings, guard.json, аудит, трасі (поза Target)
  readonly secrets?: readonly string[];
  readonly nodeBin?: string;
  readonly hookScript: string;
  readonly sandbox?: SandboxExtras;
}

/**
 * Виконавець = `claude -p` на підписці (ANTHROPIC_API_KEY вилучено зі середовища). Прапори перевірено `claude --help`:
 * -p, --output-format stream-json, --verbose, --no-session-persistence, --permission-mode, --allowedTools, --disallowedTools, --settings, --model.
 * --max-turns у цій збірці немає: ліміт = таймаут і kill.
 */
export class ClaudeCliAgent implements CodeAgent {
  readonly #o: ClaudeCliOptions;
  constructor(o: ClaudeCliOptions) { this.#o = o; }

  async run(req: AgentRequest): Promise<AgentResult> {
    const o = this.#o;
    await mkdir(o.stateDir, { recursive: true });
    const guardPath = join(o.stateDir, 'guard.json');
    const settingsPath = join(o.stateDir, 'settings.json');
    const transcriptPath = join(o.stateDir, `transcript-${Date.now()}.jsonl`);
    await writeFile(guardPath, JSON.stringify({ ...o.guard, auditLog: join(o.stateDir, 'guard-audit.jsonl') }));
    await writeFile(settingsPath, JSON.stringify(buildWorkerSettings(o.nodeBin ?? process.execPath, o.hookScript, o.guard, o.sandbox)));
    const args = ['-p', req.prompt, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--permission-mode', 'acceptEdits',
      '--allowedTools', ...o.allowedTools, '--disallowedTools', ...o.disallowedTools, '--settings', settingsPath];
    if (o.model) args.push('--model', o.model);
    const env = { ...process.env, RF_GUARD_CONFIG: guardPath } as NodeJS.ProcessEnv;
    delete env.ANTHROPIC_API_KEY;
    return new Promise((resolve) => {
      // Окрема група процесів: `kill(-pid)` забирає і дочірні процеси claude (тести, збірки), а не лише лідера.
      const p = spawn(o.claudeBin ?? 'claude', args, { cwd: req.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const pid = p.pid;
      if (pid !== undefined) LIVE_GROUPS.add(pid);
      let out = ''; let timedOut = false;
      const t = setTimeout(() => { timedOut = true; if (pid !== undefined) killGroup(pid); else p.kill('SIGKILL'); }, req.timeoutMs);
      p.stdout.on('data', (d) => { out += d; req.onActivity?.(); }); p.stderr.on('data', (d) => { out += d; req.onActivity?.(); });
      p.on('close', async (code) => {
        clearTimeout(t);
        if (pid !== undefined) { killGroup(pid); LIVE_GROUPS.delete(pid); } // лідер вийшов, але нащадки могли лишитись
        await mkdir(dirname(transcriptPath), { recursive: true });
        await writeFile(transcriptPath, maskSecrets(out, o.secrets ?? []));
        const u = parseStreamUsage(out);
        resolve({ exitCode: code, timedOut, transcriptPath, usage: u });
      });
    });
  }
}
