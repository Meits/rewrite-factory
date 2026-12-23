import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCliAgent, killAllAgents, liveAgentGroups } from '../src/adapters/claude-cli.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await cond()) return true; await sleep(50); }
  return cond();
}

async function setup(): Promise<{ agent: ClaudeCliAgent; pidsFile: string; cwd: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'rf-grp-'));
  const bin = join(dir, 'claude');
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'test/fixtures/fake-claude-tree.mjs')}" "$@"\n`, { mode: 0o755 });
  const pidsFile = join(dir, 'pids.json');
  process.env.FAKE_TREE_PIDS = pidsFile;
  const agent = new ClaudeCliAgent({
    claudeBin: bin, stateDir: join(dir, 'state'), hookScript: 'x', allowedTools: ['Read'], disallowedTools: [],
    guard: { workspace: dir, controlDir: dir, controlReadOnlyDirs: [], allowedGlobs: ['**'], deniedGlobs: [], secretGlobs: [] },
  });
  return { agent, pidsFile, cwd: dir };
}
const readPids = async (f: string): Promise<{ parent: number; child: number }> => JSON.parse(await readFile(f, 'utf8')) as { parent: number; child: number };

const KILLERS: readonly { name: string; stop: (running: Promise<unknown>) => Promise<void>; timeoutMs: number; timedOut: boolean }[] = [
  { name: 'таймаут гасить усю групу, включно з нащадком', stop: async (r) => { await r; }, timeoutMs: 1500, timedOut: true },
  { name: 'killAllAgents() гасить усі живі групи', stop: async (r) => { assert.equal(killAllAgents(), 1); await r; }, timeoutMs: 60_000, timedOut: false },
];

for (const k of KILLERS) {
  test(`група процесів: ${k.name}`, async () => {
    const { agent, pidsFile, cwd } = await setup();
    const running = agent.run({ prompt: 'x', cwd, timeoutMs: k.timeoutMs });
    assert.ok(await until(async () => readFile(pidsFile, 'utf8').then(() => true, () => false)), 'фейковий агент стартував');
    const { parent, child } = await readPids(pidsFile);
    assert.ok(alive(parent) && alive(child), 'до гасіння живі обидва');
    assert.deepEqual(liveAgentGroups(), [parent]);
    await k.stop(running);
    const res = await running;
    assert.equal(res.timedOut, k.timedOut);
    assert.ok(await until(() => !alive(parent) && !alive(child)), 'сиріт немає');
    assert.deepEqual(liveAgentGroups(), []);
  });
}

test('killAllAgents без живих груп = 0', () => { assert.equal(killAllAgents(), 0); });
