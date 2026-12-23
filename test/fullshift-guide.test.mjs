// With no arguments and no terminal the usage is printed, as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('fullshift with no arguments and no terminal prints how to use it and exits 2', () => {
  const r = spawnSync(process.execPath, ['bin/fullshift.mjs'], { encoding: 'utf8', input: '', timeout: 20000 });
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /How to use it/);
});
