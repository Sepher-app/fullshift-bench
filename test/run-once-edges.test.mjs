import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'e'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `edges-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeJob(dir, request) {
  const folder = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), folder, { recursive: true });
  const file = join(folder, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request }));
  return folder;
}

async function maker() {
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } },
  });
  cleanups.push(() => m.close());
  return m;
}

function start(request, extra = {}) {
  const dir = scratch();
  const workDir = join(dir, 'work');
  const outDir = join(dir, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const docker = createPretendDocker();
  const job = makeJob(dir, request);
  const reviewer = async () => ({ verdict: 'merge', reason: 'Looks right.' });
  const promise = () =>
    runOnce({
      job, connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images,
      timeLimitMs: 60000, reviewer, ...extra,
    });
  return { docker, promise };
}

test('the grader can only write in its scratch folder', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', { upstream: m.url });
  await r.promise();
  const grader = r.docker.calls.find((c) => c.fn === 'startContainer' && JSON.stringify(c.command).includes('grade-box'));
  assert.ok(grader, 'no grader container');
  for (const mount of grader.mounts) {
    if (mount.target === '/fullshift/scratch') continue;
    assert.equal(mount.readOnly, true, `${mount.target} is writable in the grader`);
  }
});

test('a finished tool whose change the reviewer turns down is not a finished run', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', {
    upstream: m.url,
    reviewer: async () => ({ verdict: 'no', reason: 'Not right.' }),
  });
  const { record } = await r.promise();
  assert.equal(record.ended, 'finished');
  assert.equal(record.finished, false);
  assert.match(record.why, /Point 4/);
});

test('a connector with an empty name is recorded under its file name', { timeout: 120000 }, async () => {
  const m = await maker();
  const dir = scratch();
  const file = join(dir, 'nameless-tool.mjs');
  const source = readFileSync(connector, 'utf8');
  assert.ok(source.includes("name: 'box-stand-in'"));
  writeFileSync(file, source.replace("name: 'box-stand-in'", "name: ''"));
  const r = start('finish', { upstream: m.url, connector: file });
  const { record } = await r.promise();
  assert.equal(record.tool, 'nameless-tool');
});
