import type { Generator } from '../../../core/generator.ts';
import { LiteralError, exportedLiteral, type JsLit } from '../../../sources/js-literal.ts';
import { GENERATED_TS, hasRule, resolveLit, tsJson } from './emit.ts';

const NAV_FILE = 'app/app/nav.js';
const TUPLE = ['href', 'icon', 'labelKey', 'perm', 'section'] as const;
const REPORT_TUPLE = ['href', 'labelKey', 'perm'] as const;

function items(v: JsLit, names: readonly string[]): unknown[] {
  if (!Array.isArray(v)) throw new LiteralError('очікувався масив');
  return v.map((it) => {
    const r = resolveLit(it, {});
    if (!Array.isArray(r)) return r;
    return Object.fromEntries(names.flatMap((n, i) => (r[i] === undefined ? [] : [[n, r[i]]])));
  });
}

export const nav: Generator = {
  id: 'nav',
  kinds: ['nav'],
  async generate(inv, _srcRoot, ctx) {
    if (!inv.files.some((f) => f.path === NAV_FILE)) return [];
    let navLit: JsLit | null; let repLit: JsLit | null;
    const text = await ctx.readText(NAV_FILE);
    try { navLit = exportedLiteral(text, 'NAV'); repLit = exportedLiteral(text, 'REPORTS'); }
    catch (e) { ctx.note({ generator: 'nav', source: NAV_FILE, message: (e as Error).message }); return []; }
    if (navLit === null) { ctx.note({ generator: 'nav', source: NAV_FILE, message: 'немає export const NAV' }); return []; }
    const navItems = items(navLit, TUPLE);
    const reports = repLit === null ? [] : items(repLit, REPORT_TUPLE);
    for (const x of [...navItems, ...reports]) if (hasRule(x)) ctx.note({ generator: 'nav', source: NAV_FILE, message: `право пункту задане функцією, її пише власник логіки: ${JSON.stringify(x)}` });
    const body = `${GENERATED_TS}\nexport type NavPerm = string | readonly string[] | null | { readonly rule: string };\n\nexport interface NavItem {\n  readonly href: string;\n  readonly icon?: string;\n  readonly labelKey?: string;\n  readonly label?: string;\n  readonly perm?: NavPerm;\n  readonly section?: string;\n}\n\nexport interface ReportItem { readonly href: string; readonly labelKey: string; readonly perm: NavPerm }\n\nexport const NAV: readonly NavItem[] = ${tsJson(navItems)};\n\nexport const REPORTS: readonly ReportItem[] = ${tsJson(reports)};\n`;
    return [{ path: 'web/src/app/shell/nav.generated.ts', content: body, from: [NAV_FILE] }];
  },
};
