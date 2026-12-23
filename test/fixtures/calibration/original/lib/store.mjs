import { readFile, writeFile } from 'node:fs/promises';

export const DATA = new URL('../data/employees.json', import.meta.url);
export const listEmployees = async () => JSON.parse(await readFile(DATA, 'utf8')).employees;
export async function addEmployee(name, dept) {
  const all = JSON.parse(await readFile(DATA, 'utf8'));
  const row = { id: Math.max(0, ...all.employees.map((e) => e.id)) + 1, name, dept };
  all.employees.push(row);
  await writeFile(DATA, JSON.stringify(all));
  return row;
}
