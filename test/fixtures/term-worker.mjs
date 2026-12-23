// Тестовий воркер: пише свій pid у store/pid і пульс; mode=ignore ігнорує SIGTERM (потрібен SIGKILL), mode=exit виходить на SIGTERM.
import { writeFileSync } from 'node:fs';
const [store, mode] = process.argv.slice(2);
const beat = () => writeFileSync(`${store}/run-progress.json`, JSON.stringify({ runId: 't', state: 'BUILD', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastWorkAt: new Date().toISOString(), slices: [], budget: { maxMs: 1, usedMs: 0, maxAttempts: 1, usedAttempts: 0 } }));
writeFileSync(`${store}/pid`, String(process.pid));
process.on('SIGTERM', () => { if (mode !== 'ignore') process.exit(0); });
beat();
setInterval(beat, 200);
