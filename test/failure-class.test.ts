import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAILURE_TABLE, InfraError, causeOf, classifyExec, classifyThrown, type FailureSignal } from '../src/core/failure-class.ts';
import { decide, type GateResult } from '../src/core/verdict.ts';
import { parseGateResult } from '../src/core/gate-result.ts';

const infra: FailureSignal[] = ['binary-missing', 'docker-failed', 'pg-restore-failed', 'port-unavailable', 'browser-start-failed', 'browser-hang', 'deadline', 'control-unreadable'];
const candidate: FailureSignal[] = ['build-exit', 'tests-exit', 'lint-exit', 'tool-timeout', 'server-not-ready'];

test('таблиця класифікації: кожен сигнал має причину, і вона така, як записана в плані', () => {
  for (const s of infra) assert.equal(causeOf(s), 'infra', s);
  for (const s of candidate) assert.equal(causeOf(s), 'candidate', s);
  assert.equal(Object.keys(FAILURE_TABLE).length, infra.length + candidate.length);
});

const thrown: [string, unknown, FailureSignal | undefined][] = [
  ['spawn ENOENT з кодом', Object.assign(new Error('spawn /opt/x/phpstan ENOENT'), { code: 'ENOENT' }), 'binary-missing'],
  ['spawn ENOENT лише в тексті', new Error('Error: spawn composer ENOENT'), 'binary-missing'],
  ['docker run', new Error('docker run: Cannot connect to the Docker daemon'), 'docker-failed'],
  ['pg_restore', new Error('pg_restore: код 1: relation exists'), 'pg-restore-failed'],
  ['зайнятий порт', new Error('listen EADDRINUSE: address already in use 127.0.0.1:4000'), 'port-unavailable'],
  ['Chrome не стартував', new Error("browserType.launch: Executable doesn't exist at /x/chrome"), 'browser-start-failed'],
  ['Chrome завис', new Error('page.goto: Navigation timeout of 30000 ms exceeded'), 'browser-hang'],
  ['явний InfraError', new InfraError('control-unreadable', 'control/schema.sql: ENOENT'), 'control-unreadable'],
  ['невідомий виняток не списується на фабрику', new Error('TypeError: x is not a function'), undefined],
  ['ENOENT файлу, не бінарника', Object.assign(new Error("ENOENT: no such file or directory, open 'a.json'"), { code: 'ENOENT' }), undefined],
];
for (const [name, err, want] of thrown) {
  test(`classifyThrown: ${name}`, () => {
    const c = classifyThrown(err);
    assert.equal(c?.signal, want);
    if (want !== undefined) assert.equal(c?.cause, causeOf(want));
  });
}

const execCases: [string, { code: number | null; out: string; timedOut: boolean }, 'build-exit' | 'tests-exit' | 'lint-exit', FailureSignal][] = [
  ['бінарника немає', { code: -1, out: 'Error: spawn /x/phpstan ENOENT', timedOut: false }, 'lint-exit', 'binary-missing'],
  ['збірка впала', { code: 2, out: 'error TS2322', timedOut: false }, 'build-exit', 'build-exit'],
  ['тести впали', { code: 1, out: 'FAILED', timedOut: false }, 'tests-exit', 'tests-exit'],
  ['таймаут інструмента кандидата', { code: null, out: '', timedOut: true }, 'lint-exit', 'tool-timeout'],
  ['код -1 без ENOENT не є відсутнім бінарником', { code: -1, out: 'EACCES', timedOut: false }, 'build-exit', 'build-exit'],
];
for (const [name, r, kind, want] of execCases) test(`classifyExec: ${name}`, () => assert.equal(classifyExec(r, kind), want));

const g = (status: GateResult['status'], cause?: 'infra' | 'candidate', gate = 'G2'): GateResult => ({ gate, status, sha: 's', evidence: ['e'], ...(cause === undefined ? {} : { cause }) });
const verdictCases: [string, GateResult[], string][] = [
  ['ERROR infra → INFRA_ERROR', [g('PASS', undefined, 'G0'), g('ERROR', 'infra')], 'INFRA_ERROR'],
  ['ERROR candidate → REJECTED', [g('PASS', undefined, 'G0'), g('ERROR', 'candidate')], 'REJECTED'],
  ['FAIL важить більше за ERROR infra', [g('FAIL', undefined, 'G0'), g('ERROR', 'infra')], 'REJECTED'],
  ['NEVER_RAN лишається NOT_EARNED (v1)', [g('PASS', undefined, 'G0'), g('NEVER_RAN')], 'NOT_EARNED'],
  ['усі PASS → ACCEPTED', [g('PASS', undefined, 'G0'), g('PASS')], 'ACCEPTED'],
];
for (const [name, rs, want] of verdictCases) test(`decide: ${name}`, () => assert.equal(decide(['G0', 'G2'], rs, 's'), want));

const parseCases: [string, unknown, boolean][] = [
  ['ERROR з cause', { gate: 'G2', status: 'ERROR', cause: 'infra', sha: 's', evidence: ['x'] }, true],
  ['ERROR без cause', { gate: 'G2', status: 'ERROR', sha: 's', evidence: ['x'] }, false],
  ['ERROR з чужою cause', { gate: 'G2', status: 'ERROR', cause: 'model', sha: 's', evidence: ['x'] }, false],
  ['PASS як у v1', { gate: 'G2', status: 'PASS', sha: 's', evidence: ['x'] }, true],
];
for (const [name, raw, ok] of parseCases) test(`parseGateResult: ${name}`, () => assert.equal(parseGateResult(raw, 'G2', 's').ok, ok));
