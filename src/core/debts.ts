import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { serialize } from '../adapters/chain-log.ts';
import type { GateResult } from './verdict.ts';

export const DEBTS_FILE = 'debts.json';

export type DebtClass = 'red' | 'parity' | 'tests' | 'request';

/** Виміряна розбіжність, яка не зупинила прийняття сторінки. Файл лише дописується. */
export interface Debt {
  readonly unit: string;
  readonly gate: string;
  readonly class: DebtClass;
  readonly evidence: readonly string[];
  readonly images?: readonly string[];
  readonly at: string;
}

/** Тести (власні й перенесені) окремо від вигляду; усе інше, що вимірюється, це розбіжність з оригіналом. */
const TEST_GATES: ReadonlySet<string> = new Set(['G3', 'G4', 'G4w', 'GT']);
/** Ворота, чий провал на INTEGRATION блокує реліз за таблицею цілей. */
const RELEASE_GATES: ReadonlySet<string> = new Set(['G0', 'G1', 'G2', 'GQ', 'GO', 'GV', 'GR', 'G4', 'GT']);

export const classOfGate = (gate: string): DebtClass => (TEST_GATES.has(gate) ? 'tests' : 'parity');

/** Клас боргу для воріт INTEGRATION: блокувальні для релізу ворота = red. */
export const classOfIntegrationGate = (gate: string): DebtClass => (RELEASE_GATES.has(gate) ? 'red' : classOfGate(gate));

const num = (re: RegExp, lines: readonly string[]): number | undefined => {
  for (const l of lines) { const m = re.exec(l); if (m?.[1] !== undefined) return Number(m[1]); }
  return undefined;
};

/** Формати `text_recall=0.83`, `diff_px=123`, `diff_images=<база>.{ref,got,diff}.png` фіксують ворота GV і G5. */
export function parseEvidence(evidence: readonly string[]): { textRecall?: number; diffPx?: number; images: string[] } {
  const textRecall = num(/(?:^|\s)text_recall=([0-9]*\.?[0-9]+)/, evidence);
  const diffPx = num(/(?:^|\s)diff_px=(\d+)/, evidence);
  const images: string[] = [];
  for (const l of evidence) {
    const m = /(?:^|\s)diff_images=(\S+)/.exec(l);
    if (m?.[1] === undefined) continue;
    const g = /^(.*)\.\{([^}]+)\}\.png$/.exec(m[1]);
    if (g === null) images.push(m[1]);
    else for (const part of g[2]!.split(',')) images.push(`${g[1]}.${part}.png`);
  }
  return { ...(textRecall === undefined ? {} : { textRecall }), ...(diffPx === undefined ? {} : { diffPx }), images };
}

/** Борги з результатів воріт: кожні ворота не-PASS. `only` обмежує вибір (для сторінки лише дорадчі). */
export function debtsFromResults(unit: string, results: readonly GateResult[], at: string, o: { onlyAdvisory?: boolean; classOf?: (gate: string) => DebtClass } = {}): Debt[] {
  const classOf = o.classOf ?? classOfGate;
  return results.filter((r) => r.status !== 'PASS' && (o.onlyAdvisory !== true || r.advisory === true)).map((r) => {
    const images = parseEvidence(r.evidence).images;
    return { unit, gate: r.gate, class: classOf(r.gate), evidence: [`${r.status}${r.cause === undefined ? '' : ` (${r.cause})`}`, ...r.evidence.slice(0, 20)], ...(images.length > 0 ? { images } : {}), at };
  });
}

/** Пункти файла запитів: маркований чи нумерований список; без списку весь текст одним пунктом. */
export function parseRequests(text: string): string[] {
  const items = text.split('\n').map((l) => /^\s*(?:[-*]|\d+[.)])\s+(\S.*)$/.exec(l)?.[1]?.trim()).filter((x): x is string => x !== undefined && x !== '');
  if (items.length > 0) return items;
  const t = text.trim();
  return t === '' ? [] : [t];
}

/** Лишається для драйвера й уже збережених debts.json; нові запити розбирає `parseRequestFile` у requests.ts. */
export const debtsFromRequests = (unit: string, text: string, at: string): Debt[] => parseRequests(text).map((item) => ({ unit, gate: 'REQ', class: 'request' as const, evidence: [item], at }));

/** Записи старого вільного формату (`gate: REQ`, клас request) як нотатки з позначкою legacy: у реєстр запитів вони не входять. */
export const legacyRequestNotes = (debts: readonly Debt[]): { unit: string; summary: string; at: string; legacy: true }[] =>
  debts.filter((d) => d.gate === 'REQ' && d.class === 'request').map((d) => ({ unit: d.unit, summary: d.evidence.join(' '), at: d.at, legacy: true as const }));

export const redDebt = (unit: string, gate: string, evidence: readonly string[], at: string): Debt => ({ unit, gate, class: 'red', evidence: evidence.slice(0, 20), at });

let seq = 0;

export async function readDebts(storeDir: string): Promise<Debt[]> {
  const f = join(storeDir, DEBTS_FILE);
  let text: string;
  try { text = await readFile(f, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) throw new Error(`${f}: очікується масив боргів`);
  return v as Debt[];
}

/** Дописує в кінець; запис через тимчасовий файл і rename, тож читач ніколи не бачить половину файла. Пошкоджений файл не перезаписується. */
export function appendDebts(storeDir: string, debts: readonly Debt[]): Promise<void> {
  if (debts.length === 0) return Promise.resolve();
  const f = join(storeDir, DEBTS_FILE);
  return serialize(`debts:${f}`, async () => {
    const all = [...await readDebts(storeDir), ...debts];
    await mkdir(dirname(f), { recursive: true });
    const tmp = `${f}.tmp-${process.pid}-${seq++}`;
    await writeFile(tmp, JSON.stringify(all, null, 2));
    await rename(tmp, f);
  });
}

export const countByClass = (debts: readonly Debt[]): Record<DebtClass, number> => {
  const out: Record<DebtClass, number> = { red: 0, parity: 0, tests: 0, request: 0 };
  for (const d of debts) out[d.class]++;
  return out;
};
