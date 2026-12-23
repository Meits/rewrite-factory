// Чисте ядро: покриття текстових вузлів оригіналу вузлами кандидата. Без I/O.

const NUMERIC_ONLY = /^[\d\s.,:;%+\-–—/()]+$/;

/** Обрізає й стискає пробіли; порожні та чисто числові вузли (дати, суми, лічильники) відкидає: це дані, а не інтерфейс. */
export function normalizeTexts(nodes: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const n of nodes) {
    const t = n.replace(/\s+/g, ' ').trim();
    if (t !== '' && !NUMERIC_ONLY.test(t)) seen.add(t);
  }
  return [...seen];
}

/** Частка унікальних вузлів еталона, які є в кандидата. Порожній еталон після нормалізації = 1. */
export function textRecall(reference: readonly string[], candidate: readonly string[]): { recall: number; missing: string[] } {
  const ref = normalizeTexts(reference);
  if (ref.length === 0) return { recall: 1, missing: [] };
  const have = new Set(normalizeTexts(candidate));
  const missing = ref.filter((t) => !have.has(t));
  return { recall: (ref.length - missing.length) / ref.length, missing };
}
