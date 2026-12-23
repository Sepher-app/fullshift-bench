import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRound, planRound } from '../runner/round.mjs';
import { collectRound, JOBS_NEEDED } from '../runner/collect-round.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'collect-fields-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const round = readRound(join(root, 'rounds', 'stand-in.json'));
const plan = planRound(round);
let counter = 0;

function record(run, changes = {}) {
  return {
    tool: run.tool, job: run.job, kind: 'fix', size: run.size, n: run.n,
    finished: run.slot % 2 === 0, why: run.slot % 2 === 0 ? null : 'hidden tests failed',
    modelUsd: 1.5, minutes: 3, asks: 0, version: '1.0.0', model: null, points: [], tokens: {},
    ended: 'finished', hosts: [], machine: null, runId: `f-run-${counter++}`, scored: true, needsPerson: false,
    round: round.name, slot: run.slot, standIn: true, paidBy: 'key', ...changes,
  };
}

function folder(name, records) {
  const dir = join(scratch, name);
  mkdirSync(join(dir, 'machine-a'), { recursive: true });
  records.forEach((r, i) => writeFileSync(join(dir, 'machine-a', `${r.runId}-${i}.json`), JSON.stringify(r)));
  writeFileSync(join(dir, 'round-part-0-ab12.json'), JSON.stringify({ round: round.name, slots: [0, 1, 2, 3], reviewerUsd: 0.25, reviewerTokens: {}, reviewerFailures: 0, spentUsd: 0, refused: [] }));
  return dir;
}

test('the round file carries version and paidBy per run and the key and plan money apart', () => {
  const planTool = plan.runs[0].tool;
  const records = plan.runs.map((run) => record(run, run.tool === planTool ? { paidBy: 'plan', version: '2.3.4', modelUsd: 0.5 } : {}));
  const out = collectRound({ round, recordsDir: folder('fields', records) });
  const planUsd = records.filter((r) => r.paidBy === 'plan').reduce((s, r) => s + r.modelUsd, 0);
  const keyUsd = records.filter((r) => r.paidBy === 'key').reduce((s, r) => s + r.modelUsd, 0);
  assert.ok(planUsd > 0 && keyUsd > 0 && planUsd !== keyUsd);
  assert.equal(out.spentPlanUsd, planUsd);
  assert.equal(out.spentKeyUsd, keyUsd + 0.25);
  assert.equal(out.spentUsd, planUsd + keyUsd + 0.25);
  assert.equal(out.reviewModel, round.reviewModel);
  for (const run of out.runs) {
    const src = plan.runs.find((p) => p.tool === run.tool);
    assert.equal(run.paidBy, src.tool === planTool ? 'plan' : 'key');
    assert.equal(run.version, src.tool === planTool ? '2.3.4' : '1.0.0');
  }
});

test('a tool with two versions in one round is refused naming both', () => {
  const tool = plan.runs[0].tool;
  let first = true;
  const records = plan.runs.map((run) => {
    if (run.tool !== tool) return record(run);
    const version = first ? '1.0.0' : '1.0.1';
    first = false;
    return record(run, { version });
  });
  assert.throws(() => collectRound({ round, recordsDir: folder('versions', records) }), (e) => e.message.includes('1.0.0') && e.message.includes('1.0.1'));
});

test('the stand-in round is early: fewer jobs than the 40 needed', () => {
  const out = collectRound({ round, recordsDir: folder('early', plan.runs.map((r) => record(r))) });
  assert.equal(JOBS_NEEDED, 40);
  assert.equal(out.jobsNeeded, 40);
  assert.equal(out.jobsIn, new Set(plan.runs.map((r) => r.job)).size);
  assert.ok(out.jobsIn < 40);
  assert.equal(out.early, true);
});
