import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-run-pay-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const TOKEN = 'made-up-plan-token-0123';
const KEY = 'made-up-key-4567';
const base = { model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['claude-code', 'pi'], tries: 1, limitUsd: 1000, pay: { 'claude-code': 'plan' } };

async function makeRound(name, changes = {}) {
  const { readRound } = await import('../runner/round.mjs');
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify({ ...base, name, ...changes }));
  return readRound(file);
}

// the made-up run: remembers its options and answers with the money the test asks for
function madeUp({ planUsd = 0, keyUsd = 0, why } = {}) {
  const calls = [];
  const runOne = async (options) => {
    calls.push(options);
    const paidBy = options.pay;
    const record = { slot: options.label.slot, paidBy, modelUsd: paidBy === 'plan' ? planUsd : keyUsd, ...(why ? { why } : {}) };
    return { record, records: [record] };
  };
  return { calls, runOne };
}

async function runIt(name, round, extra = {}) {
  const { runRound } = await import('../runner/run-round.mjs');
  const outDir = join(scratch, `${name}-out`);
  const fake = madeUp(extra.money);
  await runRound({
    round,
    key: KEY,
    planToken: TOKEN,
    outDir,
    workDir: join(scratch, `${name}-work`),
    docker: {},
    reviewer: async () => ({ ok: true }),
    runOne: fake.runOne,
    ...extra.options,
  });
  const part = readdirSync(outDir).filter((f) => f.startsWith('round-part-'));
  assert.equal(part.length, 1);
  return { calls: fake.calls, outDir, part: JSON.parse(readFileSync(join(outDir, part[0]), 'utf8')) };
}

test('each run is paid by its tool, and only a plan run gets the plan token', async () => {
  const round = await makeRound('paid');
  const { calls } = await runIt('paid', round);
  assert.equal(calls.length, 2);
  const byTool = Object.fromEntries(calls.map((c) => [c.connector.split(/[\\/]/).pop(), c]));
  assert.equal(byTool['claude-code.mjs'].pay, 'plan');
  assert.equal(byTool['claude-code.mjs'].planToken, TOKEN);
  assert.equal(byTool['pi.mjs'].pay, 'key');
  assert.equal(byTool['pi.mjs'].planToken, undefined);
  assert.equal(byTool['pi.mjs'].key, KEY);
});

test('the list price of plan runs is not counted against the limit, and the part file names the two moneys apart', async () => {
  const { planRound } = await import('../runner/round.mjs');
  const probe = await makeRound('probe');
  const keyMost = planRound(probe).maxUsd;
  const round = await makeRound('tight', { limitUsd: keyMost + 0.01 });
  const { calls, part } = await runIt('tight', round, { money: { planUsd: 500, keyUsd: 0.25 } });
  assert.equal(calls.length, 2, 'every slot runs although the plan runs cost 500 at list price');
  assert.deepEqual(part.refused, []);
  assert.ok(Math.abs(part.keyUsd - 0.25) < 1e-9);
  assert.equal(part.planUsd, 500);
  assert.ok(Math.abs(part.spentUsd - (0.25 + part.reviewerUsd)) < 1e-9);
});

test('a round whose limit is below the most the key may pay starts no run and names every slot as refused', async () => {
  const { planRound } = await import('../runner/round.mjs');
  const keyMost = planRound(await makeRound('probe2')).maxUsd;
  const round = await makeRound('toolow', { limitUsd: keyMost / 2 });
  const { calls, part } = await runIt('toolow', round);
  assert.equal(calls.length, 0);
  assert.equal(part.refused.length, 2);
});

// asks the round's own "may the second try start" question with a first try that cost `usd`
async function secondTryAllowed(name, tool, pay, usd, roomUsd) {
  const { planRound } = await import('../runner/round.mjs');
  const extra = { tools: [tool], pay };
  const most = planRound(await makeRound(`${name}-probe`, extra)).maxUsd;
  const round = await makeRound(name, { ...extra, limitUsd: most + roomUsd });
  const answers = [];
  const runOne = async (options) => {
    const record = { slot: options.label.slot, paidBy: options.pay, modelUsd: usd };
    answers.push(options.mayRetry(record));
    return { record, records: [record] };
  };
  await runIt(name, round, { options: { runOne } });
  return answers[0];
}

test('a second try after a first try the key paid starts only when that money still fits in the limit', async () => {
  assert.equal(await secondTryAllowed('retry-key-no', 'pi', {}, 1, 0.5), false);
  assert.equal(await secondTryAllowed('retry-key-yes', 'pi', {}, 1, 1.5), true);
});

test('a second try after a plan run is not held back by the list price of the first try', async () => {
  assert.equal(await secondTryAllowed('retry-plan', 'claude-code', { 'claude-code': 'plan' }, 500, 0.01), true);
});

test('the plan token is taken out of every file the round writes', async () => {
  const round = await makeRound('leak');
  const named = { ...round, name: `leak-${TOKEN}` };
  const { outDir } = await runIt('leak', named, { money: { why: `died with ${TOKEN}` } });
  for (const f of readdirSync(outDir)) {
    assert.ok(!readFileSync(join(outDir, f), 'utf8').includes(TOKEN), f);
  }
});
