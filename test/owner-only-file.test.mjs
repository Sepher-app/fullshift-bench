import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'd'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `owner-${process.pid}-${counter++}`);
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

// One run; notes the order of the commands run as fullshift, the kill of the tool container and the copy of the folder.
async function runNoting(request, extra = {}) {
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } },
  });
  cleanups.push(() => m.close());
  const dir = scratch();
  const outDir = join(dir, 'out');
  const workDir = join(dir, 'work');
  mkdirSync(outDir);
  mkdirSync(workDir);
  const docker = createPretendDocker();
  const events = [];
  const copied = () => readdirSync(outDir).some((x) => x.endsWith('-folder'));
  const { execToEnd, kill, exec } = docker;
  let boxEnded = false;
  docker.exec = (o) => {
    const child = exec(o);
    if (o.command.some((c) => String(c).includes('tool-box'))) child.on('close', () => (boxEnded = true));
    return child;
  };
  docker.execToEnd = (o) => {
    if (o.user === 'fullshift') events.push({ what: 'as fullshift', command: o.command, boxEnded, killed: events.some((e) => e.what === 'kill'), copied: copied() });
    return execToEnd(o);
  };
  docker.kill = (o) => {
    if (o.name.endsWith('-tool')) events.push({ what: 'kill', copied: copied() });
    return kill(o);
  };
  const result = await runOnce({
    job: makeJob(dir, request), connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images,
    upstream: m.url, timeLimitMs: 60000, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), ...extra,
  });
  return { result, events, docker };
}

test('files are made readable for everyone as fullshift, after the tool ended and before its container is killed and the folder is copied', { timeout: 90000 }, async () => {
  const { result, events } = await runNoting('finish');
  assert.equal(result.ended, 'finished');
  const mine = events.filter((e) => e.what === 'as fullshift');
  assert.equal(mine.length, 2);
  assert.equal(mine[0].command[0], 'node', 'the programs of fullshift are ended first');
  assert.deepEqual(mine[1].command, ['chmod', '-R', 'a+rX', '/work']);
  for (const e of mine) {
    assert.equal(e.boxEnded, true, 'it ran before the tool ended');
    assert.equal(e.killed, false, 'it ran after the container was killed');
    assert.equal(e.copied, false, 'it ran after the folder was copied');
  }
  assert.ok(events.some((e) => e.what === 'kill'));
  assert.ok(existsSync(result.toolFolder));
});

test('a run past its time limit does not wait on the files and is still ended', { timeout: 90000 }, async () => {
  const { result, events } = await runNoting('hang', { timeLimitMs: 1500 });
  assert.equal(result.ended, 'time limit');
  assert.deepEqual(events.filter((e) => e.what === 'as fullshift'), []);
});
