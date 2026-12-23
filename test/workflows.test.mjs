import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkflow, checkRoundWorkflow } from '../tools/check-workflows.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.github', 'workflows');

test('every workflow in the repository uses only GitHub machines and keeps secrets from pull requests, and round.yml follows the round rules', () => {
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.includes('round.yml'), 'round.yml is missing');
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    assert.deepEqual(checkWorkflow(text, f), [], f);
    if (f === 'round.yml') assert.deepEqual(checkRoundWorkflow(text), [], f);
  }
});

const job = (runsOn, extra = '') => `  work:
    runs-on: ${runsOn}
${extra}    steps:
      - run: echo hi
`;

const generalBad = {
  'a self-hosted machine': `name: x\non:\n  workflow_dispatch:\njobs:\n${job('self-hosted')}`,
  'a custom label': `name: x\non:\n  workflow_dispatch:\njobs:\n${job('my-big-box')}`,
  'pull_request_target': `name: x\non:\n  pull_request_target:\njobs:\n${job('ubuntu-latest')}`,
  'a secret in a pull_request workflow': `name: x\non:\n  pull_request:\njobs:\n  work:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n        env:\n          KEY: \${{ secrets.ANTHROPIC_API_KEY }}\n`,
};

for (const [name, text] of Object.entries(generalBad)) {
  test(`checkWorkflow refuses ${name}`, () => {
    assert.ok(checkWorkflow(text, 'bad.yml').length > 0);
  });
}

const roundJob = (over = {}) => {
  const o = { runsOn: 'ubuntu-latest', iff: "if: github.ref == 'refs/heads/main'", env: 'environment: round', run: 'echo "$ROUND"', ...over };
  return `  run:
    ${o.iff}
    runs-on: ${o.runsOn}
    ${o.env}
    timeout-minutes: 360
    strategy:
      max-parallel: 6
    steps:
      - run: ${o.run}
`;
};
const roundWf = (over = {}, on = 'workflow_dispatch:\n    inputs:\n      round:\n        type: string\n      really:\n        type: string') =>
  `name: Round\non:\n  ${on}\njobs:\n${roundJob(over)}`;

test('checkRoundWorkflow accepts a correct small round workflow', () => {
  assert.deepEqual(checkRoundWorkflow(roundWf()), []);
});

const roundBad = {
  'a push trigger': roundWf({}, 'push:\n    branches: [main]'),
  'a schedule trigger': roundWf({}, "schedule:\n    - cron: '0 0 * * *'"),
  'a run not limited to main': roundWf({ iff: '' }),
  'a machine other than ubuntu-latest': roundWf({ runsOn: 'ubuntu-22.04' }),
  'an input in a shell line': roundWf({ run: 'echo ${{ inputs.round }}' }),
  'no environment round': roundWf({ env: '' }),
};

for (const [name, text] of Object.entries(roundBad)) {
  test(`checkRoundWorkflow refuses ${name}`, () => {
    assert.ok(checkRoundWorkflow(text).length > 0);
  });
}
