import type { OwnsPolicy } from '../core/units.ts';

const pascal = (s: string): string => s.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');

/** Власність файлів у парі Laravel + Angular: бек за контекстом, сторінка за маршрутом, спільне в shared. Згенеровані файли сюди не входять. */
export const OWNS_LARAVEL_ANGULAR: OwnsPolicy = {
  context: (name) => [`api/app/${pascal(name)}/**`, `api/tests/${pascal(name)}/**`, `api/tests/Feature/${pascal(name)}/**`, `api/tests/Unit/${pascal(name)}/**`, `api/routes/contexts/${name}.php`],
  route: (routeId) => [`web/src/app/pages/${routeId}/**`],
  sharedUi: () => ['web/src/app/shared/**', 'web/src/app/core/**', 'web/src/app/features/shell/**'],
};

/** Каталог затверджено з вужчою власністю тестів: Laravel кладе їх у tests/Feature і tests/Unit. */
export const widenTestOwns = (owns: readonly string[]): string[] => [...new Set(owns.flatMap((o) => {
  const m = /^api\/tests\/(?!Feature\/|Unit\/)([A-Za-z]\w*)\/\*\*$/.exec(o);
  return m === null ? [o] : [o, `api/tests/Feature/${m[1]}/**`, `api/tests/Unit/${m[1]}/**`];
}))];

const studly = (s: string): string => s.split(/[^A-Za-z0-9]+/).filter((x) => x !== '').map((x) => x[0]!.toUpperCase() + x.slice(1)).join('');

/** Вертикальна сторінка: фронт, роутерний вхід, читальний ендпоінт і тести належать одній одиниці. Slug і routeId різні, тому обидва. */
export const pageOwnsV4 = (routeId: string, slug: string): string[] => [
  `web/src/app/pages/${routeId}/**`,
  `web/src/app/routes/${slug}/**`,
  `api/app/Pages/${studly(routeId)}/**`,
  `api/routes/pages/${routeId}.php`,
  `api/tests/Feature/Pages/${studly(routeId)}/**`,
  `api/tests/Unit/Pages/${studly(routeId)}/**`,
];
