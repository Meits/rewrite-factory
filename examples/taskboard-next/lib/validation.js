import { PRIORITY_LABELS, STATUS_LABELS } from './labels.js';

const isDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) && value >= '1000';
};

const RULES = {
  title(value) {
    if (typeof value !== 'string' || !value.trim()) return { error: 'Вкажіть назву задачі' };
    if (value.trim().length > 200) return { error: 'Назва не довша за 200 символів' };
    return { value: value.trim() };
  },
  description(value) {
    if (value == null) return { value: '' };
    return typeof value === 'string' ? { value: value.trim() } : { error: 'Опис має бути текстом' };
  },
  status(value) {
    return Object.hasOwn(STATUS_LABELS, value) ? { value } : { error: 'Невідомий статус' };
  },
  priority(value) {
    return Object.hasOwn(PRIORITY_LABELS, value) ? { value } : { error: 'Невідомий пріоритет' };
  },
  due_date(value) {
    if (value == null || value === '') return { value: null };
    return isDate(value) ? { value } : { error: 'Некоректна дата' };
  },
};

const DEFAULTS = { title: '', description: '', status: 'open', priority: 'normal', due_date: null };

/** partial = true (PATCH): перевіряються лише передані поля. */
export function validateTask(input, { partial = false } = {}) {
  const data = {};
  const errors = {};
  for (const [field, rule] of Object.entries(RULES)) {
    if (partial && input[field] === undefined) continue;
    const result = rule(input[field] === undefined ? DEFAULTS[field] : input[field]);
    if ('error' in result) errors[field] = result.error;
    else data[field] = result.value;
  }
  return { data, errors: Object.keys(errors).length ? errors : null };
}
