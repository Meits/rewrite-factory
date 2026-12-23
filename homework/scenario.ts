// Сценарій ДЗ поверх незмінного коду фабрики (src/): freeze / evaluate / plant / agent.
// Запуск з кореня репо: node homework/scenario.ts <команда> ...
import { mkdir, readFile, writeFile, access, mkdtemp, realpath } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFECTS, FIXTURE_PROFILE, makeControl } from '../src/shell/selfcheck.ts';
import { buildGates, GATE_ORDER } from '../src/gates/gates.ts';
import { evaluateCandidate } from '../src/shell/evaluate.ts';
import { startServer } from '../src/adapters/exec.ts';
import { copyTree, hashTree, readTree } from '../src/adapters/fs-tree.ts';
import { ClaudeCliAgent } from '../src/adapters/claude-cli.ts';
import { maskSecrets } from '../src/core/secrets.ts';
import type { Control, GateCtx } from '../src/gates/context.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const HW = join(ROOT, 'homework');
const WORK = join(HW, 'work');
const EVIDENCE = join(HW, 'evidence');
const REFERENCE = join(ROOT, 'fixtures', 'reference');
const CONTROL_DIR = join(WORK, 'control');
const HASH_FILE = join(EVIDENCE, 'control-hash.txt');
const STORE = join(WORK, 'store');
const AGENT_RUN = join(WORK, 'agent-run');

const MODEL = 'claude-sonnet-5-5';
const MAX_ATTEMPTS = 2;
const TIMEOUT_MS = 15 * 60_000;
/** Те, що пише сама збірка: не є вихідником кандидата (аналог .gitignore). */
const BUILD_SKIP = new Set(['node_modules', '.git', 'dist']);
const ALLOWED_CHANGE = 'src/client.js';
/**
 * Без особистих налаштувань, MCP і скілів машини; доступні лише перелічені інструменти.
 * Адаптер не має поля для зайвих прапорів, тому вони йдуть хвостом варіативного --disallowedTools: CLI читає їх як окремі опції.
 */
const ISOLATION_FLAGS = ['--strict-mcp-config', '--setting-sources=', '--disable-slash-commands', '--tools', 'Read,Edit,Write,Glob,Grep,Bash'];

const exists = (p: string) => access(p).then(() => true, () => false);
const die = (code: number, msg: string): never => { console.error(msg); process.exit(code); };
const readJson = async (p: string) => JSON.parse(await readFile(p, 'utf8'));
const withReference = async <T>(fn: (baseUrl: string) => Promise<T>): Promise<T> => {
  await mkdir(WORK, { recursive: true });
  const ref = await startServer([join(ROOT, 'fixtures', 'ref-server.mjs'), REFERENCE], WORK);
  try { return await fn(ref.baseUrl); } finally { await ref.stop(); }
};

async function freeze(): Promise<void> {
  if (await exists(CONTROL_DIR) || await exists(HASH_FILE)) die(3, 'Control уже заморожено: повторний freeze заборонено');
  await mkdir(EVIDENCE, { recursive: true });
  await withReference(async (baseUrl) => { await makeControl(WORK, baseUrl); });
  const line = `${await hashTree(CONTROL_DIR)}  ${new Date().toISOString()}`;
  await writeFile(HASH_FILE, line + '\n');
  console.log(`Control заморожено: ${line}`);
}

const frozenHash = async () => (await readFile(HASH_FILE, 'utf8')).trim().split(/\s+/)[0]!;

/** Читає наявний Control; дата `today` та сама, що в makeControl. */
async function loadControl(): Promise<Control> {
  const j = (n: string) => readJson(join(CONTROL_DIR, n));
  return {
    dir: CONTROL_DIR, manifest: await j('manifest.json'), catalog: await j('catalog.json'), thresholds: await j('thresholds.json'),
    exceptions: await j('exceptions.json'), holdoutViewports: (await j('holdout.json')).viewports, sweep: (await j('sweep.json')) ?? undefined, today: '2026-12-19',
  };
}

async function evaluate(candidate: string, runId: string): Promise<void> {
  const hash = await frozenHash();
  if (await hashTree(CONTROL_DIR) !== hash) die(3, 'Control змінено: хеш не збігається з control-hash.txt');
  const candidateDir = resolve(candidate);
  const scratch = join(WORK, 'scratch', `${runId}-${Date.now()}`);
  await mkdir(scratch, { recursive: true });
  const ev = await withReference(async () => {
    const ctx: GateCtx = { control: await loadControl(), candidateDir, sourceDirs: [REFERENCE], profile: FIXTURE_PROFILE, controlHashBefore: hash, scratchDir: scratch, state: { captures: new Map() } };
    return evaluateCandidate(GATE_ORDER, buildGates(), ctx, STORE, runId);
  });
  const firstFail = ev.results.find((r) => r.status === 'FAIL')?.gate ?? ev.results.find((r) => r.status === 'NEVER_RAN')?.gate ?? null;
  const line = JSON.stringify({ runId, sha: ev.sha, verdict: ev.verdict, firstFail, gates: ev.results.map((r) => ({ gate: r.gate, status: r.status })) });
  await writeFile(join(EVIDENCE, `eval-${runId}.json`), line + '\n');
  console.log(line);
  process.exitCode = ev.verdict === 'ACCEPTED' ? 0 : ev.verdict === 'REJECTED' ? 1 : 2;
}

async function plant(src: string, dst: string, defectId: string): Promise<void> {
  const d = DEFECTS.find((x) => x.id === defectId) ?? die(3, `невідомий дефект: ${defectId}`);
  if (await exists(resolve(dst))) die(3, `каталог уже існує: ${dst}`);
  await copyTree(resolve(src), resolve(dst), BUILD_SKIP);
  const ref = join(CONTROL_DIR, 'visible/ref/orders__default__1440.json');
  const refHeight = await exists(ref) ? (await readJson(ref)).skeleton?.pageHeight ?? 800 : 800;
  await d.patch(resolve(dst), { refHeight });
  console.log(`посіяно ${d.id} (${d.describe}) у ${relative(ROOT, resolve(dst))}`);
}

/** Прибирає з журналу агента машинні шляхи, ідентифікатори сесії та все з init, крім переліку прав. */
function scrubTranscript(raw: string, ws: string): string {
  const paths: [string, string][] = [[ws, '<workspace>'], [ROOT, '<repo>'], [homedir(), '<home>']];
  const clean = (s: string) => paths.reduce((t, [a, b]) => t.split('/private' + a).join(b).split(a).join(b), s);
  const DROP = new Set(['signature', 'session_id', 'uuid', 'request_id']);
  return raw.split('\n').filter((l) => l.trim() !== '').map((l) => {
    let e: Record<string, unknown>;
    try { e = JSON.parse(l); } catch { return clean(l); }
    if (e.type === 'rate_limit_event') return ''; // телеметрія акаунта, не журнал агента
    if (e.type === 'system' && e.subtype === 'init') {
      const keep = ['type', 'subtype', 'cwd', 'model', 'tools', 'mcp_servers', 'permissionMode', 'claude_code_version'];
      e = Object.fromEntries(Object.entries(e).filter(([k]) => keep.includes(k)));
    }
    return clean(JSON.stringify(e, (k, v) => (DROP.has(k) ? undefined : v)));
  }).filter((l) => l !== '').join('\n') + '\n';
}

async function agent(candidate: string, attemptArg: string, feedback?: string): Promise<void> {
  const attempt = Number(attemptArg);
  await mkdir(AGENT_RUN, { recursive: true });
  if (await exists(join(AGENT_RUN, 'STOP'))) die(4, 'STOP: файл homework/work/agent-run/STOP є, спроба агента не стартує');
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_ATTEMPTS) die(4, `ліміт спроб: дозволено 1..${MAX_ATTEMPTS}`);
  const out = join(WORK, `ws-${attempt}`);
  if (await exists(out)) die(4, `спробу ${attempt} вже зроблено: ws-${attempt} існує`);

  // Workspace поза репозиторієм: агент не бачить поряд ні control/, ні store/, ні еталонної цілі, ні чужих CLAUDE.md.
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'rf-ws-'))); // інакше хук бачить /var і /private/var як різні місця
  const cand = resolve(candidate);
  await copyTree(cand, join(ws, 'target'), BUILD_SKIP);
  await copyTree(REFERENCE, join(ws, 'original'));

  const task = (await readFile(join(HW, 'prompts', 'agent-task.md'), 'utf8')).trim();
  const prompt = feedback === undefined ? task : `${task}\n\nПопередню спробу не прийнято: ${feedback}`;
  const cli = new ClaudeCliAgent({
    model: MODEL,
    allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(node:*)'], disallowedTools: ['WebFetch', 'WebSearch', ...ISOLATION_FLAGS],
    guard: { workspace: ws, controlDir: CONTROL_DIR, allowedGlobs: [`target/${ALLOWED_CHANGE}`], deniedGlobs: ['original/**'], secretGlobs: ['**/.env*'] },
    stateDir: join(AGENT_RUN, `state-${attempt}`), hookScript: join(ROOT, 'src', 'shell', 'guard-hook.ts'),
  });
  const started = Date.now();
  const res = await cli.run({ cwd: ws, prompt, timeoutMs: TIMEOUT_MS });
  const durationMs = Date.now() - started;

  await writeFile(join(EVIDENCE, `agent-${attempt}.jsonl`), maskSecrets(scrubTranscript(await readFile(res.transcriptPath, 'utf8'), ws)));
  const audit = await readFile(join(AGENT_RUN, `state-${attempt}`, 'guard-audit.jsonl'), 'utf8').catch(() => '');
  await writeFile(join(EVIDENCE, `agent-${attempt}-guard-audit.jsonl`), audit);

  await copyTree(join(ws, 'target'), join(out, 'target'), BUILD_SKIP);
  await copyTree(join(ws, 'original'), join(out, 'original'));
  const before = await readTree(cand, BUILD_SKIP);
  const after = await readTree(join(out, 'target'), BUILD_SKIP);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort();
  const diff = spawnSync('git', ['diff', '--no-index', '--', relative(WORK, cand), relative(WORK, join(out, 'target'))], { cwd: WORK, encoding: 'utf8' });
  await writeFile(join(EVIDENCE, `agent-${attempt}.diff`), diff.stdout);
  const summary = {
    attempt, model: MODEL, exitCode: res.exitCode, timedOut: res.timedOut, durationMs, usage: res.usage, changed,
    allowedOnly: changed.every((f) => f === ALLOWED_CHANGE), originalUnchanged: await hashTree(join(out, 'original')) === await hashTree(REFERENCE),
  };
  await writeFile(join(EVIDENCE, `agent-${attempt}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary));
  process.exitCode = res.exitCode === 0 && !res.timedOut && changed.length > 0 && summary.allowedOnly && summary.originalUnchanged ? 0 : 1;
}

const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'freeze') await freeze();
else if (cmd === 'evaluate' && a.length === 2) await evaluate(a[0]!, a[1]!);
else if (cmd === 'plant' && a.length === 3) await plant(a[0]!, a[1]!, a[2]!);
else if (cmd === 'agent' && a.length >= 2) await agent(a[0]!, a[1]!, a[2]);
else die(64, 'використання: freeze | evaluate <dir> <runId> | plant <src> <dst> <defectId> | agent <candidateDir> <attempt> [відгук]');
