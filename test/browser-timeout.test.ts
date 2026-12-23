import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capture, killByMarker, type TrackedBrowser } from '../src/adapters/browser.ts';

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('killByMarker вбиває процес за прапорцем у командному рядку', async () => {
  const marker = `--rf-track=test-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3e5)', '--', marker], { stdio: 'ignore' });
  const exited = new Promise<void>((r) => child.on('exit', () => r()));
  await new Promise<void>((r) => child.once('spawn', () => setTimeout(r, 100)));
  assert.ok(alive(child.pid!));
  assert.equal(await killByMarker(marker), 1);
  await exited;
  assert.equal(alive(child.pid!), false);
});

test('capture: завислий браузер = повернення за бюджет, процес убито, незняте позначене TIMEOUT', async () => {
  const marker = `--rf-track=hang-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3e5)', '--', marker], { stdio: 'ignore' });
  const exited = new Promise<void>((r) => child.on('exit', () => r()));
  const fake: TrackedBrowser = {
    marker,
    kill: () => killByMarker(marker),
    browser: { newContext: () => new Promise(() => undefined), close: () => new Promise(() => undefined) } as never,
  };
  const outDir = await mkdtemp(join(tmpdir(), 'rf-bt-'));
  const t0 = Date.now();
  const keys = await capture({ baseUrl: 'http://x', catalog: { version: 1, slices: [{ id: 's', route: '/', states: [{ id: 'a', actions: [] }] }] } as never, viewports: [1440], outDir, readOnly: false, totalTimeoutMs: 300, launcher: async () => fake });
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(keys, []);
  await exited;
  assert.equal(alive(child.pid!), false);
  assert.match(JSON.parse(await readFile(join(outDir, 's__a__1440.error.json'), 'utf8')).message, /TIMEOUT capture/);
});

test('capture: еталон (readOnly) на перевищенні бюджету кидає TIMEOUT capture', async () => {
  const fake: TrackedBrowser = { marker: 'x', kill: async () => 0, browser: { newContext: () => new Promise(() => undefined), close: () => new Promise(() => undefined) } as never };
  const outDir = await mkdtemp(join(tmpdir(), 'rf-bt-'));
  await assert.rejects(capture({ baseUrl: 'http://x', catalog: { version: 1, slices: [{ id: 's', route: '/', states: [{ id: 'a', actions: [] }] }] } as never, viewports: [1440], outDir, readOnly: true, totalTimeoutMs: 200, launcher: async () => fake }), /TIMEOUT capture/);
});
