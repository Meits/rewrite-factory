import type { RouteInfo, SourceKind, SourceProfile } from './types.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const CODE_EXT = /\.(?:m?[jt]sx?|cjs)$/;
const ROOT_CONFIG = new Set(['package.json', 'package-lock.json', 'jsconfig.json', 'tsconfig.json', 'next.config.mjs', 'next.config.js', 'deploy.json', '.nvmrc', '.gitignore']);
const ROOT_INFRA = new Set(['server.mjs', 'middleware.js', 'instrumentation.js']);
/** Файли `.env*` містять секрети: інвентар не має їх читати навіть для хешу. */
const SECRET_NAME = /^\.env(?:\.|$)/;
const SKIP_NAMES = new Set(['node_modules', '.git', '.next', '.claude', '.DS_Store', 'coverage', 'dist', '.turbo', '.cache']);

const baseName = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1);

function classify(rel: string): SourceKind {
  const name = baseName(rel);
  if (rel.startsWith('tests/')) return /\.test\.[^./]+$/.test(name) ? 'test' : 'test-support';
  if (rel.startsWith('agent/') || rel.startsWith('public/agent/')) return 'agent';
  if (rel.startsWith('public/')) return 'asset';
  if (rel.startsWith('docs/') || (!rel.includes('/') && name.endsWith('.md'))) return 'doc';
  if (rel.startsWith('db/migrations/') && name.endsWith('.sql')) return 'migration';
  if (rel.startsWith('db/')) return 'infra';
  if (rel.startsWith('lib/')) return 'lib';
  if (rel.startsWith('scripts/') || ROOT_INFRA.has(rel)) return 'infra';
  if (rel.startsWith('app/')) {
    if (name === 'page.js') return 'page';
    if (rel.startsWith('app/api/')) return name === 'route.js' ? 'api' : 'api-support';
    if (rel === 'app/i18n/dict.js' || rel.startsWith('app/i18n/sections/')) return 'i18n';
    if (rel === 'app/app/nav.js') return 'nav';
    if (name.endsWith('.css')) return 'style';
    if (CODE_EXT.test(name)) return 'ui';
    return 'asset';
  }
  if (ROOT_CONFIG.has(rel)) return 'config';
  return 'other';
}

function resolveImport(fromRel: string, spec: string, exists: (rel: string) => boolean): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = spec.slice(2);
  else if (spec.startsWith('./') || spec.startsWith('../')) base = normalize(dirOf(fromRel) + '/' + spec);
  else return null;
  base = normalize(base);
  for (const cand of [base, `${base}.js`, `${base}.mjs`, `${base}/index.js`, `${base}/index.mjs`]) if (exists(cand)) return cand;
  return null;
}

const dirOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

function normalize(p: string): string {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/** Методи, експортовані обробником: `export function GET`, `export const POST =`, `export { PUT, DELETE }`. */
export function methodsOf(source: string): string[] {
  const found = new Set<string>();
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|var)\s+([A-Z]+)\b/gm)) if (HTTP_METHODS.includes(m[1]!)) found.add(m[1]!);
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1]!.split(',')) {
      const exported = part.trim().split(/\s+as\s+/).pop() ?? '';
      if (HTTP_METHODS.includes(exported)) found.add(exported);
    }
  }
  return HTTP_METHODS.filter((x) => found.has(x));
}

function routeOf(rel: string, source: string): RouteInfo | null {
  const kind = classify(rel);
  if (kind !== 'page' && !(kind === 'api')) return null;
  const dir = dirOf(rel).replace(/^app(?:\/|$)/, '');
  const route = '/' + dir;
  return kind === 'api' ? { route, methods: methodsOf(source) } : { route };
}

export const nextjsAppRouter: SourceProfile = {
  name: 'nextjs-app-router',
  isSkipped: (name) => SKIP_NAMES.has(name) || SECRET_NAME.test(name),
  classify,
  resolveImport,
  routeOf,
};
