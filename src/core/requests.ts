import { matchesAny } from './glob.ts';
import { parseRequests } from './debts.ts';

export type RequestKind = 'ask' | 'deviation' | 'note';
/** `note` у реєстр не потрапляє: це діагностика, її місце у звіті раунду. */
export type RegistryKind = Exclude<RequestKind, 'note'>;
export type RequestStatus = 'filed' | 'triaged' | 'grouped' | 'in_fulfil' | 'verified' | 'rejected' | 'orphan' | 'proposed_accept' | 'accepted_deviation';

export interface RequestTarget { readonly owner: string; readonly path: string }

export interface Request {
  readonly id: string;
  readonly fromUnit: string;
  readonly kind: RequestKind;
  readonly target?: RequestTarget;
  readonly blocking: boolean;
  readonly summary: string;
  readonly originalFile?: string;
  readonly status: RequestStatus;
  readonly createdRound: number;
  /** Запис старого вільного формату: розібраний як note, щоб старі прогони читались. */
  readonly legacy?: true;
}

/** Підпис людини під відхиленням від оригіналу; зберігається в `control/approvals.json` → `deviations`. */
export interface AcceptedDeviation { readonly requestId: string; readonly originalBehavior: string; readonly who: string; readonly when: string; readonly reason: string }

export interface OwnedUnit { readonly id: string; readonly owns: readonly string[] }

export interface RequestParseError { readonly line: number; readonly message: string }

export interface ParsedRequestFile {
  readonly requests: Request[];
  /** Діагностика й старий вільний формат: у реєстр не йдуть. */
  readonly notes: Request[];
  readonly errors: RequestParseError[];
  readonly legacy: boolean;
}

export const REQUEST_HEADER = '### запит';
export const REQUEST_KEYS = ['вид', 'шлях', 'власник', 'блокує', 'суть', 'оригінал'] as const;
type Key = (typeof REQUEST_KEYS)[number];
const KINDS: readonly RequestKind[] = ['ask', 'deviation', 'note'];

const HEADER_RE = /^\s*###\s+запит\s*$/i;
const FIELD_RE = /^\s*([^\s:][^:]*?)\s*:\s*(.*)$/;

interface Block { readonly line: number; readonly fields: Map<Key, { value: string; line: number }> }

/**
 * Формат: блоки, кожен починається рядком `### запит`, далі рядки `ключ: значення`
 * (ключі: вид, шлях, власник, блокує, суть, оригінал). Довге значення продовжується рядками з відступом.
 * Будь-яке порушення = помилка з номером рядка, тихого пропуску немає.
 */
export function parseRequestFile(fromUnit: string, text: string, createdRound: number): ParsedRequestFile {
  const lines = text.split('\n');
  const errors: RequestParseError[] = [];
  const blocks: Block[] = [];
  let cur: Block | undefined;
  let last: { value: string; line: number } | undefined;
  let lastKey: Key | undefined;
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (HEADER_RE.test(raw)) { cur = { line, fields: new Map() }; blocks.push(cur); last = undefined; lastKey = undefined; return; }
    if (raw.trim() === '') return;
    if (cur === undefined) return;
    if (/^\s+\S/.test(raw) && last !== undefined && lastKey !== undefined && !/^\s*(?:вид|шлях|власник|блокує|суть|оригінал)\s*:/i.test(raw)) {
      cur.fields.set(lastKey, { value: `${last.value} ${raw.trim()}`, line: last.line });
      last = cur.fields.get(lastKey);
      return;
    }
    const m = FIELD_RE.exec(raw);
    const key = m?.[1]?.trim().toLowerCase() as Key | undefined;
    if (m === null || key === undefined || !(REQUEST_KEYS as readonly string[]).includes(key)) {
      errors.push({ line, message: `очікується рядок «ключ: значення» з ключем ${REQUEST_KEYS.join(', ')}; отримано: ${raw.trim().slice(0, 80)}` });
      return;
    }
    if (cur.fields.has(key)) { errors.push({ line, message: `ключ «${key}» повторюється в блоці, що починається з рядка ${cur.line}` }); return; }
    last = { value: (m[2] ?? '').trim(), line };
    lastKey = key;
    cur.fields.set(key, last);
  });

  if (blocks.length === 0) {
    const items = parseRequests(text);
    const notes = items.map((summary, n): Request => ({ id: `${fromUnit}:${n + 1}`, fromUnit, kind: 'note', blocking: false, summary, status: 'filed', createdRound, legacy: true }));
    return { requests: [], notes, errors, legacy: true };
  }
  const firstBlockLine = blocks[0]!.line;
  lines.slice(0, firstBlockLine - 1).forEach((raw, i) => { if (raw.trim() !== '' && !/^\s*#(?!#)/.test(raw)) errors.push({ line: i + 1, message: `текст поза блоком «${REQUEST_HEADER}»: ${raw.trim().slice(0, 80)}` }); });

  const requests: Request[] = [];
  const notes: Request[] = [];
  blocks.forEach((b, n) => {
    const get = (k: Key): string | undefined => { const v = b.fields.get(k)?.value; return v === undefined || v === '' ? undefined : v; };
    const kind = get('вид')?.toLowerCase() as RequestKind | undefined;
    const bad = (message: string, line = b.line): void => { errors.push({ line, message }); };
    if (kind === undefined || !KINDS.includes(kind)) return bad(`вид має бути ask, deviation або note${kind === undefined ? ' (рядок відсутній)' : `, отримано «${kind}»`}`, b.fields.get('вид')?.line ?? b.line);
    const summary = get('суть');
    if (summary === undefined) return bad('відсутній рядок «суть»');
    const blk = get('блокує')?.toLowerCase();
    if (blk !== undefined && !['так', 'ні'].includes(blk)) return bad(`«блокує» має бути так або ні, отримано «${blk}»`, b.fields.get('блокує')?.line);
    const path = get('шлях');
    const originalFile = get('оригінал');
    if (kind === 'ask' && path === undefined) return bad('для ask потрібен рядок «шлях» (чужий файл цілі)');
    if (kind === 'deviation' && originalFile === undefined) return bad('для deviation потрібен рядок «оригінал» (файл оригіналу з поведінкою, яку не перенесено)');
    const r: Request = {
      id: `${fromUnit}:${n + 1}`, fromUnit, kind, blocking: kind === 'note' ? false : blk !== 'ні', summary, status: 'filed', createdRound,
      ...(path === undefined ? {} : { target: { owner: get('власник') ?? '', path } }),
      ...(originalFile === undefined ? {} : { originalFile }),
    };
    (kind === 'note' ? notes : requests).push(r);
  });
  return { requests, notes, errors, legacy: false };
}

/** Текст помилок для виконавця: по рядку на помилку з номером. */
export const formatParseErrors = (file: string, errors: readonly RequestParseError[]): string => errors.map((e) => `${file}:${e.line}: ${e.message}`).join('\n');

/** Власник = перша одиниця, чий `owns` містить шлях; шляху без власника немає (`null`). */
export function resolveOwner(path: string, units: readonly OwnedUnit[]): string | null {
  const clean = path.replace(/^\.\//, '');
  return units.find((u) => matchesAny(clean, u.owns))?.id ?? null;
}

const ASK_FLOW: Readonly<Record<string, readonly RequestStatus[]>> = {
  filed: ['triaged', 'orphan', 'rejected'],
  triaged: ['grouped', 'rejected'],
  grouped: ['in_fulfil', 'rejected'],
  in_fulfil: ['verified', 'rejected'],
  orphan: ['triaged', 'rejected'],
};
const DEVIATION_FLOW: Readonly<Record<string, readonly RequestStatus[]>> = {
  filed: ['proposed_accept', 'verified', 'rejected'],
  proposed_accept: ['accepted_deviation', 'verified', 'rejected'],
};

export const canTransition = (kind: RequestKind, from: RequestStatus, to: RequestStatus): boolean => (kind === 'ask' ? ASK_FLOW : kind === 'deviation' ? DEVIATION_FLOW : {})[from]?.includes(to) === true;

export function transition(r: Request, to: RequestStatus): Request {
  if (!canTransition(r.kind, r.status, to)) throw new Error(`запит ${r.id} (${r.kind}): перехід ${r.status} → ${to} неможливий`);
  return { ...r, status: to };
}

/** Тріаж `ask`: власник за `owns`; шлях нічий → `orphan`. Решта видів не змінюється. */
export function triage(r: Request, units: readonly OwnedUnit[]): Request {
  if (r.kind !== 'ask' || r.target === undefined || r.status !== 'filed') return r;
  const owner = resolveOwner(r.target.path, units);
  return owner === null ? transition(r, 'orphan') : { ...transition(r, 'triaged'), target: { owner, path: r.target.path } };
}

export const normalizeSummary = (s: string): string => s.toLowerCase().replace(/[`'"«»*_]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const dedupeKey = (r: Request): string => `${r.kind}|${(r.target?.path ?? r.originalFile ?? '').replace(/^\.\//, '')}|${normalizeSummary(r.summary)}`;

/** Дублікати (той самий шлях і нормалізований summary) зливаються в перший; `blocking` береться за «або». */
export function dedupe(requests: readonly Request[]): { unique: Request[]; merged: { request: Request; of: string }[] } {
  const byKey = new Map<string, number>();
  const unique: Request[] = [];
  const merged: { request: Request; of: string }[] = [];
  for (const r of requests) {
    const k = dedupeKey(r);
    const at = byKey.get(k);
    if (at === undefined) { byKey.set(k, unique.length); unique.push(r); continue; }
    const first = unique[at]!;
    if (r.blocking && !first.blocking) unique[at] = { ...first, blocking: true };
    merged.push({ request: r, of: first.id });
  }
  return { unique, merged };
}

/** Групи за власником для `ask` з визначеним власником; `orphan` і решта видів не входять. */
export function groupByOwner(requests: readonly Request[]): Map<string, Request[]> {
  const out = new Map<string, Request[]>();
  for (const r of requests) {
    if (r.kind !== 'ask' || r.status === 'orphan' || r.status === 'rejected' || r.target === undefined || r.target.owner === '') continue;
    const g = out.get(r.target.owner);
    if (g === undefined) out.set(r.target.owner, [r]); else g.push(r);
  }
  return out;
}

/** Підпис людини: `proposed_accept` → `accepted_deviation` і запис для `approvals.json`. */
export function acceptDeviation(r: Request, sign: { who: string; when: string; reason: string }): { request: Request; deviation: AcceptedDeviation } {
  if (r.kind !== 'deviation') throw new Error(`запит ${r.id}: підписати можна лише deviation, а це ${r.kind}`);
  if (sign.who.trim() === '' || sign.reason.trim() === '') throw new Error(`запит ${r.id}: підпис без імені або причини недійсний`);
  return { request: transition(r, 'accepted_deviation'), deviation: { requestId: r.id, originalBehavior: r.summary, ...sign } };
}

/** Копія вмісту `approvals.json` з доданим підписом у `deviations` (без дублікатів за `requestId`). */
export function withDeviation<T extends object>(approvals: T & { deviations?: readonly AcceptedDeviation[] }, d: AcceptedDeviation): T & { deviations: AcceptedDeviation[] } {
  const rest = (approvals.deviations ?? []).filter((x) => x.requestId !== d.requestId);
  return { ...approvals, deviations: [...rest, d] };
}

export interface ReleaseBlockers { readonly openAsks: Request[]; readonly openDeviations: Request[]; readonly unsigned: Request[] }

/**
 * Умова релізу: нуль `ask` поза verified/rejected; кожен `deviation` або verified, або accepted_deviation з підписом
 * (підписи передаються, якщо відомі: `accepted_deviation` без підпису не рахується).
 */
export function releaseBlockers(requests: readonly Request[], deviations?: readonly AcceptedDeviation[]): ReleaseBlockers {
  const signed = deviations === undefined ? undefined : new Set(deviations.map((d) => d.requestId));
  const registry = requests.filter((r) => r.kind !== 'note');
  const openAsks = registry.filter((r) => r.kind === 'ask' && r.status !== 'verified' && r.status !== 'rejected');
  const deviationsAll = registry.filter((r) => r.kind === 'deviation');
  const unsigned = deviationsAll.filter((r) => r.status === 'accepted_deviation' && signed !== undefined && !signed.has(r.id));
  const openDeviations = deviationsAll.filter((r) => r.status !== 'verified' && r.status !== 'accepted_deviation' && r.status !== 'rejected');
  return { openAsks, openDeviations, unsigned };
}

export const isReleaseReady = (requests: readonly Request[], deviations?: readonly AcceptedDeviation[]): boolean => {
  const b = releaseBlockers(requests, deviations);
  return b.openAsks.length + b.openDeviations.length + b.unsigned.length === 0;
};
