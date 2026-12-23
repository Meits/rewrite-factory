import { sha256Hex } from './hash.ts';
import { matchesAny } from './glob.ts';

export interface ProvenanceProfile {
  /** Файли-маркери цільової технології: у цілі має бути хоча б один збіг на кожен glob. */
  readonly requiredGlobs: readonly string[];
  /** Збірні артефакти й мінімізований код: заборонені в вихідниках цілі. */
  readonly forbiddenGlobs: readonly string[];
  readonly maxBase64Run: number;
  readonly maxLineOverlap: number; // 0..1
  /** Активи (зображення, шрифти) легітимно переносяться з оригіналу: байтовий збіг для них не порушення. */
  readonly exemptCopyGlobs?: readonly string[];
}

export const DEFAULT_FORBIDDEN = ['**/*.min.js', '**/*.min.css', '**/*.bundle.*', 'dist/**', 'build/**', '.next/**', 'node_modules/**', '**/*.map'];

const norm = (t: string): string[] => t.split('\n').map((l) => l.trim()).filter((l) => l.length >= 20);

/**
 * Ворота походження (G1): проєкт має збиратися з вихідників цільової технології, а не бути копією оригіналу.
 * Вхід: карта шлях→вміст для цілі й для оригіналу. Чиста функція.
 */
export function checkProvenance(
  target: Readonly<Record<string, string>>,
  source: Readonly<Record<string, string>>,
  p: ProvenanceProfile,
): string[] {
  const v: string[] = [];
  for (const g of p.requiredGlobs) {
    if (!Object.keys(target).some((f) => matchesAny(f, [g]))) v.push(`немає вихідників цільової технології: ${g}`);
  }
  for (const f of Object.keys(target)) {
    if (matchesAny(f, p.forbiddenGlobs)) v.push(`збірний артефакт/мінімізований код у вихідниках: ${f}`);
  }
  const srcHashes = new Map<string, string>();
  for (const [f, c] of Object.entries(source)) if (c.length >= 20) srcHashes.set(sha256Hex(c), f);
  const blob = new RegExp(`[A-Za-z0-9+/=]{${p.maxBase64Run},}`);
  const sourceLines: [string, Set<string>][] = [];
  for (const [sf, sc] of Object.entries(source)) {
    const sl = norm(sc);
    if (sl.length >= 5) sourceLines.push([sf, new Set(sl)]);
  }
  for (const [f, c] of Object.entries(target)) {
    const exempt = matchesAny(f, p.exemptCopyGlobs ?? []);
    if (exempt) continue;
    const orig = srcHashes.get(sha256Hex(c));
    if (orig !== undefined) v.push(`файл ${f} байт у байт збігається з оригіналом ${orig}`);
    if (blob.test(c)) v.push(`великий вбудований блоб (base64/дані) у ${f}`);
    const tl = norm(c);
    if (tl.length === 0) continue;
    if (tl.length < 5) continue;
    for (const [sf, set] of sourceLines) {
      const hit = tl.filter((l) => set.has(l)).length / tl.length;
      if (hit >= p.maxLineOverlap) v.push(`${f}: ${(hit * 100).toFixed(0)}% рядків збігаються з оригіналом ${sf}`);
    }
  }
  return v;
}
