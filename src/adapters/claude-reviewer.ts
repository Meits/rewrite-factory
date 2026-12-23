import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import { parseStreamUsage } from '../core/stream-json.ts';
import { buildReviewerPrompt } from '../shell/prompts.ts';
import type { Counterexample, Reviewer } from '../ports/reviewer.ts';

export interface ReviewContext { readonly diffSummary: string; readonly gateEvidence: readonly string[]; /** Файли обсягу рев'ю; без поля перевіряється весь кандидат. */ readonly scopeFiles?: readonly string[] }

export interface ClaudeReviewerOptions {
  readonly root: string;
  readonly claudeBin?: string;
  /** Аргументи перед прапорами claude: для тестів, де claudeBin = node, а перший аргумент = скрипт. */
  readonly claudeBinArgs?: readonly string[];
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly context?: (sha: string) => Promise<ReviewContext>;
}

interface RawFinding { claim?: unknown; file?: unknown; line?: unknown; quote?: unknown; rg?: unknown }

// Код виходу 3 = рядок і цитата підтверджені; помилка читання чи шаблону = не підтверджено.
const CHECK_SCRIPT = `
const fs = require('fs');
const [file, lineNo, quote, pattern] = process.argv.slice(1);
try {
  const line = fs.readFileSync(file, 'utf8').split('\\n')[Number(lineNo) - 1];
  let ok = line !== undefined && line.includes(quote);
  if (ok && pattern) { try { ok = new RegExp(pattern).test(line); } catch { /* шаблон rg не завжди валідний у JS: тоді лише цитата */ } }
  process.exit(ok ? 3 : 0);
} catch { process.exit(0); }
`;

function stripFence(text: string): string {
  const m = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text.trim());
  return m?.[1] ?? text.trim();
}

/** Невалідний чи порожній вивід кидає помилку (G9 це не PASS). Знахідки без перевірних file:line відкидаються. */
export function parseVerdict(text: string, candidateDir: string, scopeFiles?: readonly string[]): readonly Counterexample[] {
  let v: unknown;
  try { v = JSON.parse(stripFence(text)); } catch { throw new Error('рецензент: відповідь не є JSON'); }
  if (typeof v !== 'object' || v === null) throw new Error('рецензент: вердикт не обʼєкт');
  const o = v as { verdict?: unknown; findings?: unknown };
  if (o.verdict !== 'PASS' && o.verdict !== 'FAIL') throw new Error('рецензент: немає verdict PASS|FAIL');
  if (!Array.isArray(o.findings)) throw new Error('рецензент: немає масиву findings');
  const out: Counterexample[] = []; let outOfScope = 0;
  const inScope = scopeFiles === undefined ? undefined : new Set(scopeFiles);
  for (const f of o.findings as RawFinding[]) {
    if (typeof f !== 'object' || f === null) continue;
    if (typeof f.file !== 'string' || f.file === '' || typeof f.quote !== 'string' || f.quote.length < 3 || typeof f.claim !== 'string') continue;
    if (typeof f.line !== 'number' || !Number.isInteger(f.line) || f.line < 1) continue;
    const abs = resolve(candidateDir, f.file);
    const rel = relative(candidateDir, abs);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (inScope !== undefined && !inScope.has(rel)) { outOfScope++; continue; }
    const pattern = typeof f.rg === 'string' ? f.rg : '';
    out.push({ claim: `${f.claim} [${rel}:${f.line}]`, command: ['node', '-e', CHECK_SCRIPT, abs, String(f.line), f.quote, pattern] });
  }
  if (o.verdict === 'FAIL' && out.length === 0 && outOfScope > 0) return [];
  if (o.verdict === 'FAIL' && out.length === 0) throw new Error('рецензент: verdict FAIL, але жодна знахідка не перевірна (file:line + цитата)');
  return out;
}

/** G9: `claude -p` на підписці, свіжа сесія, лише читання. Модель пропонує, контролер відтворює. */
export class ClaudeReviewer implements Reviewer {
  readonly #o: ClaudeReviewerOptions;
  constructor(o: ClaudeReviewerOptions) { this.#o = o; }

  async review(input: { readonly sha: string; readonly candidateDir: string; readonly builtDir: string }): Promise<readonly Counterexample[]> {
    const o = this.#o;
    const ctx = o.context ? await o.context(input.sha) : { diffSummary: 'не надано: переглянь код кандидата', gateEvidence: [] };
    if (ctx.scopeFiles?.length === 0) return [];
    const prompt = await buildReviewerPrompt(o.root, { sha: input.sha, ...ctx });
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--model', o.model ?? 'claude-opus-5-5',
      '--allowedTools', 'Read', 'Glob', 'Grep', '--disallowedTools', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'];
    const env = { ...process.env } as NodeJS.ProcessEnv;
    delete env.ANTHROPIC_API_KEY;
    const { out, code, timedOut } = await new Promise<{ out: string; code: number | null; timedOut: boolean }>((resolveRun) => {
      const p = spawn(o.claudeBin ?? 'claude', [...(o.claudeBinArgs ?? []), ...args], { cwd: input.candidateDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = ''; let to = false;
      const t = setTimeout(() => { to = true; p.kill('SIGKILL'); }, o.timeoutMs ?? 600_000);
      p.stdout.on('data', (d) => (buf += d)); p.stderr.on('data', (d) => (buf += d));
      p.on('error', (e) => { clearTimeout(t); resolveRun({ out: String(e), code: -1, timedOut: to }); });
      p.on('close', (c) => { clearTimeout(t); resolveRun({ out: buf, code: c, timedOut: to }); });
    });
    if (timedOut) throw new Error('рецензент: таймаут');
    const u = parseStreamUsage(out);
    if (code !== 0 || u.isError) throw new Error(`рецензент: збій (код ${code})`);
    if (u.resultText.trim() === '') throw new Error('рецензент: порожня відповідь');
    return parseVerdict(u.resultText, input.candidateDir, ctx.scopeFiles);
  }
}
