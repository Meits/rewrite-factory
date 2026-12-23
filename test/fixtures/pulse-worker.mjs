// Тестовий воркер: mode=beat пише пульс щосекунди 4 с і виходить 0 (довга сесія з пульсом); mode=release виходить 0 без пульсу після старту; mode=code2 виходить 2.
import { writeFileSync } from 'node:fs';
const [store, mode] = process.argv.slice(2);
const beat = () => writeFileSync(`${store}/run-progress.json`, JSON.stringify({ runId: 't', state: 'RELEASE_REVIEW', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastWorkAt: new Date().toISOString(), slices: [], budget: { maxMs: 1, usedMs: 0, maxAttempts: 1, usedAttempts: 0 } }));
beat();
if (mode === 'code2') process.exit(2);
if (mode === 'release') process.exit(0);
const t = setInterval(beat, 300);
setTimeout(() => { clearInterval(t); process.exit(0); }, 4000);
