import { DEFAULT_FORBIDDEN } from '../core/provenance.ts';
import type { ProvenanceProfile } from '../core/provenance.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TargetProfile } from '../gates/context.ts';

/** `php85` це alias оболонки, а фабрика запускає процеси без оболонки: потрібен повний шлях. */
/** composer запускається через PHP_BIN явно: shebang `env php` взяв би системний php 7.4. */
export const COMPOSER_BIN = process.env.COMPOSER_BIN ?? '/opt/homebrew/bin/composer';
/** E_ALL без E_DEPRECATED: залежності на PHP 8.5 засипають вивід попередженнями, і фідбек виконавцю стає нечитабельним. */
const PHP_QUIET = ['-d', 'error_reporting=24575'] as const;
// Спільний системний кеш phpstan паралельні оцінки псують одна одній («resultCache could not be read back»); тека з крапкою в корені копії ігнорується git.
const PHPSTAN_OWN_TMP = ['-d', 'sys_temp_dir=../.phpstan-tmp'] as const;
export const PHP_BIN = process.env.PHP_BIN ?? '/opt/homebrew/opt/php/bin/php';

const STATIC_SERVER = join(import.meta.dirname, 'static-server.mjs');

const PHPSTAN = `includes:
    - vendor/larastan/larastan/extension.neon
parameters:
    level: max
    paths:
        - app
    reportUnmatchedIgnoredErrors: true
`;

const PINT = JSON.stringify({ preset: 'laravel', rules: { declare_strict_types: true, final_class: true } }, null, 2) + '\n';

/**
 * Напрям залежностей шарів. Domain не залежить ні від чого, зокрема від Illuminate (у `pragmatic` контекстах Domain просто порожній).
 * Http → Application → Domain; Infrastructure → Application, Domain. Pages (читальні ендпоінти сторінок) → Application, Domain.
 */
const DEPTRAC = `deptrac:
  paths:
    - ./app
  layers:
    - name: Domain
      collectors:
        - { type: classLike, value: '^App\\\\[^\\\\]+\\\\Domain\\\\.*' }
    - name: Application
      collectors:
        - { type: classLike, value: '^App\\\\[^\\\\]+\\\\Application\\\\.*' }
    - name: Infrastructure
      collectors:
        - { type: classLike, value: '^App\\\\[^\\\\]+\\\\Infrastructure\\\\.*' }
    - name: Http
      collectors:
        - { type: classLike, value: '^App\\\\[^\\\\]+\\\\Http\\\\.*' }
    - name: Pages
      collectors:
        - { type: classLike, value: '^App\\\\Pages\\\\.*' }
    - name: Framework
      collectors:
        - { type: classLike, value: '^Illuminate\\\\.*' }
  ruleset:
    Domain: []
    Application: [Domain]
    Infrastructure: [Domain, Application, Framework]
    Http: [Application, Domain, Framework]
    Pages: [Application, Domain, Framework]
`;

/** Правила з ~/.claude/rules/angular.md («Enforced by ESLint»); новий проєкт: усе на error, без ratchet. Правила лише для ревʼю (ngClass/ngStyle, відписки) тут не вигадуються. */
const ESLINT = `const tseslint = require('typescript-eslint');
const angular = require('angular-eslint');

module.exports = tseslint.config(
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommended, ...angular.configs.tsRecommended],
    processor: angular.processInlineTemplates,
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-syntax': ['error',
        { selector: "TSAsExpression > TSAsExpression[typeAnnotation.type='TSUnknownKeyword']", message: 'as unknown as заборонено' },
        { selector: "CallExpression[callee.property.name='subscribe'][arguments.length>1]", message: 'subscribe з кількома колбеками заборонено' },
        { selector: "CallExpression[callee.property.name='subscribe'] CallExpression[callee.property.name='subscribe']", message: 'вкладений subscribe заборонено' },
      ],
      '@angular-eslint/prefer-standalone': 'error',
      '@angular-eslint/prefer-inject': 'error',
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      '@angular-eslint/prefer-signals': 'error',
      '@angular-eslint/prefer-output-readonly': 'error',
      '@typescript-eslint/member-ordering': 'error',
    },
  },
  {
    files: ['**/*.html'],
    extends: [...angular.configs.templateRecommended],
    rules: {
      '@angular-eslint/template/prefer-control-flow': 'error',
      '@angular-eslint/template/no-call-expression': 'error',
      '@angular-eslint/template/no-any': 'error',
    },
  },
);
`;

/** Папки-обгортки Angular: компонент визначає наступний сегмент шляху. */
const ANGULAR_WRAPPERS: ReadonlySet<string> = new Set(['shared', 'core', 'shell', 'features']);

/**
 * Хост-тег `app-<name>` → `<name>`; файл `web/src/app/<name>/…` → `<name>` (через shared/core/shell/features углиб на один сегмент);
 * файл `api/app/<Context>/…` → контекст малими літерами. Тег чужої бібліотеки (`mat-card`) компонентом цілі не є.
 */
export function componentOf(ref: { readonly file?: string; readonly hostTag?: string }): string | undefined {
  if (ref.hostTag !== undefined) return /^app-[a-z0-9-]+$/.test(ref.hostTag) ? ref.hostTag.slice(4) : undefined;
  const parts = ref.file?.replace(/^\.\//, '').split('/') ?? [];
  if (parts[0] === 'web' && parts[1] === 'src' && parts[2] === 'app' && parts[3] !== undefined) {
    const seg = ANGULAR_WRAPPERS.has(parts[3]) && parts.length > 5 ? parts[4]! : parts[3];
    return seg.split('.')[0];
  }
  if (parts[0] === 'api' && parts[1] === 'app' && parts[2] !== undefined && parts.length > 3) return parts[2].toLowerCase();
  return undefined;
}

export const LARAVEL_ANGULAR: TargetProfile & { readonly quality: NonNullable<TargetProfile['quality']> } = {
  name: 'laravel13-angular19',
  components: [
    { name: 'api', dir: 'api',
      install: { cmd: PHP_BIN, args: [COMPOSER_BIN, 'install', '--no-interaction', '--prefer-dist'], timeoutMs: 600_000 },
      deps: { lockFile: 'composer.lock', dir: 'vendor' },
      build: { cmd: PHP_BIN, args: ['artisan', 'about'], timeoutMs: 60_000 },
      start: { cmd: PHP_BIN, args: ['-S', '127.0.0.1:{port}', '-t', 'public', 'public/index.php'], env: { PHP_CLI_SERVER_WORKERS: '4', DB_CONNECTION: 'pgsql', APP_ENV: 'testing' },
        readyPath: '/up', readyTimeoutMs: 60_000 },
      test: { cmd: PHP_BIN, args: ['artisan', 'test'], timeoutMs: 600_000 } },
    { name: 'web', dir: 'web',
      install: { cmd: 'npm', args: ['ci', '--no-audit', '--no-fund'], timeoutMs: 600_000 },
      deps: { lockFile: 'package-lock.json', dir: 'node_modules' },
      build: { cmd: 'npx', args: ['ng', 'build', '--configuration', 'production'], timeoutMs: 600_000 }, outputDir: 'dist',
      start: { cmd: process.execPath, args: [STATIC_SERVER, '{port}'], env: { API_URL: '{url:api}' }, readyPath: '/', readyTimeoutMs: 60_000 } },
  ],
  portedTestGlobs: ['api/tests/**/*.php', 'web/src/**/*.spec.ts', 'web/test/**/*.ts'],
  migrateCmd: { cwd: 'api', cmd: PHP_BIN, args: [...PHP_QUIET, 'artisan', 'migrate', '--force', '--no-interaction'], timeoutMs: 300_000 },
  componentOf,
  database: { engine: 'postgres', dumpPath: 'dump/test.dump', freshPerEvaluation: true,
    envForComponents: { host: 'DB_HOST', port: 'DB_PORT', database: 'DB_DATABASE', user: 'DB_USERNAME', password: 'DB_PASSWORD' } },
  structureRules: [],
  // Стилі, шрифти й зображення можна переносити дослівно (рішення розробника); заборона на копії JS-логіки та dist лишається.
  provenance: { requiredGlobs: ['api/app/**/*.php', 'web/src/**/*.ts'], forbiddenGlobs: DEFAULT_FORBIDDEN, maxBase64Run: 400, maxLineOverlap: 0.8,
    exemptCopyGlobs: ['**/i18n/**', '**/locales/**', '**/translations/**', '**/*.css', '**/*.scss', '**/*.png', '**/*.jpg', '**/*.svg', '**/*.ico', '**/*.woff2', '**/*.woff',
      // Скрипти, які застосунок віддає клієнтам як вміст (інсталятори агентів), мають збігатися з оригіналом, а не переписуватись.
      '**/*.ps1', '**/*.stub'] },
  protectedGlobs: ['thresholds.json', 'exceptions.json', 'holdout.json', 'catalog.json', 'control/**',
    'api/phpstan.neon', 'api/pint.json', 'api/deptrac.yaml', 'web/eslint.config.js'],
  dependencyDirs: ['vendor', 'dist', '.angular', 'coverage'],
  toolCaches: ['api/.deptrac.cache', 'api/.phpunit.result.cache', 'web/.angular/cache/'],
  exportExclude: ['.factory/**', 'docs/tasks/**', '**/*.agent-metrics.tsv'],
  sandbox: {
    writableDirs: ['.npm', '.composer', '.cache', '.config/composer', 'Library/Caches'].map((d) => join(homedir(), d)),
    allowedDomains: ['registry.npmjs.org', 'repo.packagist.org', 'packagist.org', 'getcomposer.org', 'github.com', 'api.github.com', 'codeload.github.com', 'objects.githubusercontent.com'],
  },
  quality: {
    tools: [
      { id: 'phpstan-max', cwd: 'api', command: [PHP_BIN, ...PHP_QUIET, ...PHPSTAN_OWN_TMP, 'vendor/bin/phpstan', 'analyse', '--no-progress', '--error-format=raw', '--memory-limit=1G'], timeoutMs: 600_000 },
      { id: 'pint', cwd: 'api', command: [PHP_BIN, ...PHP_QUIET, 'vendor/bin/pint', '--test'], timeoutMs: 300_000 },
      { id: 'deptrac', cwd: 'api', command: [PHP_BIN, ...PHP_QUIET, 'vendor/bin/deptrac', 'analyse', '--no-progress'], timeoutMs: 300_000 },
      { id: 'tsc-strict', cwd: 'web', command: ['npx', 'tsc', '--noEmit', '-p', 'tsconfig.app.json'], timeoutMs: 300_000 },
      { id: 'eslint-angular', cwd: 'web', command: ['npx', 'eslint', '--max-warnings=0', 'src'], timeoutMs: 300_000 },
    ],
    configFiles: { 'api/phpstan.neon': PHPSTAN, 'api/pint.json': PINT, 'api/deptrac.yaml': DEPTRAC, 'web/eslint.config.js': ESLINT },
  },
};

/** Дослівні копії SQL-міграцій (`api/database/sql/*.sql`) порушують provenance, доки рішення D6 не затверджене людиною. */
export const D6_SQL_COPY_GLOBS: readonly string[] = ['**/*.sql'];

export interface ApprovedExemptions { readonly d6SqlCopy?: boolean }

/** Профіль із винятками, які людина вже затвердила. Без прапора повертається той самий профіль: за замовчуванням нічого не послаблюється. */
export function withApprovedExemptions(p: typeof LARAVEL_ANGULAR, a: ApprovedExemptions): typeof LARAVEL_ANGULAR {
  if (a.d6SqlCopy !== true || p.provenance === undefined) return p;
  return { ...p, provenance: { ...p.provenance, exemptCopyGlobs: [...(p.provenance.exemptCopyGlobs ?? []), ...D6_SQL_COPY_GLOBS] } };
}
