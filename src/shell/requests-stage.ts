import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { serialize } from '../adapters/chain-log.ts';
import { acceptDeviation, dedupe, releaseBlockers, resolveOwner, transition, triage, type AcceptedDeviation, type OwnedUnit, type ParsedRequestFile, type ReleaseBlockers, type Request, type RequestStatus } from '../core/requests.ts';

export const REQUESTS_FILE = 'requests.json';
export const DEVIATIONS_REVIEW_FILE = 'deviations-review.md';
/** Хвиля = один прохід виконання всіх груп; після другої відкриті ask зупиняють прогін. */
export const MAX_WAVES = 2;

/** Файл запитів старого вільного формату: не борг і не запит, а нерозібрана нотатка, яку має переписати людина. */
export interface UnparsedNote { readonly unit: string; readonly summary: string; readonly at: string }

export interface RequestRegistry {
  readonly version: 1;
  readonly requests: Request[];
  /** Дублікати, злиті в перший запит: слід, щоб злиття не було мовчазним. */
  readonly merged: { readonly id: string; readonly of: string; readonly fromUnit: string; readonly summary: string }[];
  readonly unparsed: UnparsedNote[];
  /** Фідбек воріт останньої невдалої спроби виконати запит: id → текст. */
  readonly feedback: Record<string, string>;
}

/** Запис `approvals.json` → `deviations`: підпис людини плюс рішення; без `decision` вважається «прийнято». */
export type DeviationEntry = AcceptedDeviation & { readonly decision?: 'accepted' | 'rejected' };

export const emptyRegistry = (): RequestRegistry => ({ version: 1, requests: [], merged: [], unparsed: [], feedback: {} });

const TERMINAL: ReadonlySet<RequestStatus> = new Set(['verified', 'rejected', 'accepted_deviation']);
export const isOpenAsk = (r: Request): boolean => r.kind === 'ask' && r.status !== 'verified' && r.status !== 'rejected';
/** Ask, які ще треба виконати власнику (orphan сюди не входить). */
export const isWorkableAsk = (r: Request): boolean => r.kind === 'ask' && (r.status === 'triaged' || r.status === 'grouped' || r.status === 'in_fulfil');

const registryPath = (storeDir: string): string => join(storeDir, REQUESTS_FILE);

export async function readRegistry(storeDir: string): Promise<RequestRegistry> {
  const f = registryPath(storeDir);
  let text: string;
  try { text = await readFile(f, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyRegistry(); throw e; }
  const v = JSON.parse(text) as Partial<RequestRegistry>;
  if (v.version !== 1 || !Array.isArray(v.requests)) throw new Error(`${f}: очікується реєстр запитів версії 1`);
  return { ...emptyRegistry(), ...v, requests: v.requests };
}

let seq = 0;

/** Читання, зміна й атомарний запис (тимчасовий файл і rename) під одним замком: паралельні групи не затирають одна одну. */
export function updateRegistry(storeDir: string, fn: (reg: RequestRegistry) => RequestRegistry): Promise<RequestRegistry> {
  const f = registryPath(storeDir);
  return serialize(`requests:${f}`, async () => {
    const next = fn(await readRegistry(storeDir));
    await mkdir(dirname(f), { recursive: true });
    const tmp = `${f}.tmp-${process.pid}-${seq++}`;
    await writeFile(tmp, JSON.stringify(next, null, 2));
    await rename(tmp, f);
    return next;
  });
}

const seqOf = (id: string): number => Number(/:(\d+)$/.exec(id)?.[1] ?? 0);

/**
 * Результат розбору файла запитів прийнятої сторінки йде в реєстр. Новий розбір замінює ще не опрацьовані записи цієї
 * одиниці; запити, які вже закриті (verified, rejected, accepted_deviation), повторно не заводяться.
 */
export function fileRequests(storeDir: string, unit: string, parsed: ParsedRequestFile, at: string): Promise<RequestRegistry> {
  return updateRegistry(storeDir, (reg) => {
    const mine = reg.requests.filter((r) => r.fromUnit === unit);
    const terminal = mine.filter((r) => TERMINAL.has(r.status));
    let n = Math.max(0, ...mine.map((r) => seqOf(r.id)));
    const incoming = parsed.requests.map((r) => ({ ...r, id: `${unit}:${++n}` }));
    const dup = new Set(dedupe([...terminal, ...incoming]).merged.filter((m) => terminal.some((t) => t.id === m.of)).map((m) => m.request.id));
    return {
      ...reg,
      requests: [...reg.requests.filter((r) => r.fromUnit !== unit), ...terminal, ...incoming.filter((r) => !dup.has(r.id))],
      unparsed: [...reg.unparsed.filter((u) => u.unit !== unit), ...(parsed.legacy ? parsed.notes.map((x) => ({ unit, summary: x.summary, at })) : [])],
    };
  });
}

export interface Prepared { readonly registry: RequestRegistry; readonly merged: number; readonly triaged: number; readonly orphans: Request[]; readonly proposed: number }

/**
 * Детермінований сортувальник: дублікати зливаються, ask отримують власника за `owns` (або стають orphan),
 * deviation переходять у proposed_accept для підпису людини. LLM не використовується.
 */
export function prepareRegistry(reg: RequestRegistry, units: readonly OwnedUnit[]): Prepared {
  const live = reg.requests.filter((r) => !TERMINAL.has(r.status));
  const d = dedupe(live);
  const mergedIds = new Set(d.merged.map((m) => m.request.id));
  const replaced = new Map(d.unique.map((r) => [r.id, r]));
  let triaged = 0; let proposed = 0;
  const requests: Request[] = [];
  for (const r0 of reg.requests) {
    if (mergedIds.has(r0.id)) continue;
    const r = replaced.get(r0.id) ?? r0;
    if (r.kind === 'ask' && r.status === 'filed') { const t = triage(r, units); if (t.status === 'triaged') triaged++; requests.push(t); continue; }
    if (r.kind === 'ask' && r.status === 'orphan' && r.target !== undefined) {
      const owner = resolveOwner(r.target.path, units);
      if (owner !== null) { triaged++; requests.push({ ...transition(r, 'triaged'), target: { owner, path: r.target.path } }); continue; }
    }
    if (r.kind === 'deviation' && r.status === 'filed') { proposed++; requests.push(transition(r, 'proposed_accept')); continue; }
    requests.push(r);
  }
  const registry: RequestRegistry = { ...reg, requests, merged: [...reg.merged, ...d.merged.map((m) => ({ id: m.request.id, of: m.of, fromUnit: m.request.fromUnit, summary: m.request.summary }))] };
  return { registry, merged: d.merged.length, triaged, orphans: requests.filter((r) => r.kind === 'ask' && r.status === 'orphan'), proposed };
}

const line = (r: Request): string => `${r.id} (${r.fromUnit}${r.target === undefined ? '' : ` → ${r.target.path}`}): ${r.summary}`;

export const describeRequests = (rs: readonly Request[], max = 10): string => `${rs.slice(0, max).map(line).join('; ')}${rs.length > max ? `; ще ${rs.length - max}` : ''}`;

/** Текст запиту для промпту виконавця fulfil. */
export const requestPromptLine = (r: Request): string =>
  `[${r.id}] від ${r.fromUnit}${r.blocking ? ' (блокує)' : ''}; файл: ${r.target?.path ?? '—'}; суть: ${r.summary}${r.originalFile === undefined ? '' : `; файл оригіналу: ${r.originalFile}`}`;

export interface DecisionOutcome { readonly registry: RequestRegistry; readonly accepted: string[]; readonly rejected: string[]; readonly invalid: { id: string; why: string }[] }

/**
 * Рішення людини з `approvals.json` → deviations застосовуються до відхилень, що чекають підпису.
 * «Прийнято» → accepted_deviation; «відхилено» → rejected і новий ask власнику сторінки (відновити поведінку оригіналу), який піде в хвилю.
 */
export function applyDeviationDecisions(reg: RequestRegistry, entries: readonly DeviationEntry[], ownsOf: (unit: string) => readonly string[]): DecisionOutcome {
  const accepted: string[] = []; const rejected: string[] = []; const invalid: { id: string; why: string }[] = [];
  const out: Request[] = [];
  for (const r of reg.requests) {
    out.push(r);
    if (r.kind !== 'deviation' || (r.status !== 'proposed_accept' && r.status !== 'filed')) continue;
    const e = entries.find((x) => x.requestId === r.id);
    if (e === undefined) continue;
    const decision = e.decision ?? 'accepted';
    if (decision !== 'accepted' && decision !== 'rejected') { invalid.push({ id: r.id, why: `decision має бути accepted або rejected, отримано «${String(decision)}»` }); continue; }
    if (decision === 'accepted') {
      try {
        const base = r.status === 'filed' ? transition(r, 'proposed_accept') : r;
        out[out.length - 1] = acceptDeviation(base, { who: e.who ?? '', when: e.when ?? '', reason: e.reason ?? '' }).request;
        accepted.push(r.id);
      } catch (err) { invalid.push({ id: r.id, why: (err as Error).message }); }
      continue;
    }
    if (typeof e.who !== 'string' || e.who.trim() === '') { invalid.push({ id: r.id, why: 'відхилення без імені (who) недійсне' }); continue; }
    out[out.length - 1] = transition(r, 'rejected');
    const path = ownsOf(r.fromUnit)[0] ?? `(у ${r.fromUnit} немає owns)`;
    out.push({
      id: `${r.id}~відновити`, fromUnit: 'людина', kind: 'ask', blocking: true, status: 'triaged', createdRound: r.createdRound,
      target: { owner: r.fromUnit, path },
      summary: `Людина відхилила спрощення: відновити поведінку оригіналу. Було: ${r.summary}${e.reason === undefined || e.reason === '' ? '' : `. Причина відхилення: ${e.reason}`}`,
      ...(r.originalFile === undefined ? {} : { originalFile: r.originalFile }),
    });
    rejected.push(r.id);
  }
  return { registry: { ...reg, requests: out }, accepted, rejected, invalid };
}

/** Умова релізу з підписами: підписом вважається лише запис із рішенням «прийнято». */
export const blockersOf = (reg: RequestRegistry, entries: readonly DeviationEntry[]): ReleaseBlockers =>
  releaseBlockers(reg.requests, entries.filter((e) => (e.decision ?? 'accepted') === 'accepted'));

export const blockersEmpty = (b: ReleaseBlockers): boolean => b.openAsks.length + b.openDeviations.length + b.unsigned.length === 0;

export const describeBlockers = (b: ReleaseBlockers): string => [
  b.openAsks.length > 0 ? `відкриті ask (${b.openAsks.length}): ${describeRequests(b.openAsks)}` : '',
  b.openDeviations.length > 0 ? `deviation без запису в approvals.json → deviations (${b.openDeviations.length}): ${b.openDeviations.map((r) => r.id).join(', ')}` : '',
  b.unsigned.length > 0 ? `accepted_deviation без підпису в approvals.json (${b.unsigned.length}): ${b.unsigned.map((r) => r.id).join(', ')}` : '',
].filter((x) => x !== '').join('; ');

const sample = (r: Request, decision: 'accepted' | 'rejected'): string => JSON.stringify({
  requestId: r.id, decision, originalBehavior: r.summary, who: '<ім\'я того, хто підписує>', when: '<дата ISO, наприклад 2026-12-23T12:00:00Z>',
  reason: decision === 'accepted' ? '<чому цю поведінку не переносимо>' : '<чому спрощення неприйнятне>',
}, null, 2);

/** `control/deviations-review.md`: усе, що людина має вирішити перед RELEASE_REVIEW → EXPORT, з готовими зразками записів. */
export function renderDeviationsReview(reg: RequestRegistry, entries: readonly DeviationEntry[]): string {
  const devs = reg.requests.filter((r) => r.kind === 'deviation');
  const pending = devs.filter((r) => r.status === 'proposed_accept' || r.status === 'filed');
  const decided = devs.filter((r) => !pending.includes(r));
  const head = [
    '# Відхилення від оригіналу: рішення людини',
    '',
    'Виконавці спростили поведінку оригіналу і заявили це запитом `deviation`. Реліз (RELEASE_REVIEW → EXPORT) можливий, коли кожне відхилення має запис у `control/approvals.json` → `deviations`.',
    'Фабрика цей файл лише читає. Додайте об\'єкт у масив `deviations` (якщо масиву немає, створіть його поряд із `release`): `decision: "accepted"` приймає спрощення, `decision: "rejected"` повертає його виконавцю в наступну хвилю як запит на відновлення поведінки.',
    '',
  ];
  if (pending.length === 0) return [...head, 'Відхилень, що чекають рішення, немає.', ''].join('\n');
  const blocks = pending.flatMap((r) => [
    `## ${r.id}`, '',
    `- сторінка: ${r.fromUnit}`,
    `- файл оригіналу: ${r.originalFile ?? '—'}`,
    `- що спрощено: ${r.summary}`,
    '', 'Прийняти:', '', '```json', sample(r, 'accepted'), '```', '', 'Відхилити:', '', '```json', sample(r, 'rejected'), '```', '',
  ]);
  const done = decided.length === 0 ? [] : ['## Уже вирішені', '', ...decided.map((r) => `- ${r.id}: ${r.status}${entries.find((e) => e.requestId === r.id)?.who === undefined ? '' : `, ${entries.find((e) => e.requestId === r.id)!.who}`}`), ''];
  return [...head, ...blocks, ...done].join('\n');
}

export async function writeDeviationsReview(runDir: string, reg: RequestRegistry, entries: readonly DeviationEntry[]): Promise<string> {
  const f = join(runDir, 'control', DEVIATIONS_REVIEW_FILE);
  await mkdir(dirname(f), { recursive: true });
  await writeFile(f, renderDeviationsReview(reg, entries));
  return f;
}

export interface RequestCounts { readonly total: number; readonly byStatus: Readonly<Partial<Record<RequestStatus, number>>>; readonly asks: number; readonly deviations: number; readonly unparsed: number; readonly merged: number }

export function countRequests(reg: RequestRegistry): RequestCounts {
  const byStatus: Partial<Record<RequestStatus, number>> = {};
  for (const r of reg.requests) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  return { total: reg.requests.length, byStatus, asks: reg.requests.filter((r) => r.kind === 'ask').length, deviations: reg.requests.filter((r) => r.kind === 'deviation').length, unparsed: reg.unparsed.length, merged: reg.merged.length };
}
