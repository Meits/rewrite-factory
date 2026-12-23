import { readdir, readFile, mkdir, cp, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { hashFiles } from '../core/hash.ts';

export const DEFAULT_SKIP: ReadonlySet<string> = new Set(['node_modules', '.git']);
/** Вихідники оригіналу для G1: без збірочних артефактів і залежностей (кеш збірки схожий на код, але вихідником не є). */
export const SOURCE_SKIP: ReadonlySet<string> = new Set([...DEFAULT_SKIP, '.next', '.nuxt', 'dist', 'build', 'out', 'coverage', 'vendor', 'target', '.angular', '.turbo', '.cache']);
const SKIP = DEFAULT_SKIP;

/** Карта «відносний шлях → вміст (utf8)» для всіх файлів дерева. Бінарні читаються як latin1-рядок, щоб хеш був стабільним. */
export async function readTree(root: string, skip: ReadonlySet<string> = SKIP): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out[relative(root, p)] = (await readFile(p)).toString('latin1');
    }
  }
  await walk(root);
  return out;
}

export async function hashTree(root: string, skip?: ReadonlySet<string>): Promise<string> {
  return hashFiles(await readTree(root, skip));
}

export async function copyTree(from: string, to: string, skip: ReadonlySet<string> = SKIP): Promise<void> {
  await mkdir(to, { recursive: true });
  await cp(from, to, { recursive: true, filter: (s) => !s.split('/').some((seg) => skip.has(seg)) });
}

/** Відбиток метаданих усіх файлів дерева без читання вмісту. ctime ядро виставляє саме і userspace його підробити не може, тому зміна вмісту з поверненим mtime відбиток змінює. */
async function statFingerprint(root: string, skip: ReadonlySet<string>): Promise<string> {
  const lines: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { const st = await lstat(p); lines.push(`${relative(root, p)}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}`); }
    }
  }
  await walk(root);
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

const treeMemo = new Map<string, { fingerprint: string; hash: string }>();

/**
 * hashTree для дерева, яке не має змінюватись (Control): повний хеш лише коли відбиток метаданих змінився з минулого виклику.
 * Відбиток береться ДО читання, тож зміна під час хешування дає розбіжність при наступному виклику.
 */
export async function hashTreeMemo(root: string, skip: ReadonlySet<string> = SKIP): Promise<string> {
  const fingerprint = await statFingerprint(root, skip);
  const key = root + '\0' + [...skip].sort().join(',');
  const hit = treeMemo.get(key);
  if (hit !== undefined && hit.fingerprint === fingerprint) return hit.hash;
  const hash = await hashTree(root, skip);
  treeMemo.set(key, { fingerprint, hash });
  return hash;
}
