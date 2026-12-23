import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { matchesAny } from './glob.ts';

/** Секрети користувача, які виконавцю не потрібні: ключі, токени реєстрів і транскрипти сесій (там бувають вставлені паролі). */
export const SENSITIVE_HOME = ['.ssh', '.aws', '.gnupg', '.config/gh', '.npmrc', '.netrc', '.claude', '.composer/auth.json', '.docker/config.json'] as const;

/** Що стек дозволяє виконавцю понад workspace: кеші менеджерів пакетів і домени реєстрів (профіль цілі). */
export interface SandboxExtras { readonly writableDirs?: readonly string[]; readonly allowedDomains?: readonly string[] }

export interface GuardConfig {
  readonly workspace: string;
  readonly controlDir: string;
  /** Підкаталоги Control, відкриті виконавцю лише на читання (знімки для видимих розмірів). holdout сюди не входить. */
  readonly controlReadOnlyDirs?: readonly string[];
  readonly allowedGlobs: readonly string[];
  readonly deniedGlobs: readonly string[];
  readonly secretGlobs: readonly string[];
}

export type Decision = { readonly allow: true } | { readonly allow: false; readonly reason: string };

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'NotebookRead']);

function pathOf(input: Readonly<Record<string, unknown>>): string | undefined {
  for (const k of ['file_path', 'notebook_path', 'path']) {
    const v = input[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function within(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Рішення PreToolUse-хука (принципи 4.2, 5.4): запис лише в allowed і не в denied; читання не з control/,
 * не секрети, не поза workspace. Це перехоплення на рівні інструмента: Bash і symlink воно не закриває,
 * їх закриває звірка хешів (виявлення) і пісочниця мережі.
 */
export function decideTool(tool: string, input: Readonly<Record<string, unknown>>, cfg: GuardConfig): Decision {
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (cmd.includes(cfg.controlDir) || /(^|[\s/'"=])control\//.test(cmd)) return { allow: false, reason: 'Bash звертається до control/' };
    if (/_params_local|\.env\b|\.pem\b/.test(cmd)) return { allow: false, reason: 'Bash звертається до секретів' };
    return { allow: true };
  }
  const isWrite = WRITE_TOOLS.has(tool);
  if (!isWrite && !READ_TOOLS.has(tool)) return { allow: true };
  const raw = pathOf(input);
  if (raw === undefined) return isWrite ? { allow: false, reason: `${tool}: немає шляху` } : { allow: true }; // Glob/Grep без path = робочий каталог
  const abs = resolve(cfg.workspace, raw);
  if (within(cfg.controlDir, abs)) {
    const openRead = !isWrite && (cfg.controlReadOnlyDirs ?? []).some((d) => within(resolve(cfg.controlDir, d), abs));
    if (!openRead) return { allow: false, reason: `${tool}: control/ закрито для виконавця` };
    return { allow: true };
  }
  if (!within(cfg.workspace, abs)) return { allow: false, reason: `${tool}: шлях поза workspace` };
  const rel = relative(cfg.workspace, abs);
  if (matchesAny(rel, cfg.secretGlobs)) return { allow: false, reason: `${tool}: секретний файл ${rel}` };
  if (isWrite) {
    if (matchesAny(rel, cfg.deniedGlobs)) return { allow: false, reason: `Write: заборонений шлях ${rel}` };
    if (!matchesAny(rel, cfg.allowedGlobs)) return { allow: false, reason: `Write: поза дозволеними шляхами ${rel}` };
  }
  return { allow: true };
}

/** settings.json для виконавця: PreToolUse-хук на інструменти запису, читання й Bash. */
/**
 * Хук бачить лише інструменти Edit/Write/Read, а `Bash` обходить його (виміряно: `echo x > ../f` поза workspace проходить).
 * Тому межу тримає пісочниця ОС: запис лише у workspace і кеші, читання Control закрите, крім відкритих підкаталогів.
 */
export function sandboxSettings(g: GuardConfig, extras: SandboxExtras = {}): Record<string, unknown> {
  return {
    enabled: true,
    allowUnsandboxedCommands: false,
    filesystem: { allowWrite: [g.workspace, ...(extras.writableDirs ?? [])], denyRead: [g.controlDir, ...SENSITIVE_HOME.map((d) => join(homedir(), d))], allowRead: [...(g.controlReadOnlyDirs ?? [])] },
    network: { allowedDomains: [...(extras.allowedDomains ?? [])], allowLocalBinding: true },
  };
}

export function buildWorkerSettings(nodeBin: string, hookScript: string, guard?: GuardConfig, extras?: SandboxExtras): Record<string, unknown> {
  return {
    ...(guard ? { sandbox: sandboxSettings(guard, extras) } : {}),
    hooks: {
      PreToolUse: [
        {
          matcher: 'Edit|Write|MultiEdit|NotebookEdit|Read|Glob|Grep|NotebookRead|Bash',
          hooks: [{ type: 'command', command: `${JSON.stringify(nodeBin)} ${JSON.stringify(hookScript)}` }],
        },
      ],
    },
  };
}
