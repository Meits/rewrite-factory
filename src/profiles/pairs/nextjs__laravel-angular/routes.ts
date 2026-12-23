import type { Generator } from '../../../core/generator.ts';
import type { ContextUnit, RouteUnit, Unit } from '../../../core/units.ts';
import { LiteralError, callArguments, type JsLit } from '../../../sources/js-literal.ts';
import { GENERATED_TS, cmp, hasEither, hasRule, resolveLit, studly, tsJson } from './emit.ts';
import { PERMISSIONS_FILE } from './permissions.ts';

/** `/app/employee/[id]` → `app/employee/:id`; `/` → ``. Catch-all в Angular без matcher не виразити, тому він `**` з приміткою. */
export function angularPath(route: string): { path: string; catchAll: boolean } {
  let catchAll = false;
  const segs = route.split('/').filter((s) => s !== '').map((s) => {
    const m = /^\[(\.\.\.)?(.+?)\]$/.exec(s);
    if (m === null) return s;
    if (m[1] !== undefined) { catchAll = true; return '**'; }
    return `:${m[2]}`;
  });
  return { path: segs.join('/'), catchAll };
}

export const routeSlugOf = (route: string): string => {
  const s = route.split('/').filter((x) => x !== '').map((x) => x.replace(/^\[(?:\.\.\.)?(.*)\]$/, '$1')).join('-');
  return s === '' ? 'root' : s;
};

/** Куди генератор веде маршрут: slug теки, клас сторінки і файл входу. */
export const routeEntryOf = (route: string): { slug: string; cls: string; file: string } => {
  const slug = routeSlugOf(route);
  return { slug, cls: `${studly(slug)}Page`, file: `web/src/app/routes/${slug}/${slug}.page.ts` };
};

/**
 * Шаблон маршруту оригіналу (`/app/employee/[id]`) для конкретного маршруту з каталогу (`/app/employee/1`).
 * Роутер згенеровано з шаблонів, тож файл входу сторінки рахується з шаблону; без збігу повертається сам маршрут.
 */
export function patternRouteOf(route: string, patterns: readonly string[]): string {
  if (patterns.includes(route)) return route;
  const segs = route.split('/').filter((x) => x !== '');
  const dyn = (x: string): boolean => /^\[(?!\.\.\.).+\]$/.test(x);
  const fits = patterns
    .map((p) => ({ p, ps: p.split('/').filter((x) => x !== '') }))
    .filter(({ ps }) => ps.length === segs.length && ps.every((x, i) => x === segs[i] || dyn(x)))
    .sort((a, b) => a.ps.filter(dyn).length - b.ps.filter(dyn).length || (a.p < b.p ? -1 : 1));
  return fits[0]?.p ?? route;
}

/** Літеральні сегменти перед параметричними: Angular бере перший збіг, тож `employee/new` мусить стояти раніше за `employee/:id`. */
function order(a: string, b: string): number {
  const x = a.split('/'); const y = b.split('/');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    const px = x[i]!.startsWith(':') || x[i] === '**'; const py = y[i]!.startsWith(':') || y[i] === '**';
    if (px !== py) return px ? 1 : -1;
    if (x[i] !== y[i]) return cmp(x[i]!, y[i]!);
  }
  return 0;
}

/**
 * Файл входу сторінки-заглушки. Клас із суфіксом Component (правило component-class-suffix) і реекспорт під іменем,
 * яке імпортує роутер; виконавець одиниці заміняє тіло, не чіпаючи ім'я експорту.
 */
export function pageStub(route: string): string {
  const { slug, cls } = routeEntryOf(route);
  const comp = `${cls}Component`;
  return `import { ChangeDetectionStrategy, Component } from '@angular/core';

@Component({
  selector: 'app-route-stub-${slug}',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '<p>Сторінку ще не перенесено</p>',
})
export class ${comp} {}

export { ${comp} as ${cls} };
`;
}

export const routes: Generator = {
  id: 'routes',
  kinds: ['page'],
  async generate(inv, _srcRoot, ctx) {
    const pages = inv.files.filter((f) => f.kind === 'page' && f.route !== undefined);
    let consts: Record<string, unknown> = {};
    if (inv.files.some((f) => f.path === PERMISSIONS_FILE)) {
      const ex = await ctx.evalModule(PERMISSIONS_FILE);
      consts = Object.fromEntries(Object.entries(ex).filter(([k, v]) => k.startsWith('PERM_') && typeof v === 'string'));
    }
    const rows: { path: string; slug: string; route: string; data: Record<string, unknown>; src: string }[] = [];
    for (const p of pages) {
      const { path, catchAll } = angularPath(p.route!);
      if (catchAll) ctx.note({ generator: 'routes', source: p.path, message: 'catch-all сегмент: потрібен matcher, у файлі `**`' });
      const data: Record<string, unknown> = {};
      let args: JsLit[] | null = null;
      try { args = callArguments(await ctx.readText(p.path), 'guardPage'); }
      catch (e) { ctx.note({ generator: 'routes', source: p.path, message: `guardPage: ${e instanceof LiteralError ? e.message : String(e)}` }); }
      if (args !== null) {
        const perm = args[0] === undefined ? undefined : resolveLit(args[0], consts);
        const section = args[1] === undefined ? undefined : resolveLit(args[1], consts);
        if (hasEither(args[0])) ctx.note({ generator: 'routes', source: p.path, message: 'право залежить від умови під час виконання: у data взято об\'єднання обох гілок, точну умову пише власник екрана' });
        if (perm !== undefined) data.perm = perm;
        if (section !== undefined) data.section = section;
        if (hasRule(data)) ctx.note({ generator: 'routes', source: p.path, message: `право задане невідомим ідентифікатором: ${JSON.stringify(data)}` });
      }
      rows.push({ path, slug: routeSlugOf(p.route!), route: p.route!, data, src: p.path });
    }
    const dup = new Map<string, string>();
    for (const r of rows) { const o = dup.get(r.path); if (o !== undefined) ctx.note({ generator: 'routes', source: r.src, message: `шлях ${r.path} збігається з ${o}` }); else dup.set(r.path, r.src); }
    rows.sort((a, b) => order(a.path, b.path) || cmp(a.src, b.src));
    const entries = rows.map((r) => {
      const cls = `${studly(r.slug)}Page`;
      const data = Object.keys(r.data).length === 0 ? '' : `\n    data: ${tsJson(r.data).replace(/\n/g, '\n    ')},`;
      return `  {\n    path: ${JSON.stringify(r.path)},\n    loadComponent: () => import('./routes/${r.slug}/${r.slug}.page').then((m) => m.${cls}),${data}\n  },`;
    });
    const body = `${GENERATED_TS}import type { Routes } from '@angular/router';\n\nexport const GENERATED_ROUTES: Routes = [\n${entries.join('\n')}\n];\n`;
    const stubs = new Map<string, { route: string; src: string }>();
    for (const r of rows) if (!stubs.has(r.slug)) stubs.set(r.slug, { route: r.route, src: r.src });
    return [
      { path: 'web/src/app/app.routes.generated.ts', content: body, from: rows.map((r) => r.src) },
      ...[...stubs.values()].map((s) => ({ path: routeEntryOf(s.route).file, content: pageStub(s.route), from: [s.src] })),
    ];
  },
};

export const ROLE_GUARD_FILE = 'web/src/app/core/role.guard.ts';
export const APP_ROUTES_FILE = 'web/src/app/app.routes.ts';
export const FOUNDATION_REQUESTS_FILE = '.factory/requests/foundation.md';

export const ROLE_NOT_PROVIDED = 'роль не надано: її має надати контекст авторизації';

/** Типова фабрика токена кидає, а не повертає `null`: інакше відсутній провайдер виглядав би як «усім відмовлено». */
export const roleGuardSource = (): string => `${GENERATED_TS}import { inject, InjectionToken } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';

export const CURRENT_ROLE = new InjectionToken<() => string | null>('CURRENT_ROLE', {
  providedIn: 'root',
  factory: () => () => {
    throw new Error(${JSON.stringify(ROLE_NOT_PROVIDED)});
  },
});

export function roleGuard(roles: readonly string[], redirectTo?: string): CanActivateFn {
  return () => {
    const role = inject(CURRENT_ROLE)();
    if (role !== null && roles.includes(role)) return true;
    return redirectTo === undefined ? false : inject(Router).parseUrl(redirectTo);
  };
}
`;

export interface SessionOwner { readonly unit: string | null; readonly reason: string }

const AUTH_SEG = /(^|[/_.-])auth([/_.-]|$)/i;
const LOGIN_ROUTE = /(^|\/)(login|signin|sign-in|auth)(\/|$)/i;

/**
 * Контекст, що володіє сесією: той, у чиїх `owns` є каталог `auth`, або той, на який посилаються сторінки входу.
 * Два різні кандидати чи жодного дають «не визначено»: обирати між ними не можна.
 */
export function sessionOwnerOf(units: readonly Unit[]): SessionOwner {
  const ctxs = units.filter((u): u is ContextUnit => u.kind === 'context');
  const byOwns = ctxs.filter((c) => AUTH_SEG.test(c.name) || c.owns.some((o) => AUTH_SEG.test(o))).map((c) => c.id);
  const ids = new Set(ctxs.map((c) => c.id));
  const byLogin = units.filter((u): u is RouteUnit => u.kind === 'route' && LOGIN_ROUTE.test(u.entryRoute ?? u.route))
    .flatMap((u) => u.contexts.map((c) => (c.startsWith('context:') ? c : `context:${c}`))).filter((id) => ids.has(id));
  const all = [...new Set([...byOwns, ...byLogin])].sort(cmp);
  if (all.length === 1) return { unit: all[0]!, reason: byOwns.length > 0 ? 'у owns є каталог auth' : 'на нього посилається сторінка входу' };
  return { unit: null, reason: all.length === 0 ? 'у каталозі немає контексту з auth в owns і немає сторінки входу з контекстом' : `кілька кандидатів: ${all.join(', ')}` };
}

export interface RouterFromCatalog { readonly routes: string; readonly guard: string; readonly requests: string }

/**
 * Роутер за каталогом: на кожен шаблон маршруту одна лінива сторінка, guard зі списком ролей `expect: render`.
 * Куди ведуть ролі з `denied`, береться лише з `redirects` (ключ `роль.маршрут`, знімки еталона); невідоме або неоднозначне
 * лишається без перенаправлення й потрапляє в запит foundation. `units` — вихід `withV4Owns`: дублі шаблону вже склеєно.
 */
export function routerFromCatalog(units: readonly RouteUnit[], redirects: Readonly<Record<string, string>> = {}, catalogUnits: readonly Unit[] = []): RouterFromCatalog {
  const rows = units.map((u) => {
    const template = u.entryRoute ?? u.route;
    const { slug, cls } = routeEntryOf(template);
    const render = [...new Set(u.roles.filter((r) => r.expect === 'render').map((r) => r.role))].sort(cmp);
    const denied = u.roles.filter((r) => r.expect === 'denied').map((r) => r.role);
    const targets = [...new Set(denied.map((r) => redirects[`${r}.${u.routeId}`]).filter((x): x is string => x !== undefined))];
    return { id: u.id, path: angularPath(template).path, slug, cls, render, denied, redirect: targets.length === 1 && targets[0] !== undefined && denied.every((r) => redirects[`${r}.${u.routeId}`] !== undefined) ? targets[0] : undefined, targets };
  }).sort((a, b) => order(a.path, b.path) || cmp(a.id, b.id));
  const entries = rows.map((r) => {
    const guard = r.render.length === 0 ? '' : `\n    canActivate: [roleGuard(${JSON.stringify(r.render)}${r.redirect === undefined ? '' : `, ${JSON.stringify(r.redirect)}`})],`;
    return `  {\n    path: ${JSON.stringify(r.path)},${guard}\n    loadComponent: () => import('./routes/${r.slug}/${r.slug}.page').then((m) => m.${r.cls}),\n  },`;
  });
  const routes = `${GENERATED_TS}import type { Routes } from '@angular/router';\nimport { roleGuard } from './core/role.guard';\n\nexport const APP_ROUTES: Routes = [\n${entries.join('\n')}\n];\n`;
  const open = rows.filter((r) => r.denied.length > 0 && r.redirect === undefined);
  const noRoles = rows.filter((r) => r.render.length === 0);
  const owner = sessionOwnerOf(catalogUnits);
  const requests = [
    '# Запити foundation: роутер',
    '',
    ...(open.length > 0 ? ['Маршрути, де ролі з відмовою не мають однозначного перенаправлення в знімках еталона (guard повертає `false`, бо куди вести, не відомо):', '',
      ...open.map((r) => `- \`${r.path || '/'}\` (${r.id}): ролі з відмовою ${r.denied.join(', ')}; цілі в еталоні: ${r.targets.length === 0 ? 'немає' : r.targets.join(', ')}`), ''] : []),
    ...(noRoles.length > 0 ? ['Маршрути без жодної ролі `render` у каталозі (guard не додано):', '', ...noRoles.map((r) => `- \`${r.path || '/'}\` (${r.id})`), ''] : []),
    '## Джерело ролі',
    '',
    `Адресат: ${owner.unit ?? `не визначено (${owner.reason})`}${owner.unit === null ? '' : ` (${owner.reason})`}.`,
    '',
    `\`${ROLE_GUARD_FILE}\` оголошує токен \`CURRENT_ROLE\` (\`() => string | null\`) з типовою фабрикою, що кидає «${ROLE_NOT_PROVIDED}». Потрібен провайдер токена в \`app.config.ts\`, що повертає роль поточної сесії або \`null\` без входу. Фундамент його не пише: сесією володіє контекст адресата.`,
    '',
  ].join('\n');
  return { routes, guard: roleGuardSource(), requests };
}
