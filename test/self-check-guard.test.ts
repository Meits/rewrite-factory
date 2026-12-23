import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideTool } from '../src/core/write-guard.ts';
import { selfCheckCommandFor } from '../src/shell/prompts.ts';

const cfg = { workspace: '/run/work/u', controlDir: '/run/control', controlReadOnlyDirs: ['/run/control/visible'], allowedGlobs: ['**'], deniedGlobs: [], secretGlobs: ['**/.env*'] };

const UNITS = ['context:identity-access', 'route:home', 'shared-ui', 'cluster-x'];
for (const id of UNITS) {
  test(`write-guard пропускає команду самоперевірки: ${id}`, () => {
    const cmd = selfCheckCommandFor('/work/rewrite-factory', id);
    assert.equal(decideTool('Bash', { command: cmd }, cfg).allow, true);
  });
}
