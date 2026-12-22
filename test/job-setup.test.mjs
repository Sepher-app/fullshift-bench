import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJob } from '../runner/job.mjs';

const good = {
  id: 'sample-1',
  kind: 'bug',
  size: 'S',
  request: 'Fix the thing.',
  oldTests: ['node', '--test', 'test/old.test.mjs'],
  hiddenTests: ['node', '--test', 'test/hidden.test.mjs'],
  testFiles: ['test/**'],
};

function makeJob(name, job) {
  const folder = join('test', '.work', `${name}-${process.pid}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(folder, 'start'), { recursive: true });
  mkdirSync(join(folder, 'hidden'));
  writeFileSync(join(folder, 'job.json'), JSON.stringify(job));
  return folder;
}

test('a job without setup, or with an empty setup list, reads back setup as []', async () => {
  for (const [name, job] of [
    ['job-setup-missing', good],
    ['job-setup-empty', { ...good, setup: [] }],
  ]) {
    const folder = makeJob(name, job);
    try {
      const read = await readJob(folder);
      assert.deepEqual(read.setup, []);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    assert.equal(existsSync(folder), false);
  }
});

test('a setup list of two commands is read back exactly as written', async () => {
  const setup = [
    ['npm', 'ci', '--ignore-scripts'],
    ['node', 'tools/prepare.mjs', 'offline'],
  ];
  const folder = makeJob('job-setup-two', { ...good, setup });
  try {
    const read = await readJob(folder);
    assert.deepEqual(read.setup, setup);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a setup that is a string, a flat list, or holds an empty or blank command is refused naming setup', async () => {
  const wrong = [
    'npm install',
    ['npm install'],
    [[]],
    [[''], ['node', 'x.mjs']],
    [5],
  ];
  let n = 0;
  for (const setup of wrong) {
    const folder = makeJob(`job-setup-bad-${n++}`, { ...good, setup });
    try {
      await assert.rejects(
        async () => readJob(folder),
        (e) => e instanceof Error && e.message.includes('setup'),
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
});
