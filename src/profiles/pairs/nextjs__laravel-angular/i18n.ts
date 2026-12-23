import type { Generator } from '../../../core/generator.ts';
import { cmp, tsJson } from './emit.ts';

const DICT_FILE = 'app/i18n/dict.js';

/** Мова оригіналу → ім'я файлу цілі: `ua` у словнику й `uk` у коді мови це одне, але ключ файлу беремо зі словника без перейменувань. */
export const i18n: Generator = {
  id: 'i18n',
  kinds: ['i18n'],
  async generate(inv, _srcRoot, ctx) {
    if (!inv.files.some((f) => f.path === DICT_FILE)) return [];
    const ex = await ctx.evalModule(DICT_FILE);
    const dict = (ex.DICT ?? ex.dict) as Record<string, Record<string, unknown>> | undefined;
    if (dict === undefined || typeof dict !== 'object') { ctx.note({ generator: 'i18n', source: DICT_FILE, message: 'модуль не експортує DICT або dict' }); return []; }
    const from = inv.files.filter((f) => f.kind === 'i18n').map((f) => f.path).sort(cmp);
    const out = [];
    for (const lang of Object.keys(dict).sort(cmp)) {
      const flat = dict[lang]!;
      const bad = Object.entries(flat).filter(([, v]) => typeof v !== 'string').map(([k]) => k);
      if (bad.length > 0) ctx.note({ generator: 'i18n', source: DICT_FILE, message: `${lang}: значення не рядок, ключі ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? '…' : ''}` });
      out.push({ path: `web/src/assets/i18n/${lang}.json`, content: tsJson(flat) + '\n', from });
    }
    return out;
  },
};
