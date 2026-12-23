/** Умовний вираз `c ? a : b` читається як `{ $either: [a, b] }`: умова невідома, обидві гілки можливі. */

/** Посилання на ідентифікатор у літералі (`canManageAnyTeam`, `PERM_REPORTS_VIEW`): значення в статичному розборі невідоме. */
export interface JsRef { readonly $ref: string }
export type JsLit = string | number | boolean | null | JsRef | readonly JsLit[] | { readonly [k: string]: JsLit };

export const isRef = (v: unknown): v is JsRef => typeof v === 'object' && v !== null && !Array.isArray(v) && '$ref' in v;

export class LiteralError extends Error {}

/**
 * Розбір підмножини JS-літералів без виконання коду: масиви, об'єкти, рядки, числа, null/true/false, ідентифікатори.
 * Виклик функції, стрілка, spread дають LiteralError: тихе пропускання таких місць зробило б згенерований файл неповним.
 */
class Reader {
  i: number;
  readonly s: string;
  constructor(s: string, start: number) { this.s = s; this.i = start; }

  private skip(): void {
    for (;;) {
      const c = this.s[this.i];
      if (c !== undefined && /\s/.test(c)) this.i++;
      else if (this.s.startsWith('//', this.i)) { const n = this.s.indexOf('\n', this.i); this.i = n < 0 ? this.s.length : n + 1; }
      else if (this.s.startsWith('/*', this.i)) { const n = this.s.indexOf('*/', this.i + 2); if (n < 0) throw new LiteralError('незакритий коментар'); this.i = n + 2; }
      else return;
    }
  }

  private fail(what: string): never { throw new LiteralError(`${what} на позиції ${this.i}: «${this.s.slice(this.i, this.i + 30).replace(/\s+/g, ' ')}»`); }

  private string(q: string): string {
    let out = ''; this.i++;
    for (;;) {
      const c = this.s[this.i++];
      if (c === undefined) this.fail('незакритий рядок');
      if (c === q) return out;
      if (q === '`' && c === '$' && this.s[this.i] === '{') this.fail('інтерполяція в шаблонному рядку');
      if (c !== '\\') { out += c; continue; }
      const e = this.s[this.i++];
      const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', f: '\f', v: '\v' };
      if (e === 'u') {
        if (this.s[this.i] === '{') { const end = this.s.indexOf('}', this.i); out += String.fromCodePoint(parseInt(this.s.slice(this.i + 1, end), 16)); this.i = end + 1; }
        else { out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 4), 16)); this.i += 4; }
      } else if (e === 'x') { out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 2), 16)); this.i += 2; }
      else if (e === '\n') { /* перенос рядка */ }
      else out += simple[e ?? ''] ?? e ?? '';
    }
  }

  value(): JsLit {
    this.skip();
    const c = this.s[this.i];
    if (c === undefined) this.fail('очікувалось значення');
    if (c === '"' || c === "'" || c === '`') return this.string(c);
    if (c === '[') {
      this.i++; const out: JsLit[] = [];
      for (;;) {
        this.skip();
        if (this.s[this.i] === ']') { this.i++; return out; }
        out.push(this.value()); this.skip();
        if (this.s[this.i] === ',') this.i++;
        else if (this.s[this.i] !== ']') this.fail('очікувалось «,» або «]»');
      }
    }
    if (c === '{') {
      this.i++; const out: Record<string, JsLit> = {};
      for (;;) {
        this.skip();
        if (this.s[this.i] === '}') { this.i++; return out; }
        const q = this.s[this.i];
        let key: string;
        if (q === '"' || q === "'") key = this.string(q);
        else { const m = /^[A-Za-z_$][\w$]*|^\d+/.exec(this.s.slice(this.i)); if (m === null) this.fail('очікувався ключ'); key = m[0]; this.i += key.length; }
        this.skip();
        if (this.s[this.i] === ',' || this.s[this.i] === '}') out[key] = { $ref: key };
        else { if (this.s[this.i] !== ':') this.fail('очікувалось «:»'); this.i++; out[key] = this.value(); }
        this.skip();
        if (this.s[this.i] === ',') this.i++;
        else if (this.s[this.i] !== '}') this.fail('очікувалось «,» або «}»');
      }
    }
    const num = /^-?\d+(?:\.\d+)?(?![\w$.])/.exec(this.s.slice(this.i));
    if (num !== null) { this.i += num[0].length; return Number(num[0]); }
    const id = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/.exec(this.s.slice(this.i));
    if (id === null) this.fail('непідтримуваний вираз');
    this.i += id[0].length;
    this.skip();
    if (this.s[this.i] === '(' || this.s.startsWith('=>', this.i)) this.fail(`виклик або стрілка після «${id[0]}»`);
    if (this.s[this.i] === '?' && this.s[this.i + 1] !== '?' && this.s[this.i + 1] !== '.') {
      this.i++;
      const a = this.value(); this.skip();
      if (this.s[this.i] !== ':') this.fail('очікувалось «:» умовного виразу');
      this.i++;
      return { $either: [a, this.value()] };
    }
    if (id[0] === 'null') return null;
    if (id[0] === 'true') return true;
    if (id[0] === 'false') return false;
    return { $ref: id[0] };
  }
}

export function parseLiteralAt(source: string, start: number): { value: JsLit; end: number } {
  const r = new Reader(source, start);
  const value = r.value();
  return { value, end: r.i };
}

/** `export const NAME = <літерал>`; null, якщо оголошення немає. Помилка розбору піднімається: файл має літерал, який ми не вміємо читати. */
export function exportedLiteral(source: string, name: string): JsLit | null {
  const m = new RegExp(`^export\\s+const\\s+${name}\\s*=\\s*`, 'm').exec(source);
  if (m === null) return null;
  return parseLiteralAt(source, m.index + m[0].length).value;
}

/** Аргументи першого `await fn(...)`: усе до закритої дужки. Без `await` виклик не рахується, бо в коментарі пояснення теж можуть називати функцію. null, якщо виклику немає. */
export function callArguments(source: string, fn: string): JsLit[] | null {
  const m = new RegExp(`\\bawait\\s+${fn}\\s*\\(`).exec(source);
  if (m === null) return null;
  const r = new Reader(source, m.index + m[0].length);
  const out: JsLit[] = [];
  for (;;) {
    const rest = source.slice(r.i).match(/^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*/);
    r.i += rest?.[0].length ?? 0;
    if (source[r.i] === ')') return out;
    out.push(r.value());
    const sep = source.slice(r.i).match(/^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*/);
    r.i += sep?.[0].length ?? 0;
    if (source[r.i] === ',') r.i++;
    else if (source[r.i] !== ')') throw new LiteralError(`аргументи ${fn}(…) не закриті`);
  }
}
