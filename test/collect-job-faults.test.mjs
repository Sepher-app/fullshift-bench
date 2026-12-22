import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectJob } from '../runner/collect-job.mjs';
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

async function refused(project, more, pattern) {
  mkdirSync(project.jobs, { recursive: true });
  await assert.rejects(
    () => collectJob(options(project, more)),
    (e) => {
      assert.match(e.message, pattern);
      return true;
    },
  );
  assert.equal(existsSync(join(project.jobs, 'job-1')), false);
  assert.deepEqual(readdirSync(project.jobs), []);
}

// Fails on the old source; with the real change it fails on every odd run and passes on every even one.
const EVERY_SECOND =
  "const fs=require('fs');" +
  "if(fs.readFileSync('src/sum.mjs','utf8').includes('a - b'))process.exit(1);" +
  "const f=process.env.FLAKY_FILE;fs.appendFileSync(f,'x');" +
  'process.exit(fs.readFileSync(f,"utf8").length%2===1?1:0)';

// Passes on the old source for the old tests only when the counter is even.
const OLD_EVERY_SECOND =
  "const fs=require('fs');const f=process.env.FLAKY_FILE;fs.appendFileSync(f,'x');" +
  'process.exit(fs.readFileSync(f,"utf8").length%2===1?1:0)';

test('a hidden test that fails on every second run is refused as unsteady, naming the tests', async () => {
  const project = await makeSampleProject('faults-flaky');
  try {
    await refused(
      project,
      { hiddenTests: ['node', '-e', EVERY_SECOND], env: { ...baseEnv, FLAKY_FILE: join(project.root, 'count.txt') } },
      /unsteady.*hidden tests/i,
    );
  } finally {
    project.remove();
  }
});

test('old tests that fail once and then pass at the start are refused as unsteady', async () => {
  const project = await makeSampleProject('faults-flaky-old');
  try {
    await refused(
      project,
      { oldTests: ['node', '-e', OLD_EVERY_SECOND], env: { ...baseEnv, FLAKY_FILE: join(project.root, 'count.txt') } },
      /unsteady.*old tests/i,
    );
  } finally {
    project.remove();
  }
});

async function addGitlink(project, path) {
  const sha = '1234567890123456789012345678901234567890';
  await git(project.clone, ['update-index', '--add', '--cacheinfo', `160000,${sha},${path}`]);
  await git(project.clone, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'submodule']);
  return (await git(project.clone, ['rev-parse', 'HEAD'])).stdout.toString('utf8').trim();
}

const POINTER =
  'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 12345\n';

test('a commit that holds a submodule or a Git LFS pointer is refused, naming its path', async () => {
  const project = await makeSampleProject('faults-content');
  try {
    const withLink = await addGitlink(project, 'vendor/lib');
    await refused(project, { after: withLink }, /submodule.*vendor\/lib/i);

    const next = await project.extraCommit({ 'src/sum.mjs': 'export const sum = (a, b) => a + b; // again\n', 'test/sum-adds.test.mjs': '// edited 1\n' });
    await refused(project, { before: withLink, after: next }, /submodule.*vendor\/lib/i);

    const lfsAfter = await project.extraCommit({ 'assets/big.bin': POINTER });
    await refused(project, { after: lfsAfter }, /LFS.*assets\/big\.bin/i);

    const lfsNext = await project.extraCommit({ 'src/sum.mjs': 'export const sum = (a, b) => a + b; // third\n', 'test/sum-adds.test.mjs': '// edited 2\n' });
    await refused(project, { before: lfsAfter, after: lfsNext }, /LFS.*assets\/big\.bin/i);
  } finally {
    project.remove();
  }
});

test('a request that names the change by number or links into the project is refused; colours and code are not names', async () => {
  const project = await makeSampleProject('faults-request');
  try {
    const bad = [
      ['Fix #123 please.', /number/i],
      ['See owner/repo#123 for the bug.', /number/i],
      ['Look at https://example.com/owner/project/issues/7 first.', /link/i],
      ['The old page https://example.com/owner/project is wrong.', /link/i],
    ];
    for (const [request, pattern] of bad) await refused(project, { request }, pattern);

    mkdirSync(project.jobs, { recursive: true });
    const request = 'Make sum add. Use colour #123abc.\n```\nissue #123\n```\nThe `#456` text stays.';
    const { folder } = await collectJob(options(project, { request }));
    assert.ok(existsSync(join(folder, 'job.json')));
  } finally {
    project.remove();
  }
});
