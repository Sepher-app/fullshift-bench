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
const scratch = mkdtempSync(join(work, 'round-plan-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const good = { name: 'tiny', model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['a', 'b'], tries: 2, limitUsd: 1000 };

function roundFile(name, changes) {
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

test('plan of the stand-in round prints 4 runs and the slots as one line of JSON, with no key and no Docker', () => {
  const text = plan(join(root, 'rounds', 'stand-in.json'));
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /\b4\b/);
  const json = plan(join(root, 'rounds', 'stand-in.json'), '--json');
  assert.equal(json.status, 0, json.stderr);
  const lines = json.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const out = JSON.parse(lines[0]);
  assert.equal(out.name, 'stand-in');
  assert.equal(out.runs, 4);
  assert.equal(out.fits, true);
  assert.ok(out.maxUsd > 0 && out.maxUsd <= out.limitUsd);
  assert.deepEqual(out.slots, [0, 1, 2, 3]);
});

test('a round whose most cost is over its limit exits 1 and says so', () => {
  const result = plan(roundFile('toosmall', { limitUsd: 0.01 }), '--json');
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout.trim().split('\n')[0]).fits, false);
});

test('the most a run can cost is its size money stop plus the most one review costs', async () => {
  const { readRound, runMaxUsd, reviewerMaxUsd, MONEY_STOP_USD } = await import('../runner/round.mjs');
  const round = readRound(roundFile('maxrun', {}));
  const job = round.jobs[0];
  const review = reviewerMaxUsd(round, job);
  assert.ok(review > 0);
  assert.ok(Math.abs(runMaxUsd(round, job) - (MONEY_STOP_USD[job.size] + review)) < 1e-9);
});

test('runs of one tool are never back to back when there are two tools or more', async () => {
  const { readRound, planRound } = await import('../runner/round.mjs');
  for (const [tools, tries] of [[['a', 'b'], 3], [['a', 'b', 'c'], 2], [['a'], 3]]) {
    const round = readRound(roundFile('spread', { tools, tries }));
    const { runs } = planRound(round);
    assert.equal(runs.length, tools.length * tries);
    runs.forEach((run, s) => {
      assert.equal(run.slot, s);
      assert.equal(run.tool, tools[s % tools.length]);
      if (tools.length > 1 && s > 0) assert.notEqual(run.tool, runs[s - 1].tool);
    });
  }
});

test('each wrong field of a round file is refused with its name', () => {
  const bad = [
    ['name', { name: 'x', _file: 'other' }],
    ['model', { model: 'no-such-model' }],
    ['reviewModel', { reviewModel: 'no-such-model' }],
    ['jobs', { jobs: [] }],
    ['tools', { tools: [] }],
    ['tools', { tools: ['a', 'a'] }],
    ['tools', { tools: ['bad name'] }],
    ['tries', { tries: 0 }],
    ['limitUsd', { limitUsd: 0 }],
    ['baseline', { baseline: 'zzz' }],
  ];
  bad.forEach(([field, changes], i) => {
    const { _file, ...rest } = changes;
    const file = roundFile(_file ?? `bad${i}`, rest);
    if (_file) writeFileSync(file, JSON.stringify({ ...good, name: 'x' }));
    const result = plan(file);
    assert.equal(result.status, 2, `${field}: ${result.stdout}${result.stderr}`);
    assert.ok(result.stderr.includes(field), `${field} not named in: ${result.stderr}`);
  });
});
