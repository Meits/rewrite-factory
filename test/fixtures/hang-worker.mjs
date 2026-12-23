// Тестовий робочий процес: перший запуск пише пульс і зависає (живий процес, пульсу немає); другий завершується успішно.
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
const [store, mode] = process.argv.slice(2);
const beat = () => writeFileSync(`${store}/run-progress.json`, JSON.stringify({ runId: 't', state: 'CAPTURING', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), slices: [], budget: { maxMs: 1, usedMs: 0, maxAttempts: 1, usedAttempts: 0 } }));
beat();
if (mode === 'fail') process.exit(1);
if (mode === 'stopped') process.exit(3);
const marker = `${store}/first-run.pid`;
if (!existsSync(marker)) { writeFileSync(marker, String(process.pid)); setInterval(() => {}, 1000); } // зависання
else process.exit(0);
