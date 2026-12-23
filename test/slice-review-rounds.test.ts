import test from 'node:test';
import assert from 'node:assert/strict';
import { transitionSlice, MAX_ROUNDS, MAX_REVIEW_ROUNDS, type SliceState } from '../src/core/slice-machine.ts';

const gating = (rounds: number): SliceState => ({ status: 'gating', rounds });
const cases: [string, number, boolean, string][] = [
  ['звичайний провал на останньому колі', MAX_ROUNDS, false, 'blocked'],
  ['звичайний провал до ліміту', MAX_ROUNDS - 1, false, 'REJECTED'],
  ['лише рецензія на колі 3 дає ще кола', MAX_ROUNDS, true, 'REJECTED'],
  ['лише рецензія на межі подовженого ліміту', MAX_REVIEW_ROUNDS, true, 'blocked'],
];
for (const [name, rounds, reviewOnly, status] of cases) {
  test(`verdict REJECTED: ${name}`, () => {
    assert.equal(transitionSlice(gating(rounds), { type: 'verdict', verdict: 'REJECTED', reviewOnly }).status, status);
  });
}
