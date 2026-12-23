// Тестовий claude із нащадком: пише pid батька й дитини у FAKE_TREE_PIDS і зависає, як справжній claude із дочірнім тестовим процесом.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.env.FAKE_TREE_PIDS, JSON.stringify({ parent: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
