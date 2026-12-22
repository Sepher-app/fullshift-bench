import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

function makeJob(name, job, { start = true, hidden = true, raw } = {}) {
  const folder = join('test', '.work', `${name}-${process.pid}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  if (start) mkdirSync(join(folder, 'start'));
  if (hidden) mkdirSync(join(folder, 'hidden'));
  if (raw !== undefined) writeFileSync(join(folder, 'job.json'), raw);
  else if (job) writeFileSync(join(folder, 'job.json'), JSON.stringify(job));
  return folder;
}

const faults = [
  ['id', { ...good, id: '' }],
  ['kind', { ...good, kind: 5 }],
  ['request', { ...good, request: '' }],
  ['size', { ...good, size: 'XL' }],
  ['oldTests', { ...good, oldTests: 'node --test' }],
  ['hiddenTests', { ...good, hiddenTests: [] }],
  ['testFiles', { ...good, testFiles: ['/etc/*'] }],
  ['testFiles', { ...good, testFiles: ['../x'] }],
  ['job.json', null],
];

test('a job file with a missing or wrong field is refused by name', async () => {
  let n = 0;
  for (const [field, job] of faults) {
    const folder = makeJob(`job-file-${n++}`, job);
    try {
      await assert.rejects(async () => readJob(folder), (e) => e instanceof Error && e.message.includes(field));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  for (const [field, opts] of [['start', { start: false }], ['hidden', { hidden: false }]]) {
    const folder = makeJob(`job-file-${n++}`, good, opts);
    try {
      await assert.rejects(async () => readJob(folder), (e) => e.message.includes(field));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
});

test('a good job is read back with absolute start and hidden folders', async () => {
  const folder = makeJob('job-file-good', good);
  try {
    const job = await readJob(folder);
    assert.equal(job.id, 'sample-1');
    assert.equal(job.size, 'S');
    assert.deepEqual(job.oldTests, good.oldTests);
    assert.deepEqual(job.testFiles, good.testFiles);
    assert.equal(job.start, resolve(folder, 'start'));
    assert.equal(job.hidden, resolve(folder, 'hidden'));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  assert.equal(existsSync(folder), false);
});
