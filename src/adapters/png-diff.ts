import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import type { PixelResult } from '../core/pixel-eval.ts';

/** Найсуворіше порівняння: threshold за порогом, includeAA=true (згладжування теж рахується відхиленням). */
export async function diffPngs(key: string, refPath: string, gotPath: string, threshold: number, artifactBase?: string, ignoreAntialiasing = false): Promise<PixelResult> {
  const a = PNG.sync.read(await readFile(refPath));
  const b = PNG.sync.read(await readFile(gotPath));
  if (a.width !== b.width || a.height !== b.height) {
    if (artifactBase !== undefined) { await mkdir(dirname(artifactBase), { recursive: true }); await copyFile(refPath, artifactBase + '.ref.png'); await copyFile(gotPath, artifactBase + '.got.png'); }
    return { key, diffPixels: Math.max(a.width * a.height, b.width * b.height), sizeMismatch: true, note: `розмір знімка ${b.width}×${b.height} ≠ ${a.width}×${a.height}` };
  }
  const out = new PNG({ width: a.width, height: a.height });
  const diff = pixelmatch(a.data, b.data, out.data, a.width, a.height, { threshold, includeAA: !ignoreAntialiasing });
  if (artifactBase !== undefined && diff > 0) {
    await mkdir(dirname(artifactBase), { recursive: true });
    await writeFile(artifactBase + '.diff.png', PNG.sync.write(out)); await copyFile(refPath, artifactBase + '.ref.png'); await copyFile(gotPath, artifactBase + '.got.png');
  }
  return { key, diffPixels: diff, sizeMismatch: false, ...(diff > 0 ? { region: diffRegion(out), clusters: diffClusters(out) } : {}) };
}

/** pixelmatch малює розбіжні пікселі чистим червоним (255,0,0); решта виходу напівпрозорий сірий. */
function diffRegion(out: PNG): readonly [number, number, number, number] {
  let x0 = out.width; let y0 = out.height; let x1 = -1; let y1 = -1;
  for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
    const i = (y * out.width + x) * 4;
    if (out.data[i] === 255 && out.data[i + 1] === 0 && out.data[i + 2] === 0) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return [x0, y0, x1, y1];
}

const CELL = 16;
const MAX_CLUSTERS = 3;

/** Розбіжні пікселі групуються по сітці CELL×CELL і зливаються із сусідніми клітинками; повертаються найщільніші скупчення. */
function diffClusters(out: PNG): { box: [number, number, number, number]; px: number }[] {
  const cols = Math.ceil(out.width / CELL);
  const cells = new Map<number, { px: number; x0: number; y0: number; x1: number; y1: number }>();
  for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
    const i = (y * out.width + x) * 4;
    if (!(out.data[i] === 255 && out.data[i + 1] === 0 && out.data[i + 2] === 0)) continue;
    const k = Math.floor(y / CELL) * cols + Math.floor(x / CELL);
    const c = cells.get(k);
    if (c === undefined) cells.set(k, { px: 1, x0: x, y0: y, x1: x, y1: y });
    else { c.px++; if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y; }
  }
  const seen = new Set<number>(); const found: { box: [number, number, number, number]; px: number }[] = [];
  for (const start of cells.keys()) {
    if (seen.has(start)) continue;
    const stack = [start]; seen.add(start);
    const agg = { px: 0, x0: out.width, y0: out.height, x1: -1, y1: -1 };
    for (let k = stack.pop(); k !== undefined; k = stack.pop()) {
      const c = cells.get(k)!;
      agg.px += c.px; agg.x0 = Math.min(agg.x0, c.x0); agg.y0 = Math.min(agg.y0, c.y0); agg.x1 = Math.max(agg.x1, c.x1); agg.y1 = Math.max(agg.y1, c.y1);
      const cx = k % cols; const cy = Math.floor(k / cols);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx; const ny = cy + dy;
        if (nx < 0 || nx >= cols || ny < 0) continue;
        const nk = ny * cols + nx;
        if (cells.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
      }
    }
    found.push({ box: [agg.x0, agg.y0, agg.x1, agg.y1], px: agg.px });
  }
  return found.sort((a, b) => b.px - a.px).slice(0, MAX_CLUSTERS);
}
