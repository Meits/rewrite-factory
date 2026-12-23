// Чисте ядро: чий це збій, кандидата чи фабрики. Від цього залежить, чи витрачається раунд одиниці.

export type FailureCause = 'infra' | 'candidate';

export type FailureSignal =
  | 'binary-missing'      // ENOENT на самому виконуваному файлі інструмента
  | 'docker-failed'
  | 'pg-restore-failed'
  | 'port-unavailable'
  | 'browser-start-failed'
  | 'browser-hang'
  | 'deadline'
  | 'control-unreadable'
  | 'build-exit'          // збірка кандидата завершилась ненульовим кодом
  | 'tests-exit'
  | 'lint-exit'
  | 'tool-timeout'        // інструмент кандидата не вклався у свій таймаут
  | 'server-not-ready';   // процес кандидата стартував, але не відповів на readyPath

/** Таблиця класифікації. Усе, чого тут немає, вважається збоєм кандидата: невідомий збій не повинен мовчки списуватись на фабрику. */
export const FAILURE_TABLE: Readonly<Record<FailureSignal, FailureCause>> = {
  'binary-missing': 'infra',
  'docker-failed': 'infra',
  'pg-restore-failed': 'infra',
  'port-unavailable': 'infra',
  'browser-start-failed': 'infra',
  'browser-hang': 'infra',
  'deadline': 'infra',
  'control-unreadable': 'infra',
  'build-exit': 'candidate',
  'tests-exit': 'candidate',
  'lint-exit': 'candidate',
  'tool-timeout': 'candidate',
  'server-not-ready': 'candidate',
};

export const causeOf = (s: FailureSignal): FailureCause => FAILURE_TABLE[s];

/** Явний збій фабрики: ворота кидають його, коли знають причину точно. */
export class InfraError extends Error {
  readonly signal: FailureSignal;
  constructor(signal: FailureSignal, message: string) {
    super(message);
    this.name = 'InfraError';
    this.signal = signal;
  }
}

/** Правила для винятків без явного сигналу: порядок має значення, перше збігле виграє. */
const ERROR_RULES: readonly { readonly test: RegExp; readonly signal: FailureSignal }[] = [
  { test: /\bENOENT\b.*\b(spawn|posix_spawn)\b|\b(spawn|posix_spawn)\b.*\bENOENT\b/i, signal: 'binary-missing' },
  { test: /docker( run| cp| exec)?:|Cannot connect to the Docker daemon|docker daemon/i, signal: 'docker-failed' },
  { test: /pg_restore|pg_dump:/i, signal: 'pg-restore-failed' },
  { test: /EADDRINUSE|EADDRNOTAVAIL|free port|вільного порту/i, signal: 'port-unavailable' },
  { test: /Executable doesn't exist|browserType\.launch|Failed to launch|chrome.*(не стартував|failed to start)/i, signal: 'browser-start-failed' },
  { test: /Target (page|closed)|browser has been closed|Navigation timeout|завис/i, signal: 'browser-hang' },
  { test: /control\/|Control.*(не вдалося|unreadable)|читання Control/i, signal: 'control-unreadable' },
];

/** Виняток → причина. `undefined`, коли правила не знають: викликач лишає NEVER_RAN, як у v1. */
export function classifyThrown(e: unknown): { readonly signal: FailureSignal; readonly cause: FailureCause } | undefined {
  if (e instanceof InfraError) return { signal: e.signal, cause: causeOf(e.signal) };
  const code = (e as { code?: unknown } | null)?.code;
  const msg = e instanceof Error ? `${e.message}` : String(e);
  if (code === 'ENOENT' && /spawn/.test(msg)) return { signal: 'binary-missing', cause: 'infra' };
  const rule = ERROR_RULES.find((r) => r.test.test(msg));
  return rule === undefined ? undefined : { signal: rule.signal, cause: causeOf(rule.signal) };
}

/** Результат запуску зовнішнього інструмента: код -1 з ENOENT = бінарника немає (`run()` так повідомляє про помилку spawn). */
export function classifyExec(r: { readonly code: number | null; readonly out: string; readonly timedOut: boolean }, kind: 'build-exit' | 'tests-exit' | 'lint-exit'): FailureSignal {
  if (r.code === -1 && /ENOENT/.test(r.out)) return 'binary-missing';
  return r.timedOut ? 'tool-timeout' : kind;
}
