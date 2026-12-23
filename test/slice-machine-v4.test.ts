import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ROUNDS, MAX_ROUNDS_PAGE_V4, newSlice, transitionSlice, transitionSliceWith, type SliceState, type TransitionOpts } from '../src/core/slice-machine.ts';
import { readyUnits } from '../src/core/run-machine-v2.ts';
import type { Unit } from '../src/core/units.ts';

const round = (s: SliceState, opts: TransitionOpts, verdict: 'REJECTED' | 'NOT_EARNED' = 'REJECTED'): SliceState => {
  let x = s;
  if (x.status === 'todo') x = transitionSlice(x, { type: 'start' });
  else x = transitionSlice(x, { type: 'retry' });
  x = transitionSlice(transitionSlice(x, { type: 'submit' }), { type: 'gate_start' });
  return transitionSliceWith(x, { type: 'verdict', verdict }, opts);
};

const cases: { name: string; opts: TransitionOpts; limit: number; last: string }[] = [
  { name: 'v4: сторінка', opts: { maxRounds: MAX_ROUNDS_PAGE_V4, parkInsteadOfBlock: true }, limit: 2, last: 'parked' },
  { name: 'без v4', opts: {}, limit: MAX_ROUNDS, last: 'blocked' },
];
for (const c of cases) {
  for (const verdict of ['REJECTED', 'NOT_EARNED'] as const) {
    test(`${c.name}: ${c.limit} раунди до ${c.last} (${verdict})`, () => {
      let s = newSlice();
      for (let n = 1; n < c.limit; n++) { s = round(s, c.opts, verdict); assert.equal(s.status, verdict, `раунд ${n} ще не остаточний`); }
      s = round(s, c.opts, verdict);
      assert.equal(s.status, c.last); assert.equal(s.rounds, c.limit);
    });
  }
}

test('ACCEPTED у другому раунді v4 лишається ACCEPTED', () => {
  const o = { maxRounds: 2, parkInsteadOfBlock: true };
  const s = round(newSlice(), o);
  const x = transitionSliceWith(transitionSlice(transitionSlice(transitionSlice(s, { type: 'retry' }), { type: 'submit' }), { type: 'gate_start' }), { type: 'verdict', verdict: 'ACCEPTED' }, o);
  assert.equal(x.status, 'ACCEPTED');
});

test('park: з будь-якого незавершеного стану; з ACCEPTED, blocked і parked заборонено', () => {
  for (const status of ['todo', 'STALE', 'in-progress', 'candidate', 'gating', 'REJECTED', 'NOT_EARNED'] as const) assert.equal(transitionSlice({ status, rounds: 1 }, { type: 'park' }).status, 'parked', status);
  for (const status of ['ACCEPTED', 'blocked', 'parked'] as const) assert.throws(() => transitionSlice({ status, rounds: 1 }, { type: 'park' }), /незаконний перехід/);
});

test('revive повертає parked у роботу, інші стани ні; раунди зберігаються', () => {
  assert.deepEqual(transitionSlice({ status: 'parked', rounds: 2 }, { type: 'revive' }), { status: 'in-progress', rounds: 2 });
  assert.throws(() => transitionSlice({ status: 'blocked', rounds: 3 }, { type: 'revive' }), /незаконний перехід/);
});

test('parked не вважається прийнятим для залежностей і не бере участі в черзі', () => {
  const u = (id: string, dependsOn: string[]): Unit => ({ id, kind: 'route', routeId: id, route: `/${id}`, primaryRole: 'a', roles: [], states: [], contexts: [], owns: [], dependsOn });
  const units = [u('a', []), u('b', ['a'])];
  assert.deepEqual(readyUnits(units, (id) => (id === 'a' ? 'parked' : 'todo')), []);
});
