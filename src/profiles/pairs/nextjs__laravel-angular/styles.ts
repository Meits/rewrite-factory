import type { Generator } from '../../../core/generator.ts';

/** Дослівна копія: стилі переносяться без змін (рішення 2026-12-21), порівняння за sha256. */
export const styles: Generator = {
  id: 'styles',
  kinds: ['style'],
  async generate(inv, _srcRoot, ctx) {
    const css = inv.files.filter((f) => f.kind === 'style' && f.path === 'app/globals.css');
    return Promise.all(css.map(async (f) => ({ path: 'web/src/styles/globals.css', content: await ctx.readText(f.path), from: [f.path] })));
  },
};
