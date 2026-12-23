import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const machine = join(root, 'tools', 'run-round.mjs');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-machine-plan-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const KEY = 'made-up-api-key-for-the-machine-test';
const SECRET = 'a-long-enough-secret-for-the-records';
const TOKEN = 'made-up-plan-token-for-the-machine-test';
const isWin = process.platform === 'win32';

const roundFile = join(scratch, 'plan-machine.json');
writeFileSync(roundFile, JSON.stringify({
  name: 'plan-machine', model: 'claude-opus-5-6', jobs: ['test/sample-job'],
  tools: ['claude-code', 'pi'], tries: 1, limitUsd: 1000, pay: { 'claude-code': 'plan' },
}));

// a `docker` that writes down whether the token is in its environment, then fails
const bin = join(scratch, 'bin');
mkdirSync(bin, { recursive: true });
const seen = join(scratch, 'seen.txt');
const probe = join(scratch, 'probe.mjs');
writeFileSync(probe, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(seen)}, process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'token' : 'clean');\nprocess.exit(1);\n`);
if (isWin) {
  writeFileSync(join(bin, 'docker.cmd'), `@echo off\r\n"${process.execPath}" "${probe}" %*\r\n`);
} else {
  const file = join(bin, 'docker');
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${probe}" "$@"\n`);
  chmodSync(file, 0o755);
}

function run(env, withDocker = false) {
  const base = { ...process.env };
  for (const n of ['ANTHROPIC_API_KEY', 'FULLSHIFT_RECORDS_KEY', 'FULLSHIFT_REALLY', 'FULLSHIFT_HAS_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) delete base[n];
  if (withDocker) base.PATH = [bin, base.PATH ?? base.Path ?? ''].join(delimiter);
  return spawnSync(process.execPath, [machine, roundFile, '--slots', '0', '--out', join(scratch, 'out')], {
    cwd: root, env: { ...base, ...env }, encoding: 'utf8', timeout: 60000,
  });
}

test('a real round with a plan tool and no token is refused with exit 2 before Docker is touched', () => {
  const out = run({ FULLSHIFT_REALLY: 'run', ANTHROPIC_API_KEY: KEY, FULLSHIFT_RECORDS_KEY: SECRET });
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.ok(!out.stdout.includes('Building'), 'Docker was touched');
});

test('a stand-in round with a plan tool does not ask for the token', () => {
  const out = run({}, true);
  assert.doesNotMatch(out.stderr, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(out.stderr, /Docker is not available/);
});

test('the token is taken out of the environment of every program the machine starts, real or stand-in', () => {
  rmSync(seen, { force: true });
  const real = run({ FULLSHIFT_REALLY: 'run', ANTHROPIC_API_KEY: KEY, FULLSHIFT_RECORDS_KEY: SECRET, CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, true);
  assert.match(real.stderr, /Docker is not available/, real.stderr);
  const standIn = run({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, true);
  assert.match(standIn.stderr, /Docker is not available/, standIn.stderr);
  assert.ok(existsSync(seen), 'the stand-in docker was never called');
  assert.equal(readFileSync(seen, 'utf8'), 'cleanclean');
});
