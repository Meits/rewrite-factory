import type { Generator } from '../../../core/generator.ts';
import { cmp, phpFile } from './emit.ts';

const API_PHP = phpFile(`// Кожен модуль кладе свої маршрути у власний файл; спільний перелік модулі правити не можуть, тому файли підхоплюються самі.
$routeFiles = array_merge(
    glob(app_path('*/Http/routes.php')) ?: [],
    glob(base_path('routes/contexts/*.php')) ?: [],
    glob(base_path('routes/pages/*.php')) ?: [],
);
sort($routeFiles);
foreach ($routeFiles as $routeFile) {
    require $routeFile;
}`);

const proxyEntry = { target: 'http://localhost:8000', secure: false, changeOrigin: false };

/** Обробники `/<сегмент>/[ключ]` поза `/api` (вхід за ключем) мусять дійти до api, тож проксуються рівно один сегмент. */
export function keyedPaths(routeFiles: readonly string[]): string[] {
  const out = new Set<string>();
  for (const f of routeFiles) {
    const m = /^app\/(?!api\/)([^/[]+)\/\[[^/.\]][^/\]]*\]\/route\.js$/.exec(f);
    if (m !== null) out.add(`/${m[1]}/*`);
  }
  return [...out].sort(cmp);
}

export const scaffold: Generator = {
  id: 'scaffold',
  kinds: ['ui', 'api'],
  async generate(inv) {
    const handlers = inv.files.filter((f) => f.path.endsWith('/route.js') && (f.kind === 'api' || f.kind === 'ui')).map((f) => f.path);
    const keyed = keyedPaths(handlers);
    const proxy: Record<string, unknown> = { '/api': proxyEntry, '/health': proxyEntry };
    for (const k of keyed) proxy[k] = proxyEntry;
    return [
      { path: 'api/routes/api.php', content: API_PHP, from: [] },
      { path: 'web/proxy.conf.json', content: JSON.stringify(proxy, null, 2) + '\n', from: handlers.filter((h) => keyedPaths([h]).length > 0) },
    ];
  },
};
