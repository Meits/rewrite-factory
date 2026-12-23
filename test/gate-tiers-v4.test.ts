import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tiersFor, type UnitKind } from '../src/core/gate-tiers.ts';
import { scopeForUnit } from '../src/shell/scope-v2.ts';
import type { Control } from '../src/gates/context.ts';
import type { RouteUnit, Unit } from '../src/core/units.ts';

const FULL = ['G0', 'GO', 'GM', 'G1', 'G2', 'GQ', 'GD', 'G3', 'G4', 'G4w', 'GT', 'GV', 'G5', 'G6', 'G7', 'GR', 'GA', 'G8', 'GS', 'G9'];

const tiers: { kind: UnitKind; v4?: boolean; hard: string[]; advisory: string[] }[] = [
  { kind: 'route', v4: true, hard: ['G0', 'GO', 'G1', 'G2', 'GQ', 'GT', 'GV'], advisory: ['GM', 'G5'] },
  { kind: 'route', hard: ['G0', 'GO', 'G1', 'G2', 'GQ', 'G5', 'G6', 'G7', 'GR', 'GA'], advisory: ['GM', 'G9'] },
  { kind: 'context', v4: true, hard: ['G0', 'GO', 'G1', 'G2', 'GQ', 'G4'], advisory: ['GM', 'G3', 'G9'] },
  { kind: 'foundation', v4: true, hard: ['G0', 'G1', 'G2', 'GQ', 'GD'], advisory: [] },
  { kind: 'shared-ui', v4: true, hard: ['G0', 'GO', 'G1', 'G2', 'GQ'], advisory: ['GM', 'G5', 'G6', 'G7', 'GA', 'G9'] },
  { kind: 'integration', v4: true, hard: FULL.filter((g) => ['G0', 'G1', 'G2', 'GQ', 'GT', 'GV', 'GR', 'G4'].includes(g)), advisory: FULL.filter((g) => !['G0', 'G1', 'G2', 'GQ', 'GT', 'GV', 'GR', 'G4', 'G8', 'GS'].includes(g)) },
  { kind: 'integration', hard: FULL.filter((g) => g !== 'G8' && g !== 'GS' && g !== 'GV' && g !== 'GT'), advisory: [] },
];
for (const c of tiers) {
  test(`tiersFor: ${c.kind}, v4=${c.v4 === true}`, () => {
    const t = tiersFor(c.kind, FULL, { hasWrites: false, ...(c.v4 === undefined ? {} : { v4: c.v4 }) });
    const expectHard = c.kind === 'integration' ? c.hard : c.hard.filter((g) => FULL.includes(g));
    assert.deepEqual([...t.hard].sort(), [...expectHard].sort());
    assert.deepEqual([...t.advisory].sort(), [...c.advisory].sort());
  });
}

test('tiersFor: v4 route не містить G6, G7, GA, GR, G9 ні там, ні там', () => {
  const t = tiersFor('route', FULL, { hasWrites: true, v4: true });
  for (const g of ['G6', 'G7', 'GA', 'GR', 'G9']) assert.ok(!t.hard.includes(g) && !t.advisory.includes(g), g);
});

test('tiersFor: без GV у full його не з’являється', () => {
  assert.ok(!tiersFor('route', FULL.filter((g) => g !== 'GV'), { hasWrites: false, v4: true }).hard.includes('GV'));
});

test('tiersFor: GT жорсткий на сторінці v4 й INTEGRATION v4, не діє без v4 і в інших видах', () => {
  assert.ok(tiersFor('route', FULL, { hasWrites: false, v4: true }).hard.includes('GT'));
  assert.ok(tiersFor('integration', FULL, { hasWrites: false, v4: true }).hard.includes('GT'));
  for (const kind of ['route', 'integration', 'context', 'foundation', 'shared-ui'] as const) {
    const t = tiersFor(kind, FULL, { hasWrites: true });
    assert.ok(!t.hard.includes('GT') && !t.advisory.includes('GT'), kind);
  }
  assert.ok(!tiersFor('route', FULL.filter((g) => g !== 'GT'), { hasWrites: false, v4: true }).hard.includes('GT'));
});

const load = { id: 'load', actions: [] };
const slice = (role: string) => ({ id: `${role}.app-home`, route: '/app/home', states: [load] });
const mk = (ids: string[]) => ({ dir: '/c', manifest: { visibleViewports: [375, 768, 1440] }, catalog: { version: 1, slices: ids.map((r) => slice(r)) } }) as unknown as Control;
const route = (roles: string[]): RouteUnit => ({ id: 'route:app-home', kind: 'route', routeId: 'app-home', route: '/app/home', primaryRole: roles[0]!,
  roles: roles.map((r) => ({ role: r, expect: 'render' as const })), states: [load], contexts: [], owns: [], dependsOn: [] });

const scopes: { name: string; roles: string[]; slices: string[] }[] = [
  { name: 'superadmin серед ролей: лише він', roles: ['owner', 'superadmin', 'admin'], slices: ['superadmin.app-home'] },
  { name: 'без superadmin: перша роль render', roles: ['owner', 'admin'], slices: ['owner.app-home'] },
];
for (const c of scopes) {
  test(`scopeForUnit v4: ${c.name}`, () => {
    const s = scopeForUnit(route(c.roles) as Unit, mk(c.roles), FULL, { v4: true });
    assert.deepEqual(s.control.catalog.slices.map((x) => x.id), c.slices);
    assert.deepEqual([...s.control.manifest.visibleViewports], [1440]);
    assert.equal(s.liveReference, true);
    assert.equal(s.v4, true);
    assert.ok(s.expected.includes('GV') && !s.expected.includes('G5'));
    assert.deepEqual([...(s.advisory ?? [])].sort(), ['G5', 'GM']);
  });
}

test('scopeForUnit: без v4 поведінка не змінилась', () => {
  const s = scopeForUnit(route(['owner', 'superadmin']) as Unit, mk(['owner', 'superadmin']), FULL);
  assert.equal(s.liveReference, undefined);
  assert.equal(s.v4, undefined);
  assert.deepEqual(s.control.catalog.slices.map((x) => x.id), ['owner.app-home', 'superadmin.app-home']);
  assert.ok(!s.expected.includes('GV'));
});

test('scopeForUnit v4: integration містить GV і прапорець v4', () => {
  const s = scopeForUnit({ id: 'integration', kind: 'integration', dependsOn: [] } as Unit, mk(['superadmin']), FULL, { v4: true });
  assert.ok(s.expected.includes('GV'));
  assert.equal(s.v4, true);
  assert.equal(s.liveReference, true);
  assert.deepEqual(s.advisory, FULL.filter((g) => !['G0', 'G1', 'G2', 'GQ', 'GT', 'GV', 'GR', 'G4', 'G8', 'GS', 'G5', 'G6', 'G7', 'GA', 'G9'].includes(g)));
});
