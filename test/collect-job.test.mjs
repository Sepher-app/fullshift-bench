import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { collectJob } from '../runner/collect-job.mjs';
import { readJob } from '../runner/job.mjs';
import {
  makeSampleProject,
  git,
  gitText,
  SAMPLE_ADDRESS_CLEAN,
} from './helpers/sample-git-project.mjs';

function options(project, more = {}) {
  return {
    clone: project.clone,
    before: project.before,
    after: project.after,
    target: join(project.jobs, 'job-1'),
    ...project.settings,
    env: { PATH: process.env.PATH ?? process.env.Path ?? '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    workDir: join(project.root, 'work'),
    testLimitMs: 60000,
    ...more,
  };
}

function walk(folder, rel = '') {
  const found = [];
  for (const entry of readdirSync(join(folder, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...walk(folder, path));
    else found.push(path);
  }
  return found.sort();
}

async function treeFiles(clone, commit) {
  const out = await gitText(clone, ['ls-tree', '-r', '--name-only', commit]);
  return out.split('\n').filter(Boolean).sort();
}

async function cloneState(clone) {
  return [
    await gitText(clone, ['status', '--porcelain=v2', '--branch', '--untracked-files=all']),
    await gitText(clone, ['branch', '-a', '-v', '--no-abbrev']),
    await gitText(clone, ['rev-parse', 'HEAD']),
  ].join('\n--\n');
}

test('a good change becomes a job folder that readJob reads, with start/, hidden/ and source.json as described', async () => {
  const project = await makeSampleProject('collect-good');
  try {
    mkdirSync(project.jobs, { recursive: true });
    const result = await collectJob(options(project));
    const folder = join(project.jobs, 'job-1');
    assert.equal(result.folder, folder);

    const job = readJob(folder);
    assert.equal(job.id, 'sample-sum');
    assert.deepEqual(job.setup, []);

    const startFiles = walk(join(folder, 'start'));
    assert.deepEqual(startFiles, await treeFiles(project.clone, project.before));
    assert.equal(existsSync(join(folder, 'start', '.git')), false);
    for (const file of startFiles) {
      const expected = (await git(project.clone, ['show', `${project.before}:${file}`])).stdout;
      assert.deepEqual(readFileSync(join(folder, 'start', file)), expected, file);
    }

    assert.deepEqual(walk(join(folder, 'hidden')), ['test/sum-adds.test.mjs']);
    const hiddenAtAfter = (await git(project.clone, ['show', `${project.after}:test/sum-adds.test.mjs`])).stdout;
    assert.deepEqual(readFileSync(join(folder, 'hidden', 'test', 'sum-adds.test.mjs')), hiddenAtAfter);

    const text = readFileSync(join(folder, 'source.json'), 'utf8');
    assert.equal(text.includes('secret-token'), false);
    assert.equal(text.includes('someone'), false);
    const source = JSON.parse(text);
    assert.equal(source.address, SAMPLE_ADDRESS_CLEAN);
    assert.equal(source.before, project.before);
    assert.equal(source.after, project.after);
    assert.equal(new Date(source.mergedAt).toISOString(), '2024-03-05T10:20:30.000Z');
    assert.equal(source.license, 'LICENSE');
    assert.equal(source.files, 1);
    assert.equal(source.lines, 2);
    assert.deepEqual(result.source, source);
  } finally {
    project.remove();
  }
});

test('every refusal gives its own reason and leaves nothing behind', async () => {
  const project = await makeSampleProject('collect-refuse');
  const noLicense = await makeSampleProject('collect-nolicense', { license: false });
  try {
    mkdirSync(project.jobs, { recursive: true });
    mkdirSync(noLicense.jobs, { recursive: true });
    const base = project.after;
    const noTestChange = await project.extraCommit({ 'src/sum.mjs': 'export const sum = (a, b) => a + b;\n' });
    const onlyTests = await project.extraCommit({ 'test/more.test.mjs': 'export {};\n' });
    const deletesTest = await project.extraCommit({}, ['test/old.test.mjs']);
    const sibling = await project.siblingCommit();
    const missing = 'f'.repeat(40);
    mkdirSync(join(project.jobs, 'taken'));

    const cases = [
      ['target exists', project, { target: join(project.jobs, 'taken') }, /already exists/i],
      ['commit not in clone', project, { after: missing }, new RegExp(missing)],
      ['after does not follow before', project, { before: base, after: sibling }, /follow|ancestor/i],
      ['same commit twice', project, { before: base, after: base }, /follow|ancestor|differ|same/i],
      ['touches no test', project, { before: project.after, after: noTestChange }, /no test/i],
      ['only tests', project, { before: noTestChange, after: onlyTests }, /only test/i],
      ['deletes a test', project, { before: onlyTests, after: deletesTest }, /test\/old\.test\.mjs/],
      ['no licence', noLicense, {}, /licen[cs]e/i],
      ['request holds commit id', project, { request: `Fix it, see ${project.after}` }, /request/i],
      ['request holds short id in capitals', project, { request: `Fix ${project.after.slice(0, 8).toUpperCase()} please` }, /request/i],
      ['request holds a link', project, { request: 'Fix it like https://example.com/owner/project/pull/12' }, /request/i],
    ];

    const reasons = new Set();
    for (const [name, which, more, pattern] of cases) {
      const parentBefore = readdirSync(which.jobs).sort();
      const target = more.target ?? join(which.jobs, 'job-1');
      const state = await cloneState(which.clone);
      await assert.rejects(
        () => collectJob(options(which, more)),
        (e) => {
          assert.ok(e instanceof Error, name);
          assert.match(e.message, pattern, name);
          reasons.add(e.message);
          return true;
        },
        name,
      );
      assert.deepEqual(readdirSync(which.jobs).sort(), parentBefore, `${name}: parent folder changed`);
      if (!more.target) assert.equal(existsSync(target), false, `${name}: target exists`);
      assert.equal(await cloneState(which.clone), state, `${name}: clone changed`);
    }
    assert.ok(reasons.size >= cases.length - 1, 'reasons should differ');
  } finally {
    project.remove();
    noLicense.remove();
  }
});

test('a good collect leaves the clone the same, byte for byte, in status, branches and HEAD', async () => {
  const project = await makeSampleProject('collect-clone');
  try {
    mkdirSync(project.jobs, { recursive: true });
    const state = await cloneState(project.clone);
    await collectJob(options(project));
    assert.equal(await cloneState(project.clone), state);
    assert.equal(existsSync(join(project.clone, 'node_modules')), false);
  } finally {
    project.remove();
  }
});
