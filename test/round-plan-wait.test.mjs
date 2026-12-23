import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-plan-wait-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const MIN = 60000;
const START = Date.parse('2030-01-01T00:00:00.000Z');
const base = { model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['claude-code', 'pi'], tries: 2, limitUsd: 1000, pay: { 'claude-code': 'plan' } };
// slots: 0 claude-code, 1 pi, 2 claude-code, 3 pi

async function makeRound(name) {
  const { readRound } = await import('../runner/round.mjs');
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify({ ...base, name }));
  return readRound(file);
}

const limitRecord = (slot, opensAt) => ({ slot, paidBy: 'plan', modelUsd: 3, scored: false, brokenBy: 'plan limit', planOpensAt: opensAt });
const goodRecord = (slot, pay) => ({ slot, paidBy: pay, modelUsd: 0.1, scored: true });

// answers[slot] is a list: the record each run of that slot gives, in turn
async function go(name, answers, { machineMs, plusMs, gradeLimitMs = 10 * MIN }) {
  const { runRound } = await import('../runner/run-round.mjs');
  const round = await makeRound(name);
  const outDir = join(scratch, `${name}-out`);
  let clock = START;
  const calls = [];
  const waits = [];
  const runOne = async (options) => {
    const slot = options.label.slot;
    calls.push({ slot, mayRetry: options.mayRetry });
    const record = answers[slot]?.shift() ?? goodRecord(slot, options.pay);
    return { record, records: [record] };
  };
  await runRound({
    round,
    key: 'made-up-key-1',
    planToken: 'made-up-token-1',
    outDir,
    workDir: join(scratch, `${name}-work`),
    docker: {},
    reviewer: async () => ({ ok: true }),
    runOne,
    machineMs,
    timeLimitMs: 30 * MIN,
    gradeLimitMs,
    now: () => clock,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });
  const part = readdirSync(outDir).find((f) => f.startsWith('round-part-'));
  return { calls, waits, part: JSON.parse(readFileSync(join(outDir, part), 'utf8')) };
}

test('a run ended by the plan limit waits until the plan opens and runs the slot again, with its own rerun left', async () => {
  const opens = new Date(START + 60 * MIN).toISOString();
  // 60 min wait + 30 min job + 10 min grading fits in 200 min
  const { calls, waits, part } = await go('fits', { 0: [limitRecord(0, opens)], 1: [], 2: [], 3: [] }, { machineMs: 200 * MIN });
  assert.deepEqual(waits, [60 * MIN]);
  assert.deepEqual(calls.map((c) => c.slot), [0, 0, 1, 2, 3]);
  assert.equal(calls[1].mayRetry({ modelUsd: 0.1, paidBy: 'plan' }), true);
  assert.deepEqual(part.missing ?? [], []);
});

test('a plan limit that opens too late leaves that slot and the later plan slots missing, and key slots still run', async () => {
  const opens = new Date(START + 60 * MIN).toISOString();
  // 60 + 30 + 10 = 100 min does not fit in 99 min
  const { calls, waits, part } = await go('late', { 0: [limitRecord(0, opens)] }, { machineMs: 99 * MIN });
  assert.deepEqual(waits, []);
  assert.deepEqual(calls.map((c) => c.slot), [0, 1, 3]);
  assert.deepEqual(part.missing.map((m) => m.slot), [0, 2]);
  for (const m of part.missing) {
    assert.equal(m.planOpensAt, opens);
    assert.ok(m.why.includes(opens), m.why);
    assert.ok(m.why.includes(String(m.slot)), m.why);
  }
});

test('without a grading limit given, the grader\'s own 90 minutes count in the wait check', async () => {
  const opens = new Date(START + 60 * MIN).toISOString();
  // 60 + 30 + 90 = 180 min does not fit in 179 min
  const late = await go('default-late', { 0: [limitRecord(0, opens)] }, { machineMs: 179 * MIN, gradeLimitMs: null });
  assert.deepEqual(late.waits, []);
  assert.deepEqual(late.part.missing.map((m) => m.slot), [0, 2]);
  const fits = await go('default-fits', { 0: [limitRecord(0, opens)] }, { machineMs: 180 * MIN, gradeLimitMs: null });
  assert.deepEqual(fits.waits, [60 * MIN]);
});

test('a plan limit without a known opening time leaves the slots missing and says it is not known', async () => {
  const { calls, waits, part } = await go('unknown', { 0: [limitRecord(0, null)] }, { machineMs: 340 * MIN });
  assert.deepEqual(waits, []);
  assert.deepEqual(calls.map((c) => c.slot), [0, 1, 3]);
  assert.deepEqual(part.missing.map((m) => m.slot), [0, 2]);
  for (const m of part.missing) {
    assert.equal(m.planOpensAt, null);
    assert.ok(/not known/.test(m.why), m.why);
  }
});
