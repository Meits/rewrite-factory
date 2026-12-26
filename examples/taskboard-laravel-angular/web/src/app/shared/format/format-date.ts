/** 2026-01-15 → 15.01.2026 */
export function formatDate(value: string | null | undefined): string {
  return value ? value.split('-').reverse().join('.') : '—';
}
