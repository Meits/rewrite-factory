import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { css } from './src/styles.js';
import { renderPage } from './src/page.js';
await mkdir('dist', { recursive: true });
await writeFile('dist/index.html', renderPage());
await writeFile('dist/style.css', css + '\n');
await copyFile('src/client.js', 'dist/app.js');
await copyFile('src/assets/logo.png', 'dist/logo.png');
