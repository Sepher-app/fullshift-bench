// Builds a small Node project with git history for the job collector tests.
// Git runs through runner/process.mjs; no git config is written and nothing uses the network.
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { startProgram, endTree } from '../../runner/process.mjs';

export const SAMPLE_DATE = '2024-03-05T10:20:30+00:00';
export const SAMPLE_ADDRESS_WITH_TOKEN = 'https://someone:secret-token@example.com/owner/project.git';
export const SAMPLE_ADDRESS_CLEAN = 'https://example.com/owner/project.git';

export function gitEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH ?? process.env.Path ?? '',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Sample Author',
    GIT_AUTHOR_EMAIL: 'sample@example.invalid',
    GIT_COMMITTER_NAME: 'Sample Author',
    GIT_COMMITTER_EMAIL: 'sample@example.invalid',
    GIT_AUTHOR_DATE: SAMPLE_DATE,
    GIT_COMMITTER_DATE: SAMPLE_DATE,
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

/** Runs git in a folder and returns { code, stdout (Buffer), stderr (string) }. */
export async function git(cwd, args) {
  const child = startProgram('git', args, { cwd, env: gitEnv() });
  const out = [];
  const err = [];
  child.stdout.on('data', (d) => out.push(d));
  child.stderr.on('data', (d) => err.push(d));
  child.stdin.end();
  const code = await new Promise((done) => {
    child.on('error', () => done(-1));
    child.on('close', done);
  });
  await endTree(child);
  const result = { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') };
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result;
}

export async function gitText(cwd, args) {
  return (await git(cwd, args)).stdout.toString('utf8').trim();
}

function put(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

const sumBefore = 'export function sum(a, b) {\n  return a - b;\n}\n';
const sumAfter = 'export function sum(a, b) {\n  return a + b;\n}\n';

const runner = `import { spawnSync } from 'node:child_process';
const run = spawnSync(process.execPath, ['--test', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(run.status ?? 1);
`;

const oldTest = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from '../src/sum.mjs';
test('sum of zeros', () => assert.equal(sum(0, 0), 0));
`;

const hiddenTest = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from '../src/sum.mjs';
test('sum adds', () => assert.equal(sum(2, 3), 5));
`;

export async function commitAll(clone, message) {
  await git(clone, ['add', '-A']);
  await git(clone, ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
  return gitText(clone, ['rev-parse', 'HEAD']);
}

/**
 * Makes test/.work/<name>-<pid>/clone with two commits: `before` (a project whose old test passes)
 * and `after` (fixes src/sum.mjs and adds the hidden test test/sum-adds.test.mjs).
 * Returns the folders, the commits, the job settings that fit, and helpers for the refusal variants.
 */
export async function makeSampleProject(name, { license = true, beforeFiles = {}, afterFiles = {} } = {}) {
  const root = resolve('test', '.work', `${name}-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  const clone = join(root, 'clone');
  mkdirSync(clone, { recursive: true });
  await git(clone, ['init', '-q', '-b', 'main']);
  await git(clone, ['remote', 'add', 'origin', SAMPLE_ADDRESS_WITH_TOKEN]);
  const files = {
    '.gitignore': 'node_modules/\n',
    'src/sum.mjs': sumBefore,
    'test/old.test.mjs': oldTest,
    'scripts/run-tests.mjs': runner,
  };
  if (license) files.LICENSE = 'MIT License\n\nPermission is granted for the sample.\n';
  put(clone, { ...files, ...beforeFiles });
  const before = await commitAll(clone, 'first');
  put(clone, { 'src/sum.mjs': sumAfter, 'test/sum-adds.test.mjs': hiddenTest, ...afterFiles });
  const after = await commitAll(clone, 'fix sum');
  return {
    root,
    clone,
    before,
    after,
    jobs: join(root, 'jobs'),
    settings: {
      id: 'sample-sum',
      kind: 'bug',
      size: 'S',
      request: 'The sum function subtracts instead of adding. Make it add.',
      oldTests: ['node', 'scripts/run-tests.mjs', 'test/old.test.mjs'],
      hiddenTests: ['node', 'scripts/run-tests.mjs', 'test/sum-adds.test.mjs'],
      testFiles: ['test/**'],
      setup: [],
    },
    /** Adds a commit on top of `after` that writes and removes the given files. */
    async extraCommit(write, remove = []) {
      put(clone, write);
      for (const r of remove) rmSync(join(clone, r), { force: true });
      return commitAll(clone, 'extra');
    },
    /** A commit on a side branch started from `before`; HEAD goes back to main. */
    async siblingCommit() {
      await git(clone, ['checkout', '-q', '-b', 'side', before]);
      put(clone, { 'src/other.mjs': 'export const other = 1;\n', 'test/other.test.mjs': oldTest });
      const sibling = await commitAll(clone, 'side');
      await git(clone, ['checkout', '-q', 'main']);
      return sibling;
    },
    remove() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
