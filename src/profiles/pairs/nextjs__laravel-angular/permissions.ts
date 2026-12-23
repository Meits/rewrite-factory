import type { Generator } from '../../../core/generator.ts';
import { GENERATED_TS, phpFile, phpValue, tsJson } from './emit.ts';

export const PERMISSIONS_FILE = 'lib/permissions.js';
/** Лише дані; предикати й логіка (`hasPermission`, фільтри видимості) лишаються Identity. */
const DATA = ['ROLES', 'ROLE_DEFAULTS', 'SECTIONS', 'FULL_ACCESS_ROLES', 'ROLE_EXCLUDED_FEATURES'] as const;

export const permissions: Generator = {
  id: 'permissions',
  kinds: ['lib'],
  async generate(inv, _srcRoot, ctx) {
    if (!inv.files.some((f) => f.path === PERMISSIONS_FILE)) return [];
    const ex = await ctx.evalModule(PERMISSIONS_FILE);
    const data: Record<string, unknown> = {};
    for (const k of DATA) {
      if (ex[k] === undefined) ctx.note({ generator: 'permissions', source: PERMISSIONS_FILE, message: `експорт ${k} відсутній або не серіалізується` });
      else data[k] = ex[k];
    }
    const consts = Object.fromEntries(Object.entries(ex).filter(([k, v]) => k.startsWith('PERM_') && typeof v === 'string'));
    const keys = (c: Record<string, unknown>): Record<string, unknown> => ({ ...c });
    const php = {
      roles: data.ROLES ?? [], defaults: data.ROLE_DEFAULTS ?? {}, sections: data.SECTIONS ?? [],
      fullAccessRoles: data.FULL_ACCESS_ROLES ?? [], roleExcludedFeatures: data.ROLE_EXCLUDED_FEATURES ?? [], constants: keys(consts),
    };
    const ts = `${GENERATED_TS}\nexport const ROLES = ${tsJson(php.roles)} as const;\n\nexport const ROLE_DEFAULTS: Readonly<Record<string, readonly string[]>> = ${tsJson(php.defaults)};\n\nexport const SECTIONS = ${tsJson(php.sections)} as const;\n\nexport const FULL_ACCESS_ROLES = ${tsJson(php.fullAccessRoles)} as const;\n\nexport const ROLE_EXCLUDED_FEATURES = ${tsJson(php.roleExcludedFeatures)} as const;\n\nexport const PERMISSION_CONSTANTS = ${tsJson(php.constants)} as const;\n`;
    return [
      { path: 'api/config/permissions.php', content: phpFile(`return ${phpValue(php)};`), from: [PERMISSIONS_FILE] },
      { path: 'web/src/app/core/permissions.generated.ts', content: ts, from: [PERMISSIONS_FILE] },
    ];
  },
};
