import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface SliceTask { readonly sliceId: string; readonly title: string; readonly routes: readonly string[]; readonly spec: string; readonly feedback?: string }

/** Усе до роздільника незмінне між запитами (кеш префікса), змінне лише після нього. */
export const VARIABLE_SEPARATOR = '\n\n=== ЗМІННА ЧАСТИНА ЗАПИТУ ===\n';

const STACK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function readPrompt(path: string, what: string): Promise<string> {
  try { return await readFile(path, 'utf8'); } catch (e) { throw new Error(`${what}: не прочитано ${path}: ${(e as Error).message}`); }
}

export async function buildExecutorPrompt(root: string, stackBlock: string | undefined, task: SliceTask): Promise<string> {
  const core = await readPrompt(join(root, 'prompts', 'executor.md'), 'промпт виконавця');
  let stack = '';
  if (stackBlock !== undefined) {
    if (!STACK_NAME.test(stackBlock)) throw new Error(`некоректне ім'я стекового блоку: ${stackBlock}`);
    stack = '\n\n' + await readPrompt(join(root, 'prompts', 'stacks', `${stackBlock}.md`), `стековий блок ${stackBlock}`);
  }
  const variable = [
    `Зріз: ${task.sliceId}: ${task.title}`,
    `Маршрути: ${task.routes.length > 0 ? task.routes.join(', ') : 'немає'}`,
    `Спек:\n${task.spec}`,
    ...(task.feedback !== undefined && task.feedback !== '' ? [`Фідбек воріт:\n${task.feedback}`] : []),
  ].join('\n\n');
  return core.trimEnd() + stack.trimEnd() + VARIABLE_SEPARATOR + variable + '\n';
}

export async function buildReviewerPrompt(root: string, input: { readonly sha: string; readonly diffSummary: string; readonly gateEvidence: readonly string[]; readonly scopeFiles?: readonly string[] }): Promise<string> {
  const core = await readPrompt(join(root, 'prompts', 'reviewer.md'), 'промпт рецензента');
  const variable = [
    `SHA кандидата: ${input.sha}`,
    `Зміни:\n${input.diffSummary}`,
    ...(input.scopeFiles === undefined ? [] : [`Обсяг рев'ю: лише ці файли, знахідки в інших не приймаються (весь код переглядається окремо на інтеграції):\n${input.scopeFiles.length > 0 ? input.scopeFiles.map((f) => `- ${f}`).join('\n') : '- змін немає'}`]),
    `Звіти воріт:\n${input.gateEvidence.length > 0 ? input.gateEvidence.map((e) => `- ${e}`).join('\n') : '- немає'}`,
  ].join('\n\n');
  return core.trimEnd() + VARIABLE_SEPARATOR + variable + '\n';
}

export const UNIT_PROMPT_KINDS = ['context', 'route', 'page', 'shared-ui', 'cluster-fix', 'integration-area', 'fulfil'] as const;
export type UnitPromptKind = typeof UNIT_PROMPT_KINDS[number];

export interface UnitTask {
  readonly unitId: string; readonly title: string; readonly owns: readonly string[];
  readonly spec: string; readonly feedback?: string;
  /** Дані типу одиниці (джерела, ролі, ключі кластера): назва → значення, друкується в порядку вставки. */
  readonly facts?: Readonly<Record<string, string | readonly string[]>>;
  /** Точна команда самоперевірки з абсолютним шляхом фабрики; лише у змінній частині, щоб не ламати кеш префікса. */
  readonly selfCheckCommand?: string;
}

/** Команда, яку виконавець запускає зі свого workspace; шлях до фабрики абсолютний, бо cwd виконавця інший. */
export const selfCheckCommandFor = (factoryRoot: string, unitId: string, light = false, profile?: string): string => `node ${join(factoryRoot, 'src', 'shell', 'check-cli.ts')} --unit ${unitId}${light ? ' --fake' : ''}${profile === undefined ? '' : ` --profile ${profile}`}`;

/** Префікс (ядро виконавця + стековий блок) той самий, що й у buildExecutorPrompt, тож кеш спільний для всіх типів; текст типу одиниці йде вже за роздільником. */
export async function buildUnitPrompt(root: string, kind: UnitPromptKind, stackBlock: string | undefined, task: UnitTask): Promise<string> {
  if (!(UNIT_PROMPT_KINDS as readonly string[]).includes(kind)) throw new Error(`невідомий тип одиниці: ${String(kind)}`);
  const base = await buildExecutorPrompt(root, stackBlock, { sliceId: task.unitId, title: task.title, routes: [], spec: '' });
  const prefix = base.slice(0, base.indexOf(VARIABLE_SEPARATOR));
  const kindText = await readPrompt(join(root, 'prompts', 'units', `${kind}.md`), `промпт одиниці ${kind}`);
  const factLines = Object.entries(task.facts ?? {}).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : v.length > 0 ? v.join(', ') : 'немає'}`);
  const variable = [
    kindText.trimEnd(),
    `Одиниця: ${task.unitId}: ${task.title}`,
    `owns:\n${task.owns.length > 0 ? task.owns.map((o) => `- ${o}`).join('\n') : '- немає'}`,
    ...(factLines.length > 0 ? [factLines.join('\n')] : []),
    ...(task.selfCheckCommand === undefined ? [] : [`Команда самоперевірки: ${task.selfCheckCommand}`]),
    `Спек:\n${task.spec}`,
    ...(task.feedback !== undefined && task.feedback !== '' ? [`Фідбек воріт:\n${task.feedback}`] : []),
  ].join('\n\n');
  return prefix + VARIABLE_SEPARATOR + variable + '\n';
}

export interface PageFactsInput {
  readonly routeId: string; readonly entryFile: string; readonly entryClass: string;
  readonly checkCommands: readonly string[]; readonly contextEndpoints: readonly string[];
  readonly owns: readonly string[];
}

/** Факти вертикальної сторінки; ключі збігаються з текстом prompts/units/page.md. */
export function pageFactsV4(input: PageFactsInput): Record<string, string | string[]> {
  return {
    'Файл входу сторінки': input.entryFile,
    'Клас сторінки': input.entryClass,
    'Теки сторінки': [...input.owns],
    'Ендпоінти контекстів (уже є в api)': [...input.contextEndpoints],
    'Команди перевірки': [...input.checkCommands],
  };
}

const PHP = 'php85';

/** Команди з кореня робочої копії одиниці (там `api/` і `web/`); бінарники й прапорці ті самі, що в quality-секції профілю. */
export function pageCheckCommands(owns: readonly string[]): string[] {
  const dirs = (prefix: string): string[] => owns.filter((o) => o.startsWith(prefix)).map((o) => o.slice(prefix.length).replace(/\/?\*\*$/, '')).filter((o) => o !== '');
  const web = dirs('web/');
  const api = dirs('api/');
  const q = (xs: string[]): string => xs.join(' ');
  return [
    'cd web && npx tsc --noEmit -p tsconfig.app.json',
    ...(web.length > 0 ? [`cd web && npx eslint --max-warnings=0 ${q(web)}`] : []),
    ...(api.length > 0 ? [
      `cd api && ${PHP} vendor/bin/phpstan analyse --no-progress --error-format=raw --memory-limit=1G ${q(api)}`,
      `cd api && ${PHP} vendor/bin/pint --test ${q(api)}`,
    ] : []),
    `cd api && ${PHP} artisan test --filter=Pages`,
  ];
}
