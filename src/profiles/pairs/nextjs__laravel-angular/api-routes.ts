import type { Generator } from '../../../core/generator.ts';
import { methodsOf } from '../../../sources/nextjs-app-router.ts';
import { cmp, phpFile, phpValue } from './emit.ts';

/** `/api/employee/[id]` → `/api/employee/{id}`. */
export const laravelPath = (route: string): string => route.replace(/\[\.\.\.(.+?)\]/g, '{$1}').replace(/\[(.+?)\]/g, '{$1}');

const LOADER = `use Illuminate\\Support\\Facades\\Route;

/** @var array<string, mixed> $handlers */
$handlers = config('route-handlers', []);

/** @var list<array{path: string, methods: list<string>}> $map */
$map = config('route-map', []);

foreach ($map as $entry) {
    foreach ($entry['methods'] as $method) {
        $handler = $handlers[$method.' '.$entry['path']] ?? static fn () => response()->json(['error' => 'not implemented'], 501);
        Route::match([$method], $entry['path'], $handler);
    }
}`;

export const apiRoutes: Generator = {
  id: 'api-routes',
  kinds: ['api', 'ui'],
  async generate(inv, _srcRoot, ctx) {
    const files = inv.files.filter((f) => f.path.endsWith('/route.js') && (f.kind === 'api' || f.kind === 'ui')).sort((a, b) => cmp(a.path, b.path));
    const entries: { path: string; methods: string[] }[] = [];
    for (const f of files) {
      const route = '/' + f.path.slice('app/'.length, f.path.length - '/route.js'.length);
      const methods = f.methods !== undefined ? [...f.methods] : methodsOf(await ctx.readText(f.path));
      if (methods.length === 0) { ctx.note({ generator: 'api-routes', source: f.path, message: 'обробник не експортує жодного HTTP-методу' }); continue; }
      if (/\[\.\.\./.test(route)) ctx.note({ generator: 'api-routes', source: f.path, message: 'catch-all сегмент потребує where(.*) на маршруті' });
      entries.push({ path: laravelPath(route), methods });
    }
    const from = files.map((f) => f.path);
    entries.sort((a, b) => cmp(a.path, b.path));
    return [
      { path: 'api/config/route-map.php', content: phpFile(`return ${phpValue(entries.map((e) => ({ ...e })))};`), from },
      { path: 'api/routes/generated-routes.php', content: phpFile(LOADER), from: [] },
    ];
  },
};
