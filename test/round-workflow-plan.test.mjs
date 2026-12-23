import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRoundWorkflow } from '../tools/check-workflows.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'fullshift.mjs');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-workflow-plan-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
const SECRET = 'a-long-enough-secret-for-the-records';
const yml = readFileSync(join(root, '.github', 'workflows', 'round.yml'), 'utf8');

const jobText = (text, name, next) => {
  const from = text.indexOf(`\n  ${name}:`);
  const to = next ? text.indexOf(`\n  ${next}:`) : text.length;
  return text.slice(from, to);
};

test('round.yml hands the plan token to the run step only, gated by really, and tells the plan job yes or no', () => {
  assert.deepEqual(checkRoundWorkflow(yml), []);
  assert.match(jobText(yml, 'run', 'collect'), /CLAUDE_CODE_OAUTH_TOKEN: \$\{\{ inputs\.really == 'run' && secrets\.CLAUDE_CODE_OAUTH_TOKEN \|\| '' \}\}/);
  assert.match(jobText(yml, 'plan', 'run'), /FULLSHIFT_HAS_PLAN: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN != ''/);
  assert.ok(!/CLAUDE_CODE_OAUTH_TOKEN: /.test(jobText(yml, 'plan', 'run')), 'the plan job is given the token');
  assert.ok(!/CLAUDE_CODE_OAUTH_TOKEN/.test(jobText(yml, 'collect')), 'the collect job is given the token');
});

// A good file made from the present one, so each broken text differs from it in one place only.
const keyLine = /^( *)ANTHROPIC_API_KEY: .*$/m;
const hasKeyLine = /^( *)FULLSHIFT_HAS_KEY: .*$/m;
const good = yml
  .replace(keyLine, (m, sp) => `${m}\n${sp}${TOKEN}: \${{ inputs.really == 'run' && secrets.${TOKEN} || '' }}`)
  .replace(hasKeyLine, (m, sp) => `${m}\n${sp}FULLSHIFT_HAS_PLAN: \${{ secrets.${TOKEN} != '' && 'yes' || 'no' }}`);
const collectEnv = '          FULLSHIFT_REALLY: ${{ inputs.really }}\n        run: node bin/fullshift.mjs collect';

test('a token or key put where it does not belong in round.yml is refused by name', () => {
  assert.deepEqual(checkRoundWorkflow(good), [], 'the good file must pass');
  const cases = [
    ['token as a value in the plan job', good.replace(hasKeyLine, (m, sp) => `${m}\n${sp}${TOKEN}: \${{ secrets.${TOKEN} }}`), TOKEN, 'plan'],
    ['token not gated by really in run', good.replace(`inputs.really == 'run' && secrets.${TOKEN} || ''`, `secrets.${TOKEN}`), TOKEN, 'run'],
    ['token in collect', good.replace(collectEnv, `          FULLSHIFT_REALLY: \${{ inputs.really }}\n          ${TOKEN}: \${{ secrets.${TOKEN} }}\n        run: node bin/fullshift.mjs collect`), TOKEN, 'collect'],
    ['key in collect', good.replace(collectEnv, `          FULLSHIFT_REALLY: \${{ inputs.really }}\n          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}\n        run: node bin/fullshift.mjs collect`), 'ANTHROPIC_API_KEY', 'collect'],
  ];
  for (const [what, text, secret, job] of cases) {
    assert.notEqual(text, good, `${what}: the broken text was not made`);
    const found = checkRoundWorkflow(text);
    assert.ok(found.some((p) => p.includes(secret) && p.includes(job)), `${what}: not refused naming ${secret} and ${job}: ${JSON.stringify(found)}`);
  }
});

function roundFile(name, changes) {
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify({ name, model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['claude-code', 'pi'], tries: 2, limitUsd: 1000, ...changes }));
  return file;
}

function plan(file, env = {}) {
  const base = { ...process.env };
  for (const n of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'FULLSHIFT_RECORDS_KEY', 'FULLSHIFT_REALLY', 'FULLSHIFT_HAS_KEY', 'FULLSHIFT_HAS_PLAN']) delete base[n];
  return spawnSync(process.execPath, [bin, 'plan', file, '--json'], { cwd: root, env: { ...base, ...env }, encoding: 'utf8', timeout: 60000 });
}

test('plan of a real round with a plan tool is refused unless FULLSHIFT_HAS_PLAN is yes, and a stand-in or key-only round does not ask', () => {
  const planned = roundFile('planned', { pay: { 'claude-code': 'plan' } });
  const real = { FULLSHIFT_REALLY: 'run', FULLSHIFT_HAS_KEY: 'yes', FULLSHIFT_RECORDS_KEY: SECRET };
  for (const has of [undefined, 'no', '']) {
    const out = plan(planned, { ...real, ...(has === undefined ? {} : { FULLSHIFT_HAS_PLAN: has }) });
    assert.equal(out.status, 1, `FULLSHIFT_HAS_PLAN=${has} was let through`);
    assert.match(out.stderr, /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.equal(out.stdout, '');
  }
  const yes = plan(planned, { ...real, FULLSHIFT_HAS_PLAN: 'yes' });
  assert.equal(yes.status, 0, yes.stderr);
  assert.equal(plan(planned).status, 0, 'a stand-in round needs no plan token');
  assert.equal(plan(roundFile('keyonly'), real).status, 0, 'a round with no plan tool needs no plan token');
});
