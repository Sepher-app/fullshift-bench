import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRound, planRound } from '../runner/round.mjs';
import { collectRound } from '../runner/collect-round.mjs';
import { checkRoundWorkflow } from '../tools/check-workflows.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'fullshift.mjs');
const machine = join(root, 'tools', 'run-round.mjs');
const roundFile = join(root, 'rounds', 'stand-in.json');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-key-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const SECRET = 'a-long-enough-secret-for-the-records';

function cli(script, args, env = {}) {
  const base = { ...process.env };
  for (const n of ['ANTHROPIC_API_KEY', 'FULLSHIFT_RECORDS_KEY', 'FULLSHIFT_REALLY', 'FULLSHIFT_HAS_KEY']) delete base[n];
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env: { ...base, ...env }, encoding: 'utf8', timeout: 60000 });
}

test('a real round without ANTHROPIC_API_KEY is refused by the machine before Docker is touched', () => {
  const out = cli(machine, [roundFile, '--slots', '0', '--out', join(scratch, 'out')], { FULLSHIFT_REALLY: 'run', FULLSHIFT_RECORDS_KEY: SECRET });
  assert.equal(out.status, 2);
  assert.match(out.stderr, /ANTHROPIC_API_KEY/);
  assert.ok(!out.stdout.includes('Building'), 'Docker was touched');
});

test('plan of a real round says no unless FULLSHIFT_HAS_KEY is yes, and the key itself is never needed', () => {
  for (const has of [undefined, 'no', '']) {
    const env = { FULLSHIFT_REALLY: 'run', FULLSHIFT_RECORDS_KEY: SECRET, ...(has === undefined ? {} : { FULLSHIFT_HAS_KEY: has }) };
    const out = cli(bin, ['plan', roundFile, '--json'], env);
    assert.equal(out.status, 1, `FULLSHIFT_HAS_KEY=${has} was let through`);
    assert.match(out.stderr, /ANTHROPIC_API_KEY/);
    assert.equal(out.stdout, '');
  }
  const yes = cli(bin, ['plan', roundFile, '--json'], { FULLSHIFT_REALLY: 'run', FULLSHIFT_HAS_KEY: 'yes', FULLSHIFT_RECORDS_KEY: SECRET });
  assert.equal(yes.status, 0, yes.stderr);
  // a stand-in round needs no key
  assert.equal(cli(bin, ['plan', roundFile, '--json']).status, 0);
});

test('the plan job of round.yml tells plan yes or no from the secret without handing it the key', () => {
  const text = readFileSync(join(root, '.github', 'workflows', 'round.yml'), 'utf8');
  assert.match(text, /FULLSHIFT_HAS_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY != ''/);
  const plan = text.slice(text.indexOf('  plan:'), text.indexOf('\n  run:'));
  assert.ok(!/ANTHROPIC_API_KEY: /.test(plan), 'the plan job is given the key');
  assert.deepEqual(checkRoundWorkflow(text), []);
});

const round = readRound(roundFile);
const plan = planRound(round);
function folderOf(name, standIn) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  for (const run of plan.runs) {
    const rec = {
      tool: standIn ? `stand-in ${run.tool}` : run.tool, job: run.job, kind: 'fix', size: run.size, n: run.n,
      finished: true, why: null, modelUsd: 1, minutes: 1, asks: 0, runId: `${name}-${run.slot}`, scored: true,
      needsPerson: false, round: round.name, slot: run.slot, standIn,
    };
    writeFileSync(join(dir, `${rec.runId}.json`), JSON.stringify(rec));
  }
  return dir;
}

test('collect told it is a real round refuses a stand-in record, told stand-in refuses a real one, and works as before when told nothing', () => {
  const fake = folderOf('fake', true);
  const real = folderOf('real', false);
  assert.throws(() => collectRound({ round, recordsDir: fake, really: true }), /stand-in.*real round/);
  assert.throws(() => collectRound({ round, recordsDir: real, really: false }), /real tool.*stand-in round/);
  assert.equal(collectRound({ round, recordsDir: real, really: true }).example, false);
  assert.equal(collectRound({ round, recordsDir: fake, really: false }).example, true);
  assert.equal(collectRound({ round, recordsDir: fake }).example, true);
  assert.equal(collectRound({ round, recordsDir: real }).example, false);

  // the command is told by FULLSHIFT_REALLY
  const refused = cli(bin, ['collect', roundFile, fake, '--out', join(scratch, 'a.json')], { FULLSHIFT_REALLY: 'run' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /stand-in/);
  assert.equal(cli(bin, ['collect', roundFile, fake, '--out', join(scratch, 'b.json')]).status, 0);
});
