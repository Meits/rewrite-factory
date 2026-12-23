import { readFile } from 'node:fs/promises';

/** JSON-файл Control, який може бути відсутній: порожній об'єкт. Зіпсований файл = помилка з назвою файлу. */
export async function loadControlJson<T>(path: string): Promise<T> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch { return {} as T; }
  try { return JSON.parse(text) as T; } catch { throw new Error(`${path}: не валідний JSON`); }
}
