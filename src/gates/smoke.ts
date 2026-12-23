// Чисте ядро воріт GV (димовий тест сторінки): класифікація провалів за тим, що зафіксував браузер. Без I/O.
import type { PageDiag } from '../adapters/browser.ts';
import { textRecall } from '../core/text-recall.ts';

export const TEXT_RECALL_DEFAULT = 0.6;
export const SMOKE_VIEWPORT = 1440;

const STUB = /Сторінку ще не перенесено/i;
const NOT_FOUND = /Раздел недоступен|Розділ недоступний|Page not found|Сторінку не знайдено|Сторінка не знайдена|This page could not be found/i;
// Браузер сам просить favicon: його 404 не є дефектом сторінки.
const IGNORED_CONSOLE = /favicon\.ico/i;
const API_PATH = /^\/(api|stats)\//;

export interface SmokeInput {
  /** Маршрут зрізу, як у каталозі (щоб не вважати редиректом саму сторінку входу). */
  readonly route: string;
  readonly diag: PageDiag | undefined;
  /** Повідомлення з `.error.json`, якщо кандидат не знявся. */
  readonly captureError?: string;
  /** Текстові вузли живого оригіналу, знятого в ту саму хвилину під тією самою роллю. */
  readonly refTexts: readonly string[];
  readonly minRecall: number;
}

export interface SmokeResult { readonly failures: string[]; readonly recall: number; readonly missing: string[] }

const pathOf = (url: string): string => { try { return new URL(url).pathname; } catch { return url; } };

export function classifySmoke(i: SmokeInput): SmokeResult {
  if (i.diag === undefined) return { failures: [`сторінка не знялась: ${i.captureError ?? 'знімка немає'}`], recall: 0, missing: [] };
  const d = i.diag;
  const failures: string[] = [];
  const finalPath = pathOf(d.finalUrl);
  if (finalPath.startsWith('/login') && !i.route.startsWith('/login')) failures.push(`сторінку перенаправило на ${finalPath}: сесія superadmin не діє або гард маршруту хибний`);
  else if (d.status !== 200) failures.push(`документ повернув ${d.status ?? 'без відповіді'}, очікується 200: маршрут ${i.route} не відкривається`);
  const consoleErrors = d.consoleErrors.filter((m) => !IGNORED_CONSOLE.test(m));
  if (consoleErrors.length > 0) failures.push(`помилка консолі: ${consoleErrors[0]!.slice(0, 200)}${consoleErrors.length > 1 ? ` (ще ${consoleErrors.length - 1})` : ''}`);
  const bad = [...new Set(d.badResponses.filter((r) => API_PATH.test(pathOf(r.url))).map((r) => `${r.status} ${pathOf(r.url)}`))];
  if (bad.length > 0) failures.push(`запити з відповіддю ≥400: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` (ще ${bad.length - 5})` : ''}`);
  if (d.texts.some((t) => STUB.test(t))) failures.push('відмальована заглушка «Сторінку ще не перенесено»: файл входу сторінки не реалізовано');
  const refJoined = i.refTexts.join('\n');
  const nf = d.texts.find((t) => NOT_FOUND.test(t));
  if (nf !== undefined && !NOT_FOUND.test(refJoined)) failures.push(`відмальовано екран «не знайдено/недоступно»: «${nf.slice(0, 60)}»; маршрут не підключено або гард відсікає superadmin`);
  const r = textRecall(i.refTexts, d.texts);
  if (r.recall < i.minRecall) failures.push(`текстове покриття ${r.recall.toFixed(2)} нижче порога ${i.minRecall}; відсутні вузли оригіналу: ${r.missing.slice(0, 5).map((t) => `«${t.slice(0, 50)}»`).join(', ')}`);
  return { failures, recall: r.recall, missing: r.missing };
}

/** Збій старту Chrome, який варто повторити; помилки сторінок сюди не входять. */
export const isChromeStartFailure = (msg: string): boolean => /browserType\.launch|Failed to launch|Executable doesn't exist|Target page, context or browser has been closed|spawn .*ENOENT|ECONNRESET/i.test(msg);

/** Збій входу, що не є контрактом оригіналу: 5xx або мережа (немає «HTTP <код>» у тексті). 401/403/404 лишаються провалом. */
export function isInfraLoginFailure(msg: string): boolean {
  const m = /HTTP (\d{3})/.exec(msg);
  return m === null ? true : Number(m[1]) >= 500;
}
