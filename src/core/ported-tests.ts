export interface ExpectedTest { readonly id: string; readonly assertions: number }

export const ASSERT = /\b(expect\s*\(|assert(?:\.\w+|\w*)\s*\(|assertEquals\s*\(|should\.)/g;
export const SKIP = /\b(it|test|describe)\.skip\b|\bxit\s*\(|\bxdescribe\s*\(|\.todo\s*\(|markTestSkipped|@Disabled|pytest\.mark\.skip/;

/**
 * G3: тести оригіналу (id + мінімум тверджень) лежать у Control; у цілі кожен id має бути присутній
 * з не меншою кількістю тверджень і без skip/todo (послаблення при перенесенні, урок Anthropic).
 * Тест у цілі позначається коментарем `@parity <id>` над блоком, що закінчується наступним маркером або кінцем файлу.
 */
export const countAssertions = (block: string): number => (block.match(ASSERT) ?? []).length;

/** Виконавцю тести даються як `id:мінімум`, а двокрапка є й усередині id, тож маркер часто несе хвіст `:N`. */
export function canonicalParityId(raw: string, known: ReadonlySet<string>): string {
  if (known.has(raw)) return raw;
  const m = /^(.+):\d+$/.exec(raw);
  return m !== null && known.has(m[1]!) ? m[1]! : raw;
}

/**
 * requireAll=false (слайс): перевіряються лише перенесені тести; відсутні не провал, бо слайс переносить свою частину.
 * requireAll=true (INTEGRATION, HOLDOUT): мають бути всі.
 */
export function checkPortedTests(expected: readonly ExpectedTest[], files: Readonly<Record<string, string>>, requireAll = true, allIds: Iterable<string> = expected.map((e) => e.id)): string[] {
  const v: string[] = [];
  const blocks = new Map<string, string>();
  const known = new Set(allIds);
  for (const c of Object.values(files)) {
    const parts = c.split(/@parity\s+/).slice(1);
    for (const p of parts) {
      const raw = p.match(/^[\w.:-]+/)?.[0];
      if (raw === undefined) continue;
      const id = canonicalParityId(raw, known);
      blocks.set(id, (blocks.get(id) ?? '') + p.slice(raw.length));
    }
  }
  if (!requireAll) {
    for (const id of blocks.keys()) if (!known.has(id)) v.push(`@parity ${id}: такого тесту немає серед тестів оригіналу`);
  }
  for (const e of expected) {
    const b = blocks.get(e.id);
    if (b === undefined) { if (requireAll) v.push(`тест ${e.id} відсутній`); continue; }
    const n = (b.match(ASSERT) ?? []).length;
    if (n < e.assertions) v.push(`тест ${e.id}: тверджень ${n} < ${e.assertions}`);
    if (SKIP.test(b)) v.push(`тест ${e.id}: skip/todo`);
  }
  return v;
}
