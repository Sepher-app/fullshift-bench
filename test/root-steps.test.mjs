import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as runOnceModule from '../runner/run-once.mjs';
import { runOnce } from '../runner/run-once.mjs';
import { checkHandExit } from '../runner/docker.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

// The Builder exports from runner/run-once.mjs a pure function
//   toolContainerSteps({ setup, request, limitMs, hasFiles })
// that runBox uses. It returns
//   { container: { user, workdir, command },
//     steps: [{ id, user, command, env, workdir }] }
// in the order they run. The ids are 'setup' (one per job setup command), 'settings' (the connector's
// files, only when hasFiles), 'box' (the box program), 'end-programs' and 'open-files' (the steps that
// take the folder out). Every step names its user, 'fullshift' or 'root'.

test('handing the folder over passes on code 0 and fails by name on any other code', () => {
  assert.doesNotThrow(() => checkHandExit(0, { uid: 64001, gid: 64001 }));
  assert.throws(() => checkHandExit(1, { uid: 64001, gid: 64001 }), /could not be handed to 64001:64001 \(chown ended with code 1\)/);
});

const KEY = 'sk-test-' + 'c'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function plan(extra = {}) {
  assert.equal(typeof runOnceModule.toolContainerSteps, 'function', 'run-once.mjs does not export toolContainerSteps');
  return runOnceModule.toolContainerSteps({
    setup: [['npm', 'install'], ['node', 'prepare.mjs']],
    request: 'finish',
    limitMs: 60000,
    hasFiles: true,
    ...extra,
  });
}

const rootOwnedFolder = /^\/(usr\/local\/sbin|usr\/local\/bin|usr\/sbin|usr\/bin|sbin|bin)$/;

test('the tool\'s container itself runs as fullshift', () => {
  const { container } = plan();
  assert.equal(container.user, 'fullshift');
});

test('the job\'s setup runs as fullshift', () => {
  const setups = plan().steps.filter((s) => s.id === 'setup');
  assert.equal(setups.length, 2);
  for (const s of setups) assert.equal(s.user, 'fullshift', s.command.join(' '));
});

test('the steps that take the folder out and the connector\'s settings files run as fullshift', () => {
  const { steps } = plan();
  for (const id of ['settings', 'end-programs', 'open-files']) {
    const found = steps.filter((s) => s.id === id);
    assert.ok(found.length >= 1, `no step ${id}`);
    for (const s of found) assert.equal(s.user, 'fullshift', id);
  }
});

test('the box program is the only root step and runs node from a fixed place with a fixed PATH and no file the tool can write', () => {
  const { steps } = plan();
  const roots = steps.filter((s) => s.user === 'root');
  assert.deepEqual(roots.map((s) => s.id), ['box']);
  const box = roots[0];
  // node from a fixed, root-owned place, never looked up on a changeable PATH
  assert.match(box.command[0], /^\/usr\/(local\/)?bin\/node$/);
  // it imports only the read-only files under /fullshift
  assert.equal(box.command[1], '/fullshift/runner/tool-box.mjs');
  for (const arg of box.command.slice(1)) assert.ok(arg.startsWith('/fullshift/'), arg);
  // a fixed PATH of root-owned system folders only
  assert.ok(box.env.PATH, 'no fixed PATH');
  for (const folder of box.env.PATH.split(':')) assert.match(folder, rootOwnedFolder, folder);
  // nothing that makes node read a module or setting from elsewhere
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'LD_PRELOAD', 'LD_LIBRARY_PATH']) {
    assert.ok(!(key in box.env), key);
  }
  // as root it does not stand in the job's folder, where a package.json or config could be read
  assert.ok(!['/work', '/tmp'].includes(box.workdir) && !box.workdir.startsWith('/work/') && !box.workdir.startsWith('/home/'), `workdir ${box.workdir}`);
});

test('without settings files the plan has no settings step', () => {
  const { steps } = runOnceModule.toolContainerSteps({ setup: [], request: 'finish', limitMs: 60000 });
  assert.deepEqual(steps.map((s) => s.id), ['box', 'end-programs', 'open-files']);
});

test('a run with settings files writes them with the settings step and opens the folder after a normal end', { timeout: 120000 }, async () => {
  const dir = resolve('test', '.work', `root-steps-files-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  mkdirSync(join(dir, 'out'), { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const file = join(job, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request: 'finish', setup: [['node', '-e', '0']] }));
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } },
  });
  cleanups.push(() => m.close());
  const docker = createPretendDocker();
  const execs = [];
  const { exec, execToEnd } = docker;
  docker.exec = (o) => { execs.push(o); return exec(o); };
  docker.execToEnd = (o) => { execs.push(o); return execToEnd(o); };
  await runOnce({
    job, connector: resolve('test', 'stand-ins', 'files-connector.mjs'), key: KEY, model: 'claude-opus-5-6',
    outDir: join(dir, 'out'), workDir: join(dir, 'work'), docker, images,
    timeLimitMs: 60000, upstream: m.url, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }),
  });
  const settings = execs.find((o) => o.command.includes('/fullshift/runner/home-files.mjs'));
  assert.ok(settings, 'the settings files were never written');
  assert.equal(settings.user, 'fullshift');
  assert.ok(execs.some((o) => o.command[0] === 'chmod' && o.command.includes('/work')), 'the folder was not opened after the tool ended');
});

test('a run really starts the tool container and the job\'s setup as fullshift and the box program with a fixed PATH', { timeout: 120000 }, async () => {
  const dir = resolve('test', '.work', `root-steps-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  mkdirSync(join(dir, 'out'), { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const file = join(job, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request: 'finish', setup: [['node', '-e', '0']] }));
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } },
  });
  cleanups.push(() => m.close());
  const docker = createPretendDocker();
  const seen = { starts: [], execs: [] };
  const { startContainer, exec } = docker;
  const { execToEnd } = docker;
  docker.startContainer = (o) => { seen.starts.push(o); return startContainer(o); };
  docker.exec = (o) => { seen.execs.push(o); return exec(o); };
  docker.execToEnd = (o) => { seen.execs.push(o); return execToEnd(o); };
  await runOnce({
    job, connector, key: KEY, model: 'claude-opus-5-6', outDir: join(dir, 'out'), workDir: join(dir, 'work'), docker, images,
    timeLimitMs: 60000, upstream: m.url, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }),
  });
  const tool = seen.starts.find((o) => o.image === images.tool && !JSON.stringify(o.command ?? []).includes('grade-box'));
  assert.equal(tool.user, 'fullshift');
  const setup = seen.execs.find((o) => JSON.stringify(o.command) === JSON.stringify(['node', '-e', '0']));
  assert.equal(setup.user, 'fullshift');
  const box = seen.execs.find((o) => JSON.stringify(o.command).includes('tool-box'));
  assert.match(box.command[0], /^\/usr\/(local\/)?bin\/node$/);
  assert.match(box.env.PATH, /^\/usr\/local\/sbin:/);
});


let ownerCounter = 0;
async function runOnPlatform(platform, docker) {
  const dir = resolve('test', '.work', `rootowner-${process.pid}-${ownerCounter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  mkdirSync(join(dir, 'out'), { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const file = join(job, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request: 'finish' }));
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 10 } },
  });
  cleanups.push(() => m.close());
  return runOnce({
    job, connector, key: KEY, model: 'claude-opus-5-6', outDir: join(dir, 'out'), workDir: join(dir, 'work'), docker, images,
    timeLimitMs: 60000, upstream: m.url, platform, mayRetry: async () => false,
  });
}
const chownStarts = (docker) => docker.calls.filter((c) => c.fn === 'handFolder');

test('a hand-over that ends with code 0 lets a Linux run go on and the folder is handed twice', { timeout: 90000 }, async () => {
  const docker = createPretendDocker();
  await runOnPlatform('linux', docker);
  assert.equal(chownStarts(docker).length, 2);
});

test('on Windows and Mac a run hands nothing over, neither to the tool nor back', { timeout: 90000 }, async () => {
  for (const platform of ['win32', 'darwin']) {
    const docker = createPretendDocker();
    await runOnPlatform(platform, docker);
    assert.equal(chownStarts(docker).length, 0, platform);
  }
});

test('when handing the folder to the tool fails on Linux, it is still handed back to the person', { timeout: 90000 }, async () => {
  const docker = createPretendDocker();
  const real = docker.handFolder;
  docker.handFolder = async (o) => {
    if (o.name.endsWith('-chown-in')) { await real(o); throw new Error('The folder of the run could not be handed to ' + o.uid + ':' + o.gid + ' (chown ended with code 1).'); }
    return real(o);
  };
  await assert.rejects(runOnPlatform('linux', docker), /could not be handed to 64001:64001/);
  assert.equal(chownStarts(docker).length, 2);
});
