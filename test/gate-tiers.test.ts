import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tiersFor, type UnitKind } from '../src/core/gate-tiers.ts';

const FULL = ['G0', 'G1', 'G2', 'GQ', 'GM', 'GD', 'GO', 'G3', 'G4', 'G4w', 'G5', 'G6', 'G7', 'GA', 'GR', 'G8', 'GS', 'G9'];

const cases: { kind: UnitKind; hasWrites: boolean; hard: string[]; advisory: string[] }[] = [
  { kind: 'foundation', hasWrites: true, hard: ['G0', 'G1', 'G2', 'GQ', 'GD'], advisory: [] },
  { kind: 'context', hasWrites: true, hard: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G4', 'G4w'], advisory: ['GM', 'G3', 'G9'] },
  { kind: 'context', hasWrites: false, hard: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G4'], advisory: ['GM', 'G3', 'G9'] },
  { kind: 'route', hasWrites: true, hard: ['G0', 'G1', 'G2', 'GQ', 'GO', 'G5', 'G6', 'G7', 'GA', 'GR'], advisory: ['GM', 'G9'] },
  { kind: 'shared-ui', hasWrites: true, hard: ['G0', 'G1', 'G2', 'GQ', 'GO'], advisory: ['GM', 'G5', 'G6', 'G7', 'GA', 'G9'] },
  { kind: 'integration', hasWrites: true, hard: FULL.filter((g) => g !== 'G8' && g !== 'GS'), advisory: [] },
];
for (const c of cases) {
  test(`tiersFor: ${c.kind}, writes=${c.hasWrites}`, () => {
    const t = tiersFor(c.kind, FULL, { hasWrites: c.hasWrites });
    assert.deepEqual([...t.hard], c.hard);
    assert.deepEqual([...t.advisory], c.advisory);
    assert.equal(t.hard.some((g) => t.advisory.includes(g)), false, 'ворота не можуть бути в обох ярусах');
  });
}

test('tiersFor: ворота поза профілем відкидаються', () => {
  const t = tiersFor('context', ['G0', 'G9'], { hasWrites: true });
  assert.deepEqual([[...t.hard], [...t.advisory]], [['G0'], ['G9']]);
});
