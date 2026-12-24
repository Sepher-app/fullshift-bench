import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce, TOOL_ID } from '../runner/run-once.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'q'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
async function go(request, { platform, docker = createPretendDocker(), signal, timeLimitMs = 60000 } = {}) {
  const dir = resolve('test', '.work', `owner-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  mkdirSync(join(dir, 'out'), { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const file = join(job, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request }));
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 10 } },
  });
  cleanups.push(() => m.close());
  const result = await runOnce({
    job, connector, key: KEY, model: 'claude-opus-5-6', outDir: join(dir, 'out'), workDir: join(dir, 'work'),
    docker, images, timeLimitMs, upstream: m.url, platform, signal, mayRetry: async () => false,
  });
  return { result, docker };
}

const starts = (docker) => docker.calls.filter((c) => c.fn === 'startContainer');
const chowns = (docker) => starts(docker).filter((c) => c.command[0] === '/usr/bin/chown');

test('on Linux a short container hands /work to the tool before its container starts, and back to the person after', { timeout: 90000 }, async () => {
  const { docker } = await go('finish', { platform: 'linux' });
  const order = starts(docker).map((c) => (c.command[0] === '/usr/bin/chown' ? c.command[2] : c.name.replace(/^.*-/, '')));
  const toolAt = order.indexOf('tool');
  assert.deepEqual(order.slice(0, 3).filter((x) => x !== 'gate'), [`${TOOL_ID}:${TOOL_ID}`, 'tool']);
  const [first, second] = chowns(docker);
  assert.ok(toolAt > order.indexOf(`${TOOL_ID}:${TOOL_ID}`));
  assert.equal(second.command[2], `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`);
  assert.ok(docker.calls.findIndex((c) => c === second) > docker.calls.findIndex((c) => c.fn === 'kill' && c.name.endsWith('-tool')));
  for (const c of [first, second]) {
    assert.deepEqual(c.command.slice(0, 2), ['/usr/bin/chown', '-hR']);
    assert.equal(c.command[3], '/work');
    assert.equal(c.user, 'root');
    assert.deepEqual([...c.capAdd].sort(), ['CHOWN', 'DAC_READ_SEARCH']);
    assert.deepEqual(c.networks, ['none']);
    assert.deepEqual(c.env, {});
    assert.equal(c.workdir, '/');
    assert.equal(c.mounts.length, 1);
    assert.equal(c.mounts[0].target, '/work');
    assert.equal(c.image, images.tool);
  }
});

test('on Windows and Mac no short container hands over the folder', { timeout: 90000 }, async () => {
  for (const platform of ['win32', 'darwin']) {
    const { docker } = await go('finish', { platform });
    assert.equal(chowns(docker).length, 0);
  }
});

test('the folder goes back to the person whatever way the run ended', { timeout: 120000 }, async () => {
  const ways = {
    crash: () => go('crash', { platform: 'linux' }),
    'time limit': () => go('hang', { platform: 'linux', timeLimitMs: 500 }),
    stopped: async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1500);
      return go('hang', { platform: 'linux', signal: controller.signal });
    },
  };
  for (const [way, make] of Object.entries(ways)) {
    const { docker } = await make();
    assert.equal(chowns(docker).length, 2, way);
  }
});

test('when the tool\'s container cannot start, the folder still goes back to the person', { timeout: 90000 }, async () => {
  const docker = createPretendDocker();
  const real = docker.startContainer;
  docker.startContainer = async (o) => {
    if (o.name.endsWith('-tool')) throw new Error('no container today');
    return real(o);
  };
  await assert.rejects(go('finish', { platform: 'linux', docker }), /no container today/);
  assert.equal(chowns(docker).length, 2);
});

test('a hand-over that ends with a code other than 0 ends the run in plain words before the tool starts', { timeout: 90000 }, async () => {
  const docker = createPretendDocker();
  const real = docker.waitExit;
  docker.waitExit = async (o) => (o.name.endsWith('-chown-in') ? 1 : real(o));
  await assert.rejects(go('finish', { platform: 'linux', docker }), /could not be handed to 64001:64001/);
  assert.equal(starts(docker).some((c) => c.name.endsWith('-tool')), false);
});

test('a failed hand-back is written in the record\'s reason and does not hide the first reason', { timeout: 90000 }, async () => {
  const docker = createPretendDocker();
  const real = docker.waitExit;
  docker.waitExit = async (o) => (o.name.endsWith('-chown-out') ? 1 : real(o));
  const { result } = await go('crash', { platform: 'linux', docker });
  assert.match(result.record.why, /stopped with an error/);
  assert.match(result.record.why, /handed back/);
});

test('the number of the user fullshift is the same in runner and in docker/tool.Dockerfile', () => {
  const text = readFileSync(resolve('docker', 'tool.Dockerfile'), 'utf8');
  assert.match(text, new RegExp(`groupadd --gid ${TOOL_ID} fullshift`));
  assert.match(text, new RegExp(`useradd --uid ${TOOL_ID} --gid ${TOOL_ID}`));
});
