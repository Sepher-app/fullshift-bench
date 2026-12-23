import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addRounds } from '../runner/add-rounds.mjs';
import { JOBS_NEEDED, collectRound } from '../runner/collect-round.mjs';
import { planRound } from '../runner/round.mjs';
import { scoreRound } from '../site/score.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'add-rounds-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

// An example round file as collect writes it: 8 jobs, two tools, one run each.
function made(name, changes = {}, { jobs = 8, prefix = name } = {}) {
  const runs = [];
  for (let i = 0; i < jobs; i++) {
    for (const tool of ['alpha', 'beta']) {
      runs.push({
        tool, job: `${prefix}-job-${i}`, kind: 'fix', size: 'small', n: 1,
        finished: (i + (tool === 'alpha' ? 0 : 1)) % 2 === 0, why: null,
        modelUsd: 1, minutes: 2, asks: 0, version: tool === 'alpha' ? '1.0.0' : '2.0.0', paidBy: tool === 'beta' ? 'plan' : 'key',
      });
    }
  }
  return {
    example: true, name, model: 'm-1', reviewModel: 'r-1', jobsIn: jobs, jobsNeeded: 40, early: true,
    spentKeyUsd: jobs + 0.5, spentPlanUsd: jobs, date: `2026-01-0${name.length}`, baseline: 'base-1', moneyStopUsd: { S: 5, M: 20, L: 60 },
    runs, reviewerUsd: 0.5, spentUsd: 2 * jobs + 0.5, needsPerson: 1, unscored: 1,
    unscoredRuns: [{ tool: 'alpha', job: `${prefix}-x`, why: `unscored in ${name}` }], ...changes,
  };
}

const withRuns = (round, map) => ({ ...round, runs: round.runs.map(map) });

const refusals = [
  ['another model', [made('a'), made('b', { model: 'm-2' })], /model/i, ['m-1', 'm-2']],
  ['another review model', [made('a'), made('b', { reviewModel: 'r-2' })], /review/i, ['r-1', 'r-2']],
  ['other money stop', [made('a'), made('b', { moneyStopUsd: { S: 5, M: 10, L: 60 } })], /money/i, ['M', '20', '10']],
  ['other money stop as plain numbers', [made('a', { moneyStopUsd: 100 }), made('b', { moneyStopUsd: 200 })], /money/i, ['100', '200']],
  ['another baseline', [made('a'), made('b', { baseline: 'base-2' })], /baseline/i, ['base-1', 'base-2']],
  ['a job in two rounds', [made('a'), made('b', {}, { prefix: 'a' })], /job/i, ['a-job-0', 'a', 'b']],
  ['two rounds with the same name', [made('a'), made('a', {}, { prefix: 'other' })], /name|twice|same/i, ['a']],
  ['a tool missing in one round', [made('a'), withRuns(made('b'), (r) => r)].map((r, i) => (i ? { ...r, runs: r.runs.filter((x) => x.tool !== 'beta') } : r)), /beta/, ['beta', 'b']],
  ['a tool with another version', [made('a'), withRuns(made('b'), (r) => (r.tool === 'alpha' ? { ...r, version: '1.0.1' } : r))], /version/i, ['alpha', '1.0.0', '1.0.1']],
  ['a tool paid another way', [made('a'), withRuns(made('b'), (r) => (r.tool === 'alpha' ? { ...r, paidBy: 'plan' } : r))], /paid|plan/i, ['alpha']],
  ['an example round with a real one', [made('a'), made('b', { example: false })], /example true or false/, ['a', 'b']],
  ['a file without version', [made('a'), withRuns(made('b'), ({ version, ...r }) => r)], /version/i, ['version']],
  ['a file without paidBy', [made('a'), withRuns(made('b'), ({ paidBy, ...r }) => r)], /paidBy/, ['paidBy']],
  ['a file without reviewModel', [made('a'), (({ reviewModel, ...r }) => r)(made('b'))], /reviewModel/, ['reviewModel']],
];

for (const [title, files, pattern, mentions] of refusals) {
  test(`add refuses ${title}, naming what differs`, () => {
    assert.throws(() => addRounds(files), (e) => {
      assert.match(e.message, pattern);
      for (const m of mentions) assert.ok(e.message.includes(m), `message lacks "${m}": ${e.message}`);
      return true;
    });
  });
}

test('three example rounds of 8 jobs give one table of 24 jobs, early, with the money added up', () => {
  const files = [made('a'), made('bb'), made('ccc')];
  const out = addRounds(files);
  assert.equal(out.example, true);
  assert.equal(out.jobsIn, 24);
  assert.equal(out.jobsNeeded, JOBS_NEEDED);
  assert.equal(out.early, true);
  assert.equal(out.runs.length, 48);
  assert.doesNotThrow(() => scoreRound(out.runs));
  assert.deepEqual(out.rounds, files.map((f) => ({ name: f.name, date: f.date })));
  assert.equal(out.name, 'a + bb + ccc');
  assert.equal(out.model, 'm-1');
  assert.equal(out.reviewModel, 'r-1');
  assert.equal(out.date, files[2].date);
  assert.equal(out.reviewerUsd, 1.5);
  assert.equal(out.spentUsd, 3 * (16.5));
  assert.equal(out.spentKeyUsd, 3 * 8.5);
  assert.equal(out.spentPlanUsd, 24);
  assert.equal(out.needsPerson, 3);
  assert.equal(out.unscored, 3);
  assert.equal(out.unscoredRuns.length, 3);
});

test('five example rounds of 8 jobs give 40 jobs and are not early', () => {
  const out = addRounds(['a', 'bb', 'ccc', 'dddd', 'eeeee'].map((n) => made(n)));
  assert.equal(out.jobsIn, 40);
  assert.equal(out.early, false);
});

test('the same money stops in another order of the names are the same', () => {
  const out = addRounds([made('a'), made('b', { moneyStopUsd: { L: 60, S: 5, M: 20 } })]);
  assert.equal(out.jobsIn, 16);
});

// Round files as the real collectRound writes them, from records written to a folder.
function collected(name, jobs = 8) {
  const round = {
    name, model: 'claude-opus-5-6', reviewModel: 'claude-opus-5-6', tools: ['alpha', 'beta'], tries: 1, limitUsd: 1e6,
    baseline: 'alpha', moneyStopUsd: { S: 5, M: 20, L: 60 }, pay: { alpha: 'key', beta: 'key' },
    jobs: Array.from({ length: jobs }, (_, i) => ({ folder: `x-${i}`, id: `${name}-job-${i}`, size: 'S', request: 'r' })),
  };
  const dir = join(scratch, `records-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  planRound(round).runs.forEach((run, i) => writeFileSync(join(dir, `r-${i}.json`), JSON.stringify({
    tool: run.tool, job: run.job, kind: 'fix', size: run.size, n: run.n, finished: run.slot % 3 !== 0, why: null,
    modelUsd: 1, minutes: 2, asks: 0, version: '1.0.0', runId: `${name}-${i}`, scored: true, needsPerson: false,
    round: name, slot: run.slot, standIn: true, paidBy: 'key', end: `2026-02-0${(name.length % 9) + 1}`,
  })));
  writeFileSync(join(dir, 'round-part-0-ab.json'), JSON.stringify({ round: name, reviewerUsd: 0.25 }));
  return collectRound({ round, recordsDir: dir });
}

function addCommand(names, outName) {
  const dir = mkdtempSync(join(scratch, 'real-'));
  const files = names.map((n) => {
    const file = join(dir, `${n}.json`);
    writeFileSync(file, JSON.stringify(typeof n === 'string' && !n.includes('.') ? collected(n) : n));
    return file;
  });
  const out = join(dir, outName);
  const r = spawnSync(process.execPath, [join(root, 'bin', 'fullshift.mjs'), 'add', ...files, '--out', out], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  return { out, file: JSON.parse(readFileSync(out, 'utf8')) };
}

test('real collect files added with the command: three rounds of 8 jobs are early, five are not', () => {
  const three = addCommand(['ra', 'rbb', 'rccc'], 'three.json').file;
  assert.equal(three.jobsIn, 24);
  assert.equal(three.early, true);
  const five = addCommand(['ra', 'rbb', 'rccc', 'rdddd', 'reeeee'], 'five.json').file;
  assert.equal(five.jobsIn, 40);
  assert.equal(five.early, false);
});

test('a round file made by add can be added again and the rounds list names every single round', () => {
  const first = addCommand(['ra', 'rbb'], 'first.json').file;
  const again = addRounds([first, collected('rccc')]);
  assert.deepEqual(again.rounds.map((r) => r.name), ['ra', 'rbb', 'rccc']);
  assert.equal(again.jobsIn, 24);
  assert.throws(() => addRounds([first, collected('ra', 2)]), /same name.*ra/);
});

test('the add command writes one file, and a refused pair exits 1 and writes none', () => {
  const dir = mkdtempSync(join(scratch, 'cli-'));
  const [a, b, bad, out, out2] = ['a.json', 'b.json', 'bad.json', 'c.json', 'd.json'].map((f) => join(dir, f));
  writeFileSync(a, JSON.stringify(made('a')));
  writeFileSync(b, JSON.stringify(made('bb')));
  writeFileSync(bad, JSON.stringify(made('cc', { model: 'm-2' })));
  const cli = (...args) => spawnSync(process.execPath, [join(root, 'bin', 'fullshift.mjs'), 'add', ...args], { encoding: 'utf8', timeout: 30000 });
  const ok = cli(a, b, '--out', out);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).jobsIn, 16);
  const refused = cli(a, bad, '--out', out2);
  assert.equal(refused.status, 1);
  assert.ok(`${refused.stdout}${refused.stderr}`.includes('m-2'));
  assert.equal(existsSync(out2), false);
});
