import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-plan-retry-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const MIN = 60000;
const START = Date.parse('2030-01-01T00:00:00.000Z');
const base = { model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['claude-code', 'pi'], tries: 1, limitUsd: 1000, pay: { 'claude-code': 'plan' } };
// slots: 0 claude-code (plan), 1 pi (key)

async function makeRound(name) {
  const { readRound } = await import('../runner/round.mjs');
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify({ ...base, name }));
  return readRound(file);
}

// opensAt is always already past
const limitRecord = (slot) => ({ slot, paidBy: 'plan', modelUsd: 3, scored: false, brokenBy: 'plan limit', planOpensAt: new Date(START - 5 * MIN).toISOString() });
const goodRecord = (slot, pay) => ({ slot, paidBy: pay, modelUsd: 0.1, scored: true });

async function go(name, answers) {
  const { runRound } = await import('../runner/run-round.mjs');
  const round = await makeRound(name);
  const outDir = join(scratch, `${name}-out`);
  let clock = START;
  const calls = [];
  const waits = [];
  const runOne = async (options) => {
    const slot = options.label.slot;
    calls.push(slot);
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
    machineMs: 1000 * MIN,
    timeLimitMs: 30 * MIN,
    gradeLimitMs: 10 * MIN,
    now: () => clock,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });
  const part = readdirSync(outDir).find((f) => f.startsWith('round-part-'));
  return { calls, waits, part: JSON.parse(readFileSync(join(outDir, part), 'utf8')) };
}

test('a plan limit that is already open again waits 60 seconds before the next start', async () => {
  const { calls, waits } = await go('floor', { 0: [limitRecord(0)] });
  assert.deepEqual(waits, [60000]);
  assert.equal(calls.filter((s) => s === 0).length, 2);
});

test('a slot that ends by the plan limit three starts in a row is left missing, and key slots still run', async () => {
  const { calls, waits, part } = await go('three', { 0: [limitRecord(0), limitRecord(0), limitRecord(0), limitRecord(0)] });
  assert.equal(calls.filter((s) => s === 0).length, 3);
  assert.ok(waits.length >= 2 && waits.every((w) => w >= 60000), JSON.stringify(waits));
  assert.ok(part.missing.some((m) => m.slot === 0 && /three/.test(m.why) && /plan limit/.test(m.why)), JSON.stringify(part.missing));
  assert.ok(calls.includes(1), 'the key slot ran');
});
