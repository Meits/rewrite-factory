import type { GateResult } from './verdict.ts';

// Чисті функції: стислий звіт воріт для виконавця. Виконавець бачить лише те, що може виправити сам,
// тож службові дані контролю (holdout, private, акаунти) не друкуються ніколи, навіть якщо ворота їх згадали.

export interface PhpstanMessage { readonly file: string; readonly line: number; readonly message: string }

export interface CompactOptions {
  /** Закриті ширини (holdout): рядки з ключами на цих ширинах і їхні знімки не друкуються. */
  readonly hiddenWidths?: readonly number[];
  /** Шляхи PNG diff-знімків оцінки; друкуються під відповідними пікселними воротами. */
  readonly images?: readonly string[];
  /** Тіла обмінів за id (ціль і еталон): з них будується короткий diff. Ворота самі тіл у звіті не віддають. */
  readonly exchangeBodies?: Readonly<Record<string, { readonly expected: string; readonly got: string }>>;
  /** Ворота дорадчого ярусу: позначаються, на підсумок не впливають. */
  readonly advisory?: ReadonlySet<string>;
  readonly maxPhpstan?: number;
  readonly maxDiffLines?: number;
}

const PIXEL_GATES = new Set(['G5', 'G6', 'G7', 'GA']);
const FORBIDDEN = /holdout|control\/private|control\/holdout|accounts(\.json)?\b|seed-[\w.-]*\.sql/i;
const HIDDEN_LINE = '[рядок приховано: службові дані контролю]';
const MAX_LINE = 400;

export const isForbidden = (text: string): boolean => FORBIDDEN.test(text);

/** Ширина з початку рядка-ключа `slice:state:1440` чи `slice__state__1440`; без ключа `undefined`. */
export function keyWidth(line: string): number | undefined {
  const token = (line.split(/\s/)[0] ?? '').replace(/:$/, '');
  const m = /(?:^|[:_])(\d{3,4})$/.exec(token);
  return m === null ? undefined : Number(m[1]);
}

const imageWidth = (path: string): number | undefined => {
  const name = path.split('/').at(-1) ?? path;
  const m = /__(\d{3,4})(?:\D|$)/.exec(name);
  return m === null ? undefined : Number(m[1]);
};

const clip = (s: string, n = MAX_LINE): string => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function safeLine(line: string, hidden: ReadonlySet<number>): string | undefined {
  if (isForbidden(line)) return HIDDEN_LINE;
  const w = keyWidth(line);
  if (w !== undefined && hidden.has(w)) return undefined;
  return clip(line);
}

/** Розбір виводу PHPStan: json, табличний (`Line  файл` + рядки `12  текст`) і `файл:рядок:текст`. Приймає і рядки, зліплені через ` | `. */
export function parsePhpstan(text: string): PhpstanMessage[] {
  const body = text.includes('\n') ? text : text.replace(/ \| /g, '\n');
  const trimmed = body.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart >= 0 && /"files"\s*:/.test(trimmed)) {
    const parsed = tryJson(trimmed.slice(jsonStart));
    if (parsed !== undefined) return fromJson(parsed);
    return fromBrokenJson(trimmed);
  }
  const out: PhpstanMessage[] = [];
  let file = '';
  for (const raw of body.split('\n')) {
    const l = raw.trimEnd();
    if (l.trim() === '' || /^\s*-{3,}[\s-]*$/.test(l)) continue;
    const head = /^\s*Line\s+(\S+)\s*$/.exec(l);
    if (head !== null) { file = head[1]!; continue; }
    const flat = /^(\S+?\.\w+):(\d+):(.*)$/.exec(l.trim());
    if (flat !== null) { out.push({ file: flat[1]!, line: Number(flat[2]), message: flat[3]!.trim() }); continue; }
    const row = /^\s*(\d+)\s{2,}(.+)$/.exec(l);
    if (row !== null && file !== '') out.push({ file, line: Number(row[1]), message: row[2]!.trim() });
  }
  return out;
}

const tryJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };

function fromJson(root: unknown): PhpstanMessage[] {
  const files = (root as { files?: Record<string, { messages?: { message?: unknown; line?: unknown }[] }> }).files;
  const out: PhpstanMessage[] = [];
  for (const [file, v] of Object.entries(files ?? {})) {
    for (const m of v.messages ?? []) out.push({ file, line: typeof m.line === 'number' ? m.line : 0, message: String(m.message ?? '') });
  }
  return out;
}

/** Вивід у GQ обрізаний до 3500 символів: JSON міг обірватися, тож беремо те, що встигло потрапити. */
function fromBrokenJson(text: string): PhpstanMessage[] {
  const out: PhpstanMessage[] = [];
  let file = '';
  const re = /"([^"\\]+\.\w+)"\s*:\s*\{|"message"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"line"\s*:\s*(\d+)/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m[1] !== undefined) file = m[1];
    else out.push({ file, line: Number(m[3]), message: m[2]!.replace(/\\(.)/g, '$1') });
  }
  return out;
}

/** Короткий построковий diff двох тіл: порівнюється розібраний JSON (відступи, порядок ключів), спільні рядки не друкуються. */
export function bodyDiff(expected: string, got: string, maxLines = 40): string[] {
  const pretty = (s: string): string[] => {
    try { return JSON.stringify(sortKeys(JSON.parse(s)), null, 1).split('\n'); } catch { return s.split('\n'); }
  };
  const a = pretty(expected); const b = pretty(got);
  const out: string[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] !== undefined) out.push(`- ${clip(a[i]!, 200)}`);
    if (b[i] !== undefined) out.push(`+ ${clip(b[i]!, 200)}`);
  }
  if (out.length <= maxLines) return out;
  return [...out.slice(0, maxLines), `…ще ${out.length - maxLines} рядків diff`];
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, x]) => [k, sortKeys(x)]));
  return v;
}

function phpstanSection(evidence: readonly string[], max: number): string[] {
  const lines: string[] = [];
  for (const e of evidence) {
    const m = /^phpstan: (?:код \d+: |таймаут)(.*)$/s.exec(e);
    if (m === null) continue;
    const found = parsePhpstan(m[1]!);
    if (found.length === 0) { lines.push(isForbidden(m[1]!) ? HIDDEN_LINE : `phpstan: ${clip(m[1]!, 300)}`); continue; }
    lines.push(`phpstan: ${found.length} повідомлень${found.length > max ? `, показано ${max}` : ''}`);
    for (const f of found.slice(0, max)) lines.push(isForbidden(`${f.file} ${f.message}`) ? HIDDEN_LINE : `${f.file}:${f.line}:${clip(f.message, 240)}`);
  }
  return lines;
}

function exchangeSection(evidence: readonly string[], o: CompactOptions, hidden: ReadonlySet<number>): string[] {
  const byId = new Map<string, string[]>();
  const other: string[] = [];
  for (const e of evidence) {
    const m = /^(\S+?): (.+)$/.exec(e);
    if (m === null || /^…ще/.test(e)) { const s = safeLine(e, hidden); if (s !== undefined) other.push(s); continue; }
    const list = byId.get(m[1]!) ?? []; list.push(m[2]!); byId.set(m[1]!, list);
  }
  const out: string[] = [];
  for (const [id, reasons] of byId) {
    if (isForbidden(id) || reasons.some(isForbidden)) { out.push(HIDDEN_LINE); continue; }
    out.push(`обмін ${id}: ${reasons.join('; ')}`);
    const b = o.exchangeBodies?.[id];
    if (b !== undefined) for (const d of bodyDiff(b.expected, b.got, o.maxDiffLines ?? 40)) out.push(`  ${d}`);
  }
  return [...out, ...other];
}

function pixelSection(gate: string, evidence: readonly string[], o: CompactOptions, hidden: ReadonlySet<number>): string[] {
  const out: string[] = [];
  for (const e of evidence) { const s = safeLine(e, hidden); if (s !== undefined) out.push(s); }
  const pngs = (o.images ?? []).filter((p) => p.endsWith('.png') && !isForbidden(p) && !hidden.has(imageWidth(p) ?? -1));
  for (const p of pngs.slice(0, 10)) out.push(`PNG diff: ${p}`);
  if (pngs.length > 10) out.push(`…ще ${pngs.length - 10} знімків`);
  return gate === '' ? [] : out;
}

function genericSection(evidence: readonly string[], hidden: ReadonlySet<number>, max = 12): string[] {
  const out: string[] = [];
  for (const e of evidence) { const s = safeLine(e, hidden); if (s !== undefined) out.push(s); if (out.length >= max) break; }
  if (evidence.length > max) out.push(`…ще ${evidence.length - max} рядків`);
  return out;
}

export interface CompactReport { readonly text: string; readonly allPass: boolean }

/** PASS/FAIL на ворота; докладності лише для не-PASS. `allPass` рахує тільки недорадчі ворота. */
export function compactReport(unitId: string, results: readonly GateResult[], o: CompactOptions = {}): CompactReport {
  const hidden = new Set(o.hiddenWidths ?? []);
  const advisory = o.advisory ?? new Set<string>();
  const lines: string[] = [];
  for (const r of results) {
    const mark = advisory.has(r.gate) ? ' (дорадчо)' : '';
    const status = r.status === 'ERROR' ? `ERROR${r.cause === undefined ? '' : `(${r.cause})`}` : r.status;
    lines.push(`${r.gate} ${status}${mark}`);
    if (r.status === 'PASS') continue;
    const body = r.gate === 'GQ' ? [...phpstanSection(r.evidence, o.maxPhpstan ?? 60), ...genericSection(r.evidence.filter((e) => !e.startsWith('phpstan:')), hidden)]
      : r.gate === 'G4' ? exchangeSection(r.evidence, o, hidden)
        : PIXEL_GATES.has(r.gate) ? pixelSection(r.gate, r.evidence, o, hidden)
          : r.gate === 'GO' ? ownershipSection(r.evidence)
            : genericSection(r.evidence, hidden);
    for (const l of body) lines.push(`  ${l}`);
  }
  const failing = results.filter((r) => r.status !== 'PASS' && !advisory.has(r.gate));
  const allPass = results.length > 0 && failing.length === 0;
  const head = `factory check ${unitId}: ${allPass ? 'усе PASS' : `не PASS: ${failing.map((r) => r.gate).join(', ') || 'ворота не виконано'}`}`;
  return { text: [head, ...lines].join('\n') + '\n', allPass };
}

/** Власність: список файлів поза owns без службових обгорток. */
function ownershipSection(evidence: readonly string[]): string[] {
  return evidence.filter((e) => !isForbidden(e)).map((e) => clip(e));
}
