import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { reviewPoint } from '../runner/grade.mjs';
import { readJob } from '../runner/job.mjs';

const TOKEN = 'sk-ant-oat01-' + 'p'.repeat(30);

test('with no reviewer, point 4 says nobody reviewed and a person must look', async () => {
  const spec = readJob('test/sample-job');
  const points = [1, 2, 3].map((point) => ({ point, name: `p${point}`, passed: true, reason: 'ok', runs: [] }));
  const r = await reviewPoint({ spec, folder: 'unused', reviewer: undefined, points });
  assert.equal(r.point.point, 4);
  assert.equal(r.point.passed, false);
  assert.equal(r.needsPerson, true);
  assert.match(r.point.reason, /nobody reviewed/i);
});

test('run on a plan with no key is refused and points to the guide', () => {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name === 'ANTHROPIC_API_KEY' || name.startsWith('CLAUDE_CODE_')) continue;
    env[name] = value;
  }
  env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
  const r = spawnSync(
    process.execPath,
    [resolve('bin', 'fullshift.mjs'), 'run', resolve('test', 'sample-job'), '--connector', 'claude-code', '--pay', 'plan'],
    { env, encoding: 'utf8', timeout: 60000 },
  );
  const out = `${r.stdout}${r.stderr}`;
  assert.notEqual(r.status, 0);
  assert.match(out, /reviewer/i);
  assert.match(out, /fullshift. with no arguments/i);
  assert.ok(!out.includes(TOKEN));
});
