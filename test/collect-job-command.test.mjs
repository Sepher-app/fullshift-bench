import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProgram, endTree } from '../runner/process.mjs';
import { readJob } from '../runner/job.mjs';
import { makeSampleProject } from './helpers/sample-git-project.mjs';

const tool = fileURLToPath(new URL('../tools/collect-job.mjs', import.meta.url));

function toolEnv() {
  const env = { PATH: process.env.PATH ?? process.env.Path ?? '' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

/** Starts `node tools/collect-job.mjs <args>` in `cwd` and returns { code, stdout, stderr }. */
async function runTool(args, cwd) {
  const child = startProgram(process.execPath, [tool, ...args], { cwd, env: toolEnv() });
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
  return {
    code,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
  };
}

/** Writes settings.json in <root>/settings with relative paths: clone, target and workDir are beside it. */
function writeSettings(project, more = {}) {
  const folder = join(project.root, 'settings');
  mkdirSync(folder, { recursive: true });
  const settings = {
    clone: '../clone',
    before: project.before,
    after: project.after,
    target: '../jobs/job-1',
    workDir: '../work',
    ...project.settings,
    ...more,
  };
  const file = join(folder, 'settings.json');
  writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

test('a settings file with paths beside it makes a job folder that readJob reads, and exits 0', async () => {
  const project = await makeSampleProject('collect-command-good');
  try {
    mkdirSync(project.jobs, { recursive: true });
    const file = writeSettings(project);
    // Run from the project root, not the settings folder: relative paths must follow the settings file.
    const result = await runTool([file], project.root);
    assert.equal(result.code, 0, result.stderr);
    const folder = join(project.jobs, 'job-1');
    assert.equal(resolve(result.stdout.trim()), folder);
    assert.equal(readJob(folder).id, 'sample-sum');
  } finally {
    project.remove();
  }
});

test('a settings file whose target already exists exits 1 and gives the reason in plain words', async () => {
  const project = await makeSampleProject('collect-command-taken');
  try {
    mkdirSync(join(project.jobs, 'taken'), { recursive: true });
    const file = writeSettings(project, { target: '../jobs/taken' });
    const result = await runTool([file], project.root);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /already exists/i);
    assert.doesNotMatch(result.stderr, /\.mjs:\d+/, 'no stack trace');
    assert.equal(result.stdout.trim(), '', 'a refusal prints no job folder');
  } finally {
    project.remove();
  }
});

test('run with no settings file, it prints how to use it and exits 2', async () => {
  const result = await runTool([], dirname(tool));
  assert.equal(result.code, 2);
  const output = result.stdout + result.stderr;
  assert.match(output, /usage/i);
  assert.match(output, /settings/i);
});
