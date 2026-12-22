import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectJob } from '../runner/collect-job.mjs';
import { readJob } from '../runner/job.mjs';
import { gradeRun } from '../runner/grade.mjs';
import { makeSampleProject, git } from './helpers/sample-git-project.mjs';

const baseEnv = {
  PATH: process.env.PATH ?? process.env.Path ?? '',
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
};

function options(project, more = {}) {
  return {
    clone: project.clone,
    before: project.before,
    after: project.after,
    target: join(project.jobs, 'job-1'),
    ...project.settings,
    env: baseEnv,
    workDir: join(project.root, 'work'),
    testLimitMs: 60000,
    ...more,
  };
}

const point = (result, n) => result.points.find((p) => p.point === n);

async function refused(project, more, pattern) {
  mkdirSync(project.jobs, { recursive: true });
  const parent = readdirSync(project.jobs).sort();
  await assert.rejects(
    () => collectJob(options(project, more)),
    (e) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, pattern);
      return true;
    },
  );
  assert.deepEqual(readdirSync(project.jobs).sort(), parent, 'parent folder changed');
  assert.equal(existsSync(join(project.jobs, 'job-1')), false);
  const work = join(project.root, 'work');
  if (existsSync(work)) assert.deepEqual(readdirSync(work), [], 'temporary folders left behind');
}

test('a collected job fails its hidden tests at the start and is finished with the real change', async () => {
  const project = await makeSampleProject('proof-good');
  try {
    mkdirSync(project.jobs, { recursive: true });
    const { folder } = await collectJob(options(project));
    const job = readJob(folder);
    const reviewer = async () => ({ verdict: 'merge', reason: 'Looks right.' });
    const grade = (tool) =>
      gradeRun({ job, folder: tool, reviewer, env: baseEnv, testLimitMs: 60000, workDir: join(project.root, 'grading') });

    const atStart = join(project.root, 'tool-start');
    cpSync(join(folder, 'start'), atStart, { recursive: true });
    const failing = await grade(atStart);
    assert.equal(point(failing, 1).passed, false, 'hidden tests must fail at the start');

    const atAfter = join(project.root, 'tool-after');
    cpSync(join(folder, 'start'), atAfter, { recursive: true });
    const fixed = (await git(project.clone, ['show', `${project.after}:src/sum.mjs`])).stdout;
    writeFileSync(join(atAfter, 'src', 'sum.mjs'), fixed);
    const passing = await grade(atAfter);
    for (const n of [1, 2, 3]) assert.equal(point(passing, n).passed, true, `point ${n}`);
  } finally {
    project.remove();
  }
});

test('a job that does not prove out is refused with its own reason and leaves nothing behind', async () => {
  const project = await makeSampleProject('proof-refuse');
  const flakyFile = join(project.root, 'flaky-counter.txt');
  const flakyScript =
    "const fs=require('fs');const f=process.env.FLAKY_FILE;fs.appendFileSync(f,'x');" +
    "process.exit(fs.readFileSync(f,'utf8').length%2===1?1:0)";
  try {
    mkdirSync(project.root, { recursive: true });
    // A real change that breaks the old test: sum(0, 0) is no longer 0.
    const breaking = await project.extraCommit({
      'src/sum.mjs': 'export function sum(a, b) {\n  return a + b + 1;\n}\n',
    });
    const cases = [
      ['old tests fail at the start', {}, { oldTests: ['node', '-e', 'process.exit(1)'] }, /old tests/i],
      ['hidden tests already pass at the start', {}, { hiddenTests: ['node', '-e', 'process.exit(0)'] }, /already pass/i],
      ['the real change breaks an old test', {}, { after: breaking }, /point|old tests|fail/i],
      [
        'a flaky hidden test',
        {},
        { hiddenTests: ['node', '-e', flakyScript], env: { ...baseEnv, FLAKY_FILE: flakyFile } },
        /unsteady|unstable|flaky|differ/i,
      ],
    ];
    const reasons = new Set();
    for (const [name, , more, pattern] of cases) {
      mkdirSync(project.jobs, { recursive: true });
      const parent = readdirSync(project.jobs).sort();
      await assert.rejects(
        () => collectJob(options(project, more)),
        (e) => {
          assert.match(e.message, pattern, name);
          reasons.add(e.message);
          return true;
        },
        name,
      );
      assert.deepEqual(readdirSync(project.jobs).sort(), parent, `${name}: parent changed`);
      const work = join(project.root, 'work');
      if (existsSync(work)) assert.deepEqual(readdirSync(work), [], `${name}: temporary folders left`);
    }
    assert.equal(reasons.size, cases.length, 'each refusal has its own reason');
  } finally {
    project.remove();
  }
});

test('a project whose setup writes node_modules is collected only with setup run', async () => {
  const install =
    "import { mkdirSync, writeFileSync } from 'node:fs';\n" +
    "mkdirSync('node_modules/sample-dep', { recursive: true });\n" +
    "writeFileSync('node_modules/sample-dep/index.mjs', 'export const double = (n) => n * 2;\\n');\n";
  const hidden =
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    "import { triple } from '../src/triple.mjs';\nimport { double } from '../node_modules/sample-dep/index.mjs';\n" +
    "test('triple doubled', () => assert.equal(double(triple(1)), 6));\n";
  const project = await makeSampleProject('proof-setup');
  try {
    const before = await project.extraCommit({ 'sample-install.mjs': install });
    const after = await project.extraCommit({
      'src/triple.mjs': 'export const triple = (n) => n * 3;\n',
      'test/sum-adds.test.mjs': hidden,
    });
    const more = {
      before,
      after,
      hiddenTests: ['node', 'scripts/run-tests.mjs', 'test/sum-adds.test.mjs'],
    };
    await refused(project, { ...more, setup: [] }, /point|fail|hidden/i);
    const { folder } = await collectJob(options(project, { ...more, setup: [['node', 'sample-install.mjs']] }));
    assert.deepEqual(readJob(folder).setup, [['node', 'sample-install.mjs']]);
    assert.equal(existsSync(join(folder, 'start', 'node_modules')), false);
    assert.ok(readFileSync(join(folder, 'job.json'), 'utf8').includes('sample-install.mjs'));
  } finally {
    project.remove();
  }
});
