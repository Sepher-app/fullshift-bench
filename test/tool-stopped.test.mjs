import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'c'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `stopped-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  return dir;
}

function makeJob(dir, request) {
  const folder = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), folder, { recursive: true });
  const file = join(folder, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request }));
  return folder;
}

// Runs one run and notes, at the moment the tool container is killed or removed, whether the work folder was already copied.
async function runNoting(request, extra = {}) {
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } },
  });
  cleanups.push(() => m.close());
  const dir = scratch();
  const workDir = join(dir, 'work');
  const outDir = join(dir, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const docker = createPretendDocker();
  const seen = { starts: [], stops: [] };
  const { startContainer, kill, removeRun } = docker;
  docker.startContainer = (o) => { seen.starts.push(o); return startContainer(o); };
  const copied = () => existsSync(outDir) && readdirNames(outDir).some((n) => n.endsWith('-folder'));
  docker.kill = (o) => {
    if (o.name.endsWith('-tool')) seen.stops.push(copied());
    return kill(o);
  };
  docker.removeRun = (o) => {
    seen.stops.push(copied());
    return removeRun(o);
  };
  const result = await runOnce({
    job: makeJob(dir, request), connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images,
    upstream: m.url, timeLimitMs: 60000, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), ...extra,
  });
  return { result, seen };
}

import { readdirSync } from 'node:fs';
function readdirNames(dir) {
  return readdirSync(dir);
}

test('the tool container is made with exactly the powers KILL, SETGID and SETUID', { timeout: 90000 }, async () => {
  const { seen } = await runNoting('finish');
  const tool = seen.starts.find((o) => o.image === images.tool);
  assert.deepEqual([...tool.capAdd].sort(), ['KILL', 'SETGID', 'SETUID']);
});

test('the tool container is killed before the work folder is copied, for a finished run', { timeout: 90000 }, async () => {
  const { result, seen } = await runNoting('finish');
  assert.equal(result.ended, 'finished');
  assert.ok(seen.stops.length > 0, 'the tool container was never killed');
  assert.equal(seen.stops[0], false, 'the folder was copied before the tool container was ended');
});

test('the tool container is killed before the work folder is copied, for a run past its limit', { timeout: 90000 }, async () => {
  const { result, seen } = await runNoting('hang', { timeLimitMs: 1500 });
  assert.equal(result.ended, 'time limit');
  assert.ok(seen.stops.length > 0, 'the tool container was never killed');
  assert.equal(seen.stops[0], false, 'the folder was copied before the tool container was ended');
});
