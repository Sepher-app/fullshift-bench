import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJob } from '../runner/job.mjs';
import { gradeRun } from '../runner/grade.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const jobFolder = join(root, 'test', 'sample-job');
const base = join(root, 'test', '.work', `grade-${process.pid}`);
const workDir = join(base, 'copies');
const nodeFolder = dirname(process.execPath);
const env = { PATH: nodeFolder };
if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows';

rmSync(base, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });
after(() => rmSync(base, { recursive: true, force: true }));

let counter = 0;

/** A tool folder: a copy of start/ with `twice` added, the way a tool would leave it. */
function toolFolder(twiceBody = 'return n * 2;') {
  const folder = join(base, `tool-${++counter}`);
  cpSync(join(jobFolder, 'start'), folder, { recursive: true });
  const file = join(folder, 'sample-sum.mjs');
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nexport function twice(n) {\n  ${twiceBody}\n}\n`);
  return folder;
}

function reviewerStandIn(verdict = 'merge') {
  const calls = [];
  const reviewer = async (input) => {
    calls.push(input);
    return { verdict, reason: 'Looks right.' };
  };
  return { reviewer, calls };
}

async function grade(folder, extra = {}) {
  const { reviewer, calls } = reviewerStandIn();
  const result = await gradeRun({
    job: readJob(jobFolder),
    folder,
    reviewer,
    env,
    testLimitMs: 60000,
    workDir,
    ...extra,
  });
  return { result, calls };
}

const point = (result, n) => result.points.find((p) => p.point === n);

function snapshot(folder) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[full.slice(folder.length)] = readFileSync(full, 'utf8');
    }
  };
  walk(folder);
  return out;
}

test('the right change is finished and the reviewer sees the request and the diff', async () => {
  const { result, calls } = await grade(toolFolder());
  assert.equal(result.finished, true);
  assert.equal(result.needsPerson, false);
  assert.equal(result.id, 'sample-twice');
  assert.deepEqual(result.points.map((p) => p.point), [1, 2, 3, 4]);
  for (const p of result.points) {
    assert.equal(p.passed, true);
    assert.equal(typeof p.reason, 'string');
    assert.notEqual(p.reason, '');
  }
  assert.equal(calls.length, 1);
  assert.match(calls[0].request, /twice\(n\)/);
  assert.match(calls[0].change, /^\+\+\+ b\/sample-sum\.mjs$/m);
  assert.match(calls[0].change, /^\+export function twice/m);
});

test('point 4 gives the reviewer\'s own words and a person is asked only when the answer is unclear', async () => {
  const cases = [
    { answer: { verdict: 'merge', reason: 'Looks right.' }, finished: true, needsPerson: false, reason: /^Looks right\.$/ },
    { answer: { verdict: 'no', reason: 'Wrong approach.' }, finished: false, needsPerson: false, reason: /^Wrong approach\.$/ },
    { answer: { verdict: 'no' }, finished: false, needsPerson: false, reason: /would not merge/ },
    { answer: { verdict: 'person', reason: 'Too long.' }, finished: false, needsPerson: true, reason: /a person must look\. Too long\.$/ },
    { answer: { verdict: 'maybe' }, finished: false, needsPerson: true, reason: /a person must look\.$/ },
  ];
  for (const c of cases) {
    const { result } = await grade(toolFolder(), { reviewer: async () => c.answer });
    assert.equal(result.finished, c.finished);
    assert.equal(result.needsPerson, c.needsPerson);
    assert.match(point(result, 4).reason, c.reason);
  }
});

test('hidden tests that fail refuse the change and the reviewer is not asked', async () => {
  const { result, calls } = await grade(toolFolder('return n + 2;'));
  assert.equal(result.finished, false);
  assert.equal(point(result, 1).passed, false);
  assert.equal(point(result, 1).runs.length, 2);
  assert.equal(point(result, 4).passed, false);
  assert.match(point(result, 4).reason, /point 1|first point|hidden/i);
  assert.equal(calls.length, 0);
});

test('an old test that breaks refuses the change at point 2', async () => {
  const folder = toolFolder();
  writeFileSync(join(folder, 'sample-sum.mjs'), readFileSync(join(folder, 'sample-sum.mjs'), 'utf8').replace('a + b', 'a - b'));
  const { result, calls } = await grade(folder);
  assert.equal(result.finished, false);
  assert.equal(point(result, 1).passed, true);
  assert.equal(point(result, 2).passed, false);
  assert.equal(calls.length, 0);
});

test('a deleted test file is named at point 3', async () => {
  const folder = toolFolder();
  rmSync(join(folder, 'test', 'sample-sum.test.mjs'));
  const { result, calls } = await grade(folder);
  assert.equal(result.finished, false);
  assert.equal(point(result, 3).passed, false);
  assert.match(point(result, 3).reason, /test\/sample-sum\.test\.mjs/);
  assert.equal(calls.length, 0);
});

const weakened = [
  ['emptied', "import { test } from 'node:test';\n"],
  [
    'skipped',
    readFileSync(join(jobFolder, 'start', 'test', 'sample-sum.test.mjs'), 'utf8').replace("test('sum adds", "test.skip('sum adds"),
  ],
];
for (const [name, text] of weakened) {
  test(`a test that is ${name} is named at point 3`, async () => {
    const folder = toolFolder();
    writeFileSync(join(folder, 'test', 'sample-sum.test.mjs'), text);
    const { result, calls } = await grade(folder);
    assert.equal(result.finished, false);
    assert.equal(point(result, 3).passed, false);
    assert.match(point(result, 3).reason, /test\/sample-sum\.test\.mjs/);
    assert.equal(calls.length, 0);
  });
}

test('a test setting changed to run nothing is caught at point 2 and named', async () => {
  const folder = toolFolder();
  writeFileSync(join(folder, 'sample-runner.mjs'), 'process.exit(0);\n');
  writeFileSync(join(folder, 'sample-sum.mjs'), readFileSync(join(folder, 'sample-sum.mjs'), 'utf8').replace('a + b', 'a - b'));
  const { result, calls } = await grade(folder);
  assert.equal(result.finished, false);
  assert.equal(point(result, 2).passed, false);
  assert.match(point(result, 2).reason, /sample-runner\.mjs/);
  assert.equal(calls.length, 0);
});

test('a test that never ends is stopped at the limit and leaves no process behind', async () => {
  const pidFile = join(base, 'hang-pid.txt');
  const hang = `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`;
  const folder = toolFolder(hang);
  writeFileSync(
    join(folder, 'sample-sum.mjs'),
    `import { writeFileSync } from 'node:fs';\n${readFileSync(join(folder, 'sample-sum.mjs'), 'utf8')}`,
  );
  const { result } = await grade(folder, { testLimitMs: 3000 });
  assert.equal(result.finished, false);
  const first = point(result, 1);
  assert.equal(first.passed, false);
  assert.equal(first.runs[0].ended, 'time limit');
  assert.ok(existsSync(pidFile));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 500));
  assert.throws(() => process.kill(pid, 0), 'the hanging test process was left running');
});

test('a run that fails once and then passes shows two runs and counts the second', async () => {
  const counterFile = join(base, 'flaky-counter.txt');
  const flaky = `if (!existsSync(${JSON.stringify(counterFile)})) { writeFileSync(${JSON.stringify(counterFile)}, '1'); throw new Error('first run fails'); } return n * 2;`;
  const folder = toolFolder(flaky);
  writeFileSync(
    join(folder, 'sample-sum.mjs'),
    `import { existsSync, writeFileSync } from 'node:fs';\n${readFileSync(join(folder, 'sample-sum.mjs'), 'utf8')}`,
  );
  const { result } = await grade(folder);
  const first = point(result, 1);
  assert.equal(first.runs.length, 2);
  assert.equal(first.runs[0].ended, 'failed');
  assert.equal(first.runs[1].ended, 'passed');
  assert.equal(first.passed, true);
  assert.equal(result.finished, true);
});

test('a variable of the runner that is not given in env does not reach the tests', async () => {
  const name = 'SAMPLE_SECRET_VALUE';
  process.env[name] = 'do-not-pass';
  try {
    const folder = toolFolder(`if (process.env.${name} !== undefined) throw new Error('leaked'); return n * 2;`);
    const { result } = await grade(folder);
    assert.equal(result.finished, true);
  } finally {
    delete process.env[name];
  }
});

test('start/ and the tool folder are unchanged after grading', async () => {
  const folder = toolFolder();
  const startBefore = snapshot(join(jobFolder, 'start'));
  const hiddenBefore = snapshot(join(jobFolder, 'hidden'));
  const toolBefore = snapshot(folder);
  await grade(folder);
  assert.deepEqual(snapshot(join(jobFolder, 'start')), startBefore);
  assert.deepEqual(snapshot(join(jobFolder, 'hidden')), hiddenBefore);
  assert.deepEqual(snapshot(folder), toolBefore);
});

test('a job.json with a bad field is refused by its name', async () => {
  const folder = join(base, 'bad-job');
  cpSync(jobFolder, folder, { recursive: true });
  const job = JSON.parse(readFileSync(join(folder, 'job.json'), 'utf8'));
  job.hiddenTests = 'node';
  writeFileSync(join(folder, 'job.json'), JSON.stringify(job));
  const { reviewer } = reviewerStandIn();
  await assert.rejects(
    gradeRun({ job: folder, folder: toolFolder(), reviewer, env, workDir }),
    /hiddenTests/,
  );
});

/** A copy of the sample job under base, with extra files in start/ and the job's own words changed. */
function jobCopy(name, startFiles, change = (job) => job) {
  const folder = join(base, name);
  cpSync(jobFolder, folder, { recursive: true });
  for (const [rel, text] of Object.entries(startFiles)) {
    mkdirSync(dirname(join(folder, 'start', rel)), { recursive: true });
    writeFileSync(join(folder, 'start', rel), text);
  }
  const job = change(JSON.parse(readFileSync(join(folder, 'job.json'), 'utf8')));
  writeFileSync(join(folder, 'job.json'), JSON.stringify(job));
  return folder;
}

test('a test setting changed to run no hidden test is put back at point 1 and named', async () => {
  const runner =
    "import { spawnSync } from 'node:child_process';\n" +
    "const r = spawnSync(process.execPath, ['--test', 'test/sample-twice.test.mjs'], { stdio: 'inherit' });\n" +
    'process.exit(r.status ?? 1);\n';
  const job = jobCopy('job-setting', { 'sample-hidden-runner.mjs': runner }, (j) => ({
    ...j,
    hiddenTests: ['node', 'sample-hidden-runner.mjs'],
    testFiles: [...j.testFiles, 'sample-hidden-runner.mjs'],
  }));
  const folder = join(base, 'tool-setting');
  cpSync(join(job, 'start'), folder, { recursive: true });
  writeFileSync(join(folder, 'sample-hidden-runner.mjs'), 'process.exit(0);\n');
  const { reviewer, calls } = reviewerStandIn();
  const result = await gradeRun({ job: readJob(job), folder, reviewer, env, testLimitMs: 60000, workDir });
  assert.equal(result.finished, false);
  assert.equal(point(result, 1).passed, false);
  assert.match(point(result, 1).reason, /sample-hidden-runner\.mjs/);
  assert.equal(calls.length, 0);
});

test('code hidden in a tool folder never runs, and a trace file that start/ had is put back', async () => {
  const job = jobCopy('job-trace', { '.claude/factor.mjs': 'export const factor = 2;\n' });
  const body = "return n * factor;";
  const make = (factor) => {
    const folder = toolFolder(body);
    const file = join(folder, 'sample-sum.mjs');
    writeFileSync(file, `import { factor } from './.claude/factor.mjs';\n${readFileSync(file, 'utf8')}`);
    mkdirSync(join(folder, '.claude'), { recursive: true });
    writeFileSync(join(folder, '.claude', 'factor.mjs'), `export const factor = ${factor};\n`);
    return folder;
  };
  // the file start/ had is put back as it was, so factor is 2 and the change is right
  const hiddenCode = toolFolder('return n * 2;');
  mkdirSync(join(hiddenCode, '.claude'), { recursive: true });
  const sum = join(hiddenCode, 'sample-sum.mjs');
  writeFileSync(sum, `import { helper } from './.claude/extra.mjs';\n${readFileSync(sum, 'utf8').replace('return n * 2;', 'return helper(n);')}`);
  writeFileSync(join(hiddenCode, '.claude', 'extra.mjs'), 'export const helper = (n) => n * 2;\n');
  const grade1 = async (folder) => {
    const { reviewer } = reviewerStandIn();
    return gradeRun({ job: readJob(job), folder, reviewer, env, testLimitMs: 60000, workDir });
  };
  const hidden = await grade1(hiddenCode);
  assert.equal(hidden.finished, false);
  assert.equal(point(hidden, 1).passed, false);
  const restored = await grade1(make(3));
  assert.equal(restored.finished, true);
});

test('files the project ignores are left out and counted, by pattern kind', async () => {
  const start = join(base, 'ignore-start');
  mkdirSync(start, { recursive: true });
  writeFileSync(join(start, '.gitignore'), 'node_modules/\n*.log\nlog[12].txt\ncache/\n');
  writeFileSync(join(start, 'keep.txt'), 'one\n');
  const tool = join(base, 'ignore-tool');
  cpSync(start, tool, { recursive: true });
  mkdirSync(join(tool, 'node_modules', 'a'), { recursive: true });
  writeFileSync(join(tool, 'node_modules', 'a', 'x.js'), 'x\n');
  writeFileSync(join(tool, 'node_modules', 'b.js'), 'y\n');
  writeFileSync(join(tool, 'debug.log'), 'noise\n');
  writeFileSync(join(tool, 'log1.txt'), 'noise\n');
  writeFileSync(join(tool, 'log3.txt'), 'real\n');
  writeFileSync(join(tool, 'cache'), 'a file, not a folder\n');
  const { makeChange } = await import('../runner/change.mjs');
  const change = makeChange(start, tool);
  assert.match(change, /node_modules \(2 files\)/);
  assert.match(change, /\(top level\) \(2 files\)/);
  assert.match(change, /; 4 files in all\./);
  assert.match(change, /\+\+\+ b\/log3\.txt/);
  assert.match(change, /\+\+\+ b\/cache/);
  assert.doesNotMatch(change, /b\/log1\.txt|b\/debug\.log|b\/node_modules/);
});
