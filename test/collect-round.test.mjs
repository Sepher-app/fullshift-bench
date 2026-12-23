import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRound, planRound } from '../runner/round.mjs';
import { collectRound } from '../runner/collect-round.mjs';
import { scoreRound } from '../site/score.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'fullshift.mjs');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'collect-round-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const round = readRound(join(root, 'rounds', 'stand-in.json'));
const plan = planRound(round);
let counter = 0;

function record(run, changes = {}) {
  return {
    tool: run.tool, job: run.job, kind: 'fix', size: run.size, n: run.n,
    finished: run.slot % 2 === 0, why: run.slot % 2 === 0 ? null : 'hidden tests failed',
    modelUsd: 1.5, minutes: 3, asks: 0, version: null, model: null, points: [], tokens: {},
    ended: 'finished', hosts: [], machine: null, runId: `run-${counter++}`, scored: true, needsPerson: false,
    round: round.name, slot: run.slot, standIn: true, ...changes,
  };
}

// writes one folder per machine, as the workflow downloads them
function folder(name, records, parts = []) {
  const dir = join(scratch, name);
  mkdirSync(join(dir, 'machine-a'), { recursive: true });
  records.forEach((r, i) => writeFileSync(join(dir, 'machine-a', `${r.runId}-${i}.json`), JSON.stringify(r)));
  parts.forEach((p, i) => writeFileSync(join(dir, `round-part-${i}-ab12.json`), JSON.stringify(p)));
  return dir;
}

const part = (changes = {}) => ({ round: round.name, slots: [0, 1, 2, 3], reviewerUsd: 0.25, reviewerTokens: {}, reviewerFailures: 0, spentUsd: 6.25, refused: [], ...changes });
const full = (changes) => plan.runs.map((run) => record(run, changes));

test('a full set of records gives a round file the page draws, example for stand-ins and not for real tools, reviewer money apart', () => {
  const dir = folder('full', full(), [part()]);
  const out = collectRound({ round, recordsDir: dir });
  assert.equal(out.example, true);
  assert.equal(out.name, 'stand-in');
  assert.equal(out.model, round.model);
  assert.equal(out.runs.length, 4);
  assert.doesNotThrow(() => scoreRound(out.runs));
  assert.deepEqual(Object.keys(out.runs[0]).filter((k) => ['tool', 'job', 'kind', 'size', 'n', 'finished', 'why', 'modelUsd', 'minutes', 'asks'].includes(k)).length, 10);
  assert.equal(out.reviewerUsd, 0.25);
  assert.equal(out.spentUsd, 6.25);
  for (const run of out.runs) assert.equal(run.modelUsd, 1.5);

  const real = collectRound({ round, recordsDir: folder('real', full({ standIn: false }), [part()]) });
  assert.equal(real.example, false);
  const mixed = plan.runs.map((run) => record(run, { standIn: run.slot !== 0 }));
  assert.equal(collectRound({ round, recordsDir: folder('mixed', mixed, [part()]) }).example, true);
});

test('a round with a run missing, twice, from another round or from a foreign slot is refused naming the slot', () => {
  const all = full();
  const cases = [
    ['missing', all.filter((r) => r.slot !== 2), /\b2\b/],
    ['twice', [...all, record(plan.runs[1])], /\b1\b/],
    ['other', all.map((r) => (r.slot === 3 ? { ...r, round: 'someone-else' } : r)), /someone-else|\b3\b/],
    ['foreign', [...all, record(plan.runs[0], { slot: 9 })], /\b9\b/],
    ['wrongtool', all.map((r) => (r.slot === 1 ? { ...r, tool: 'nobody' } : r)), /\b1\b/],
  ];
  for (const [name, records, why] of cases) {
    assert.throws(() => collectRound({ round, recordsDir: folder(`bad-${name}`, records, [part()]) }), why, name);
  }
  assert.throws(() => collectRound({ round, recordsDir: folder('bad-part', all, [part({ round: 'someone-else' })]) }), /someone-else|part/);
});

test('fullshift collect writes the round file to --out and nothing else', () => {
  const dir = folder('cmd', full(), [part()]);
  const out = join(scratch, 'out-round.json');
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const res = spawnSync(process.execPath, [bin, 'collect', join(root, 'rounds', 'stand-in.json'), dir, '--out', out], { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  const file = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(file.example, true);
  assert.equal(file.runs.length, 4);
});
