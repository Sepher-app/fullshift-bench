import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'fullshift.mjs');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-pay-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const good = { name: 'paid', model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['claude-code', 'pi'], tries: 2, limitUsd: 1000 };

function roundFile(name, changes = {}) {
  const body = { ...good, name, ...changes };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify(body));
  return file;
}

function plan(file, ...flags) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  return spawnSync(process.execPath, [bin, 'plan', file, ...flags], { cwd: root, env, encoding: 'utf8', timeout: 30000 });
}

test('a pay field that is wrong is refused by name, and a plan for a key-only tool names the tool', async () => {
  const { readRound } = await import('../runner/round.mjs');
  const bad = [
    ['pay', { pay: 'plan' }, /pay/],
    ['pay', { pay: ['plan'] }, /pay/],
    ['pay', { pay: { nothere: 'plan' } }, /pay/],
    ['pay', { pay: { 'claude-code': 'free' } }, /pay/],
    ['pay', { pay: { pi: 'plan' } }, /\bpi\b/],
  ];
  bad.forEach(([field, changes, also], i) => {
    const file = roundFile(`badpay${i}`, changes);
    assert.throws(() => readRound(file), (error) => error.message.includes(field) && also.test(error.message), JSON.stringify(changes));
  });
});

test('a tool not named in pay is paid by key, and a named plan tool is read as plan', async () => {
  const { readRound } = await import('../runner/round.mjs');
  assert.deepEqual(readRound(roundFile('nopay')).pay, { 'claude-code': 'key', pi: 'key' });
  assert.deepEqual(readRound(roundFile('someplan', { pay: { 'claude-code': 'plan' } })).pay, { 'claude-code': 'plan', pi: 'key' });
});

test('a run on a plan counts only its reviewer against the limit, and a round that fits only that way fits', async () => {
  const { readRound, runMaxUsd, reviewerMaxUsd, planRound } = await import('../runner/round.mjs');
  const keyRound = readRound(roundFile('allkey'));
  const planned = readRound(roundFile('oneplan', { pay: { 'claude-code': 'plan' } }));
  const job = planned.jobs[0];
  const review = reviewerMaxUsd(planned, job);
  assert.ok(Math.abs(runMaxUsd(planned, job, 'claude-code') - review) < 1e-9);
  assert.ok(runMaxUsd(planned, job, 'pi') > review);
  assert.ok(runMaxUsd(planned, job) > review);
  const allKey = planRound(keyRound);
  const some = planRound(planned);
  assert.ok(some.maxUsd < allKey.maxUsd);
  assert.ok(some.planMaxUsd > 0);
  assert.equal(allKey.planMaxUsd ?? 0, 0);
  const tight = readRound(roundFile('tight', { pay: { 'claude-code': 'plan' }, limitUsd: some.maxUsd + 0.001 }));
  assert.equal(planRound(tight).fits, true);
  const same = readRound(roundFile('tightkey', { limitUsd: some.maxUsd + 0.001 }));
  assert.equal(planRound(same).fits, false);
});

test('each slot of a round counts its try from 1 up, one tool after another', async () => {
  const { readRound, planRound } = await import('../runner/round.mjs');
  const runs = planRound(readRound(roundFile('tries'))).runs;
  assert.deepEqual(runs.map((r) => [r.tool, r.n]), [['claude-code', 1], ['pi', 1], ['claude-code', 2], ['pi', 2]]);
});

test('earlier records of a plan run add nothing to the money spent, and their list price is named apart', async () => {
  const { readEarlier } = await import('../runner/collect-round.mjs');
  const { readRound } = await import('../runner/round.mjs');
  const dir = mkdtempSync(join(scratch, 'earlier-'));
  const round = readRound(roundFile('earlier', { pay: { 'claude-code': 'plan' } }));
  const rec = (slot, paidBy, modelUsd) => writeFileSync(join(dir, `r${slot}.json`), JSON.stringify({ runId: `x${slot}`, slot, round: 'earlier', paidBy, modelUsd, scored: true }));
  rec(0, 'plan', 5);
  rec(1, 'key', 2);
  const out = readEarlier({ round, dir });
  assert.equal(out.spentUsd, 2);
  assert.equal(out.planUsd, 5);
});

test('the plan command shows the money of the key and of the plan apart, in text and in JSON', () => {
  const file = roundFile('showplan', { pay: { 'claude-code': 'plan' } });
  const text = plan(file);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Claude plan/);
  assert.match(text.stdout, /Paid by the key/);
  const json = JSON.parse(plan(file, '--json').stdout.trim().split('\n')[0]);
  assert.equal(json.planRuns, 2);
  assert.ok(json.planMaxUsd > 0);
  const keyOnly = JSON.parse(plan(roundFile('showkey'), '--json').stdout.trim().split('\n')[0]);
  assert.equal(keyOnly.planRuns, 0);
  assert.ok(json.maxUsd < keyOnly.maxUsd);
  assert.deepEqual(json.slots, [0, 1, 2, 3]);
});
