export const STATUS_LABELS = { open: 'Відкрита', done: 'Виконана' };
export const PRIORITY_LABELS = { low: 'Низький', normal: 'Звичайний', high: 'Високий' };

/** 2026-01-15 → 15.01.2026 */
export const formatDate = (value) => (value ? value.split('-').reverse().join('.') : '—');
