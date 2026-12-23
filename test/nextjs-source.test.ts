import test from 'node:test';
import assert from 'node:assert/strict';
import { nextjsAppRouter as p } from '../src/sources/nextjs-app-router.ts';
import { extractImports } from '../src/core/import-graph.ts';
import { routeSlug } from '../src/core/inventory.ts';

const classifyCases: [string, string][] = [
  ['app/page.js', 'page'],
  ['app/app/employee/[id]/page.js', 'page'],
  ['app/api/v1/employee/route.js', 'api'],
  ['app/api/v1/helpers.js', 'api-support'],
  ['app/app/Sidebar.js', 'ui'],
  ['app/i18n/T.js', 'ui'],
  ['app/i18n/dict.js', 'i18n'],
  ['app/i18n/sections/employees.js', 'i18n'],
  ['app/app/nav.js', 'nav'],
  ['app/globals.css', 'style'],
  ['app/icon.svg', 'asset'],
  ['lib/data.js', 'lib'],
  ['lib/mcp/tools.js', 'lib'],
  ['db/migrations/0001_init.sql', 'migration'],
  ['db/seed.mjs', 'infra'],
  ['scripts/migrate.mjs', 'infra'],
  ['server.mjs', 'infra'],
  ['middleware.js', 'infra'],
  ['tests/a.test.mjs', 'test'],
  ['tests/fixtures/names.txt', 'test-support'],
  ['tests/alias-hook.mjs', 'test-support'],
  ['agent/agent.mjs', 'agent'],
  ['public/agent/Tracker.exe', 'agent'],
  ['public/logo.png', 'asset'],
  ['docs/tasks/x.md', 'doc'],
  ['README.md', 'doc'],
  ['package.json', 'config'],
  ['next.config.mjs', 'config'],
  ['unknown.bin', 'other'],
];
for (const [path, kind] of classifyCases) test(`classify: ${path} → ${kind}`, () => assert.equal(p.classify(path), kind));

const files = new Set(['lib/a.js', 'lib/b.mjs', 'lib/mcp/index.js', 'app/app/ui.js', 'app/app/home/q.js']);
const resolveCases: [string, string, string | null][] = [
  ['app/app/page.js', '@/lib/a.js', 'lib/a.js'],
  ['app/app/page.js', '@/lib/a', 'lib/a.js'],
  ['app/app/page.js', '@/lib/b', 'lib/b.mjs'],
  ['app/app/page.js', '@/lib/mcp', 'lib/mcp/index.js'],
  ['app/app/home/page.js', './q.js', 'app/app/home/q.js'],
  ['app/app/home/page.js', '../ui.js', 'app/app/ui.js'],
  ['tests/x.test.mjs', '../lib/a.js', 'lib/a.js'],
  ['app/app/page.js', 'react', null],
  ['app/app/page.js', 'node:fs', null],
  ['app/app/page.js', '@/lib/missing.js', null],
];
for (const [from, spec, want] of resolveCases) test(`resolveImport: ${from} ← ${spec}`, () => assert.equal(p.resolveImport(from, spec, (r) => files.has(r)), want));

const routeCases: [string, string, unknown][] = [
  ['app/page.js', '', { route: '/' }],
  ['app/app/page.js', '', { route: '/app' }],
  ['app/app/employee/[id]/page.js', '', { route: '/app/employee/[id]' }],
  ['app/api/x/route.js', 'export async function GET() {}\nexport function POST() {}', { route: '/api/x', methods: ['GET', 'POST'] }],
  ['app/api/x/route.js', 'export const DELETE = async () => {};\nexport const dynamic = "force-dynamic";', { route: '/api/x', methods: ['DELETE'] }],
  ['app/api/x/route.js', 'const h = 1;\nexport { h as PUT, h as helper };', { route: '/api/x', methods: ['PUT'] }],
  ['app/api/x/helpers.js', 'export function GET() {}', null],
  ['lib/a.js', '', null],
];
for (const [path, src, want] of routeCases) test(`routeOf: ${path} ${JSON.stringify(want)}`, () => assert.deepEqual(p.routeOf(path, src), want));

const skipCases: [string, boolean][] = [['node_modules', true], ['.git', true], ['.next', true], ['.env.local', true], ['.env', true], ['.envrc.md', false], ['lib', false], ['.DS_Store', true]];
for (const [name, want] of skipCases) test(`isSkipped: ${name} → ${want}`, () => assert.equal(p.isSkipped(name), want));

const slugCases: [string, string][] = [
  ['/', 'root'], ['/login', 'login'], ['/app', 'app'], ['/app/settings/tags', 'settings-tags'],
  ['/app/employee/[id]', 'employee-id'], ['/app/employee/[id]/stats', 'employee-id-stats'], ['/install/[key]', 'install-key'], ['/stats', 'stats'],
];
for (const [route, want] of slugCases) test(`routeSlug: ${route} → ${want}`, () => assert.equal(routeSlug(route), want));

const importCases: [string, string, string[]][] = [
  ['static', "import a from './a.js';\nimport { b, c } from \"@/lib/b.js\";", ['./a.js', '@/lib/b.js']],
  ['side-effect', "import './globals.css';", ['./globals.css']],
  ['multiline', "import {\n  x,\n  y,\n} from '../x.js';", ['../x.js']],
  ['re-export', "export * from './a.js';\nexport { z } from './z.js';", ['./a.js', './z.js']],
  ['dynamic literal', "const m = await import('../lib/m.js');", ['../lib/m.js']],
  ['dynamic expression ігнорується', 'await import(`../lib/${name}.js`);', []],
  ['require', "const x = require('./x.cjs');", ['./x.cjs']],
  ['закоментований', "// import a from './a.js';\n/* import b from './b.js'; */\nimport c from './c.js';", ['./c.js']],
  ['дублікати', "import a from './a.js';\nimport { b } from './a.js';", ['./a.js']],
];
for (const [name, src, want] of importCases) test(`extractImports: ${name}`, () => assert.deepEqual(extractImports(src), want));
