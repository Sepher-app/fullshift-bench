import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce, TOOL_ID } from '../runner/run-once.mjs';
import { createArgs, handOptions } from '../runner/docker.mjs';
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
const chowns = (docker) => docker.calls.filter((c) => c.fn === 'handFolder');

test('on Linux /work is handed to the tool before its container starts, and back to the person after it is gone', { timeout: 90000 }, async () => {
  const { docker } = await go('finish', { platform: 'linux' });
  const at = (f) => docker.calls.findIndex(f);
  const [first, second] = chowns(docker);
  assert.equal(chowns(docker).length, 2);
  assert.deepEqual([first.uid, first.gid], [TOOL_ID, TOOL_ID]);
  assert.deepEqual([second.uid, second.gid], [process.getuid?.() ?? 0, process.getgid?.() ?? 0]);
  assert.equal(first.folder, second.folder);
  assert.deepEqual([first.image, second.image], [images.gate, images.gate], 'never the image of the tool');
  assert.ok(at((c) => c === first) < at((c) => c.fn === 'startContainer' && c.name.endsWith('-tool')));
  assert.ok(at((c) => c === second) > at((c) => c.fn === 'kill' && c.name.endsWith('-tool')));
});

test('the short container runs only the fixed chown, as root with two powers, no network, no variables and only the folder', () => {
  const o = handOptions({ runId: 'abcdef012345', name: 'fullshift-abcdef012345-chown-in', image: 'i', folder: '/f', uid: 1, gid: 2 });
  assert.deepEqual(o.command, ['/usr/bin/chown', '-hR', '1:2', '/work']);
  assert.deepEqual([o.user, o.workdir, o.networks, o.env], ['root', '/', ['none'], {}]);
  assert.deepEqual(o.capAdd, ['CHOWN', 'DAC_OVERRIDE'], 'DAC_READ_SEARCH would open any file of the disk');
  assert.deepEqual(o.mounts, [{ source: '/f', target: '/work' }]);
  assert.ok(!createArgs(o).join(' ').includes('seccomp'), 'it got the settings of the walls');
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
  const real = docker.handFolder;
  docker.handFolder = async (o) => {
    if (o.name.endsWith('-chown-in')) throw new Error('The folder of the run could not be handed to ' + o.uid + ':' + o.gid + ' (chown ended with code 1).');
    return real(o);
  };
  await assert.rejects(go('finish', { platform: 'linux', docker }), /could not be handed to 64001:64001/);
  assert.equal(starts(docker).some((c) => c.name.endsWith('-tool')), false);
});

test('a failed hand-back is written in the record\'s reason and does not hide the first reason', { timeout: 90000 }, async () => {
  const docker = createPretendDocker();
  const real = docker.handFolder;
  docker.handFolder = async (o) => {
    if (o.name.endsWith('-chown-out')) throw new Error('The folder of the run could not be handed to ' + o.uid + ':' + o.gid + ' (chown ended with code 1).');
    return real(o);
  };
  const { result } = await go('crash', { platform: 'linux', docker });
  assert.match(result.record.why, /stopped with an error/);
  assert.match(result.record.why, /handed back/);
});

test('the number of the user fullshift is the same in runner and in docker/tool.Dockerfile', () => {
  const text = readFileSync(resolve('docker', 'tool.Dockerfile'), 'utf8');
  assert.match(text, new RegExp(`groupadd --gid ${TOOL_ID} fullshift`));
  assert.match(text, new RegExp(`useradd --uid ${TOOL_ID} --gid ${TOOL_ID}`));
});
