import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptDeviation, dedupe, formatParseErrors, groupByOwner, isReleaseReady, parseRequestFile, releaseBlockers, resolveOwner, transition, triage, withDeviation, type OwnedUnit } from '../src/core/requests.ts';

const UNITS: OwnedUnit[] = [{ id: 'shared-ui', owns: ['web/src/shared/**'] }, { id: 'context:auth', owns: ['api/app/Auth/**'] }];

const FILE = `### запит
вид: ask
шлях: web/src/shared/topbar.ts
власник: shared-ui
блокує: так
суть: потрібен вхід backParams
  з [queryParams]
оригінал: app/stats/page.js

### запит
вид: deviation
оригінал: app/feed.js
суть: нескінченну підгрузку замінено кнопкою

### запит
вид: note
суть: перевірку не запущено
`;

test('розбір блоків: ask, deviation, note окремо', () => {
  const p = parseRequestFile('route:a', FILE, 2);
  assert.deepEqual(p.errors, []);
  assert.equal(p.requests.length, 2);
  assert.equal(p.notes.length, 1);
  assert.equal(p.requests[0]!.summary, 'потрібен вхід backParams з [queryParams]');
  assert.equal(p.requests[0]!.blocking, true);
  assert.equal(p.requests[0]!.target?.path, 'web/src/shared/topbar.ts');
  assert.equal(p.requests[0]!.createdRound, 2);
});

test('зіпсований блок = помилка з номером рядка', () => {
  const p = parseRequestFile('u', '### запит\nвид: ask\nсуть: x\n\n### запит\nвид: так собі\nсуть: y\nдивний рядок\n', 1);
  assert.ok(p.errors.length >= 3);
  const text = formatParseErrors('u.md', p.errors);
  assert.match(text, /u\.md:8:/);
  assert.match(text, /u\.md:1: для ask потрібен рядок «шлях»/);
  assert.match(text, /u\.md:6: вид має бути/);
});

test('старий вільний формат = notes з legacy', () => {
  const p = parseRequestFile('u', '- перше\n- друге\n', 1);
  assert.equal(p.legacy, true);
  assert.deepEqual(p.requests, []);
  assert.deepEqual(p.notes.map((n) => [n.kind, n.legacy, n.summary]), [['note', true, 'перше'], ['note', true, 'друге']]);
});

test('власник за owns, нічий шлях = orphan', () => {
  assert.equal(resolveOwner('api/app/Auth/X.php', UNITS), 'context:auth');
  assert.equal(resolveOwner('api/deptrac.yaml', UNITS), null);
  const [a] = parseRequestFile('u', FILE, 1).requests;
  assert.equal(triage(a!, UNITS).target?.owner, 'shared-ui');
  const o = triage({ ...a!, target: { owner: '', path: 'api/deptrac.yaml' } }, UNITS);
  assert.equal(o.status, 'orphan');
});

test('переходи станів', () => {
  const [a, d] = parseRequestFile('u', FILE, 1).requests;
  const t = triage(a!, UNITS);
  assert.throws(() => transition(t, 'verified'), /неможливий/);
  assert.equal(transition(transition(transition(t, 'grouped'), 'in_fulfil'), 'verified').status, 'verified');
  assert.throws(() => transition(a!, 'accepted_deviation'), /неможливий/);
  assert.equal(transition(transition(d!, 'proposed_accept'), 'accepted_deviation').status, 'accepted_deviation');
});

test('дедуплікація і групування', () => {
  const mk = (u: string, s: string) => parseRequestFile(u, `### запит\nвид: ask\nшлях: web/src/shared/t.ts\nсуть: ${s}\n`, 1).requests[0]!;
  const { unique, merged } = dedupe([mk('a', 'Потрібен `backParams`!'), mk('b', 'потрібен backParams')]);
  assert.equal(unique.length, 1);
  assert.equal(merged[0]!.of, 'a:1');
  const g = groupByOwner(unique.map((r) => triage(r, UNITS)));
  assert.deepEqual([...g.keys()], ['shared-ui']);
});

test('умова релізу і підпис відхилення', () => {
  const [a, d] = parseRequestFile('u', FILE, 1).requests;
  assert.equal(isReleaseReady([a!, d!]), false);
  const v = transition(transition(transition(triage(a!, UNITS), 'grouped'), 'in_fulfil'), 'verified');
  const signed = acceptDeviation(transition(d!, 'proposed_accept'), { who: 'reviewer', when: '2026-12-23', reason: 'неважливо' });
  assert.equal(isReleaseReady([v, signed.request]), true);
  assert.equal(releaseBlockers([v, signed.request], []).unsigned.length, 1);
  assert.equal(isReleaseReady([v, signed.request], [signed.deviation]), true);
  assert.throws(() => acceptDeviation(a!, { who: 'x', when: 'y', reason: 'z' }), /лише deviation/);
  assert.equal(withDeviation({ other: 1 }, signed.deviation).deviations.length, 1);
});
