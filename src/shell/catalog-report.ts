import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Slice { readonly id: string; readonly route: string }
interface Report { readonly probe: Readonly<Record<string, Readonly<Record<string, number>>>>; readonly unstable: readonly { readonly key: string }[]; readonly failed: readonly { readonly key: string }[]; readonly keys: number }

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Таблиця «сторінка × роль» для людини, яка підтверджує каталог: що знято, що ні, що знімається нестабільно. */
export function buildCatalogReviewHtml(slices: readonly Slice[], report: Report, viewport: number): string {
  const roles = Object.keys(report.probe);
  const paths = [...new Set(roles.flatMap((r) => Object.keys(report.probe[r]!)))].sort();
  const byId = new Map(slices.map((s) => [s.id, s]));
  const idOf = (role: string, path: string): string | undefined => slices.find((s) => s.route === path && s.id.startsWith(`${role}.`))?.id;
  const unstable = new Set(report.unstable.map((u) => u.key.split(':')[0]!));
  const failed = new Set(report.failed.map((u) => u.key.split(':')[0]!));
  const cell = (role: string, path: string): string => {
    const status = report.probe[role]?.[path];
    if (status === undefined) return '<td class="no">—</td>';
    const id = idOf(role, path);
    if (id === undefined || !byId.has(id)) return `<td class="no">HTTP ${status}<br><small>сторінки немає для цієї ролі</small></td>`;
    const src = `visible/ref/${encodeURIComponent(`${id}__load__${viewport}`)}.png`;
    const cls = failed.has(id) ? 'bad' : unstable.has(id) ? 'warn' : 'ok';
    return `<td class="${cls}"><a href="${esc(src)}" target="_blank"><img loading="lazy" src="${esc(src)}" alt="${esc(id)}"></a></td>`;
  };
  const head = roles.map((r) => `<th>${esc(r)}</th>`).join('');
  const rows = paths.map((p) => `<tr><th class="path">${esc(p)}</th>${roles.map((r) => cell(r, p)).join('')}</tr>`).join('\n');
  return `<!doctype html><html lang="uk"><meta charset="utf-8"><title>Каталог на підтвердження</title>
<style>body{font:14px system-ui;margin:20px;color:#222}h1{font-size:20px}table{border-collapse:collapse}th,td{border:1px solid #ddd;padding:4px;vertical-align:top;text-align:center}
.path{text-align:left;font:12px monospace;position:sticky;left:0;background:#fff;min-width:260px}img{width:150px;display:block}td.ok{outline:2px solid #2a9d4b;outline-offset:-2px}td.warn{outline:3px solid #e59f00;outline-offset:-3px}td.bad{outline:3px solid #d62828;outline-offset:-3px}td.no{color:#999;font-size:12px;background:#f6f6f6}</style>
<h1>Каталог на підтвердження</h1>
<p>Зрізів: <b>${slices.length}</b>, знімків: <b>${report.keys}</b>, нестабільних: <b>${unstable.size}</b> зрізів (жовта рамка), помилок: <b>${failed.size}</b> (червона). Мініатюри з ширини ${viewport} px; клік відкриває повний знімок.</p>
<p><b>Що перевірити:</b> (1) чи всі сторінки оригіналу є в лівій колонці; (2) чи мініатюри схожі на справжні сторінки, без порожніх чи зламаних; (3) чи правильно, що в клітинці «—»/«HTTP» цієї ролі сторінка недоступна. Жовта рамка = знімок цього екрана не збігся з власним повторним знімком (живі дані чи рендер), це допустимо й враховано правилами порівняння.</p>
<table><tr><th></th>${head}</tr>
${rows}
</table></html>`;
}

export async function writeCatalogReview(controlDir: string, viewport: number): Promise<string> {
  const slices = (JSON.parse(await readFile(join(controlDir, 'catalog-draft.json'), 'utf8')) as { slices: Slice[] }).slices;
  const report = JSON.parse(await readFile(join(controlDir, 'capture-report.json'), 'utf8')) as Report;
  const file = join(controlDir, 'catalog-review.html');
  await writeFile(file, buildCatalogReviewHtml(slices, report, viewport));
  return file;
}
