import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runOnce } from '../runner/run-once.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'f'.repeat(24);
const filesConnector = resolve('test', 'stand-ins', 'files-connector.mjs');
const boxConnector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool-abc', base: 'fullshift-tool-base', gate: 'fullshift-gate:test' };
const homeFilesFile = resolve('runner', 'home-files.mjs');
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `homefiles-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  return dir;
}

function makeJob(dir, request) {
  const folder = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), folder, { recursive: true });
  const file = join(folder, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request, setup: [['node', '-e', '0']] }));
  return folder;
}

async function run(request, connector = filesConnector) {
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
  const order = [];
  const { exec, execToEnd } = docker;
  docker.exec = (o) => {
    if (o.command.some((c) => String(c).includes('tool-box'))) order.push('box');
    return exec(o);
  };
  docker.execToEnd = (o) => {
    // the job's setup runs as fullshift too, so each step is known by its command and not by its user
    const words = o.command.join(' ');
    order.push(words.includes('home-files') ? 'settings' : /process\.kill\(-1|^chmod /.test(words) ? 'after' : 'setup');
    return execToEnd(o);
  };
  const result = await runOnce({
    job: makeJob(dir, request), connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images,
    upstream: m.url, timeLimitMs: 60000, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }),
  });
  return { result, docker, order, outDir };
}

test('the settings files are written as fullshift after setup and before the clock starts, without the real key', { timeout: 90000 }, async () => {
  const { result, docker, order } = await run('finish');
  assert.equal(result.ended, 'finished');
  assert.ok(order.includes('setup') && order.includes('settings') && order.includes('box'), order.join(', '));
  assert.ok(order.lastIndexOf('setup') < order.indexOf('settings'), 'after setup');
  assert.ok(order.indexOf('settings') < order.indexOf('box'), 'before the box program starts');
  const call = docker.calls.find((c) => c.fn === 'exec' && c.user === 'fullshift' && c.command.some((p) => String(p).includes('home-files')));
  assert.ok(call, 'a command of fullshift was run');
  assert.ok(call.command.some((c) => String(c).includes('home-files')), 'it runs home-files.mjs');
  assert.ok(!JSON.stringify(call).includes(KEY), 'the real key is in the command or its environment');
  const mounted = docker.calls.find((c) => c.fn === 'startContainer' && c.name.endsWith('-tool')).mounts;
  assert.ok(mounted.some((m) => m.target.endsWith('home-files.mjs') && m.readOnly), 'home-files.mjs is mounted read-only');
});

test('the grader container uses the base image and the tool container the tool image', { timeout: 90000 }, async () => {
  const { docker } = await run('finish');
  const started = docker.calls.filter((c) => c.fn === 'startContainer' && !/gate/.test(c.image) && c.image !== undefined);
  const tool = started.find((c) => c.name.endsWith('-tool'));
  const others = started.filter((c) => c !== tool);
  assert.equal(tool.image, images.tool);
  assert.ok(others.length > 0, 'the grader was started');
  for (const g of others) assert.equal(g.image, images.base);
});

test('a tool that is not in its image is not scored, not graded and not run again', { timeout: 90000 }, async () => {
  const { result, docker, outDir } = await run('missing');
  assert.equal(result.records.length, 1);
  assert.equal(result.record.ended, 'not found');
  assert.equal(result.record.scored, false);
  assert.ok(result.record.brokenBy, 'it is marked');
  assert.match(result.record.why, /not found/i);
  assert.match(result.record.why, /not the tool.s (failure|fault)/i);
  assert.equal(readdirSync(outDir).filter((f) => f.endsWith('.json')).length, 1);
  const tools = docker.calls.filter((c) => c.fn === 'startContainer' && c.name.endsWith('-tool'));
  assert.equal(tools.length, 1);
});

test('a connector without files gets no command as fullshift before the box program', { timeout: 90000 }, async () => {
  const { order } = await run('finish', boxConnector);
  assert.ok(order.includes('box'));
  assert.ok(order.slice(0, order.indexOf('box')).every((step) => step === 'setup'), order.join(', '));
  assert.ok(!order.includes('settings'), 'settings files were written');
});

test('a settings path that leaves the home folder is refused with the path named', async () => {
  const { homeFiles } = await import(pathToFileURL(homeFilesFile).href);
  for (const bad of [process.platform === 'win32' ? 'C:\\x\\y' : '/x/y', '../x', 'a/../../x']) {
    const connector = { files: () => ({ [bad]: 'text' }) };
    assert.throws(() => homeFiles(connector, {}, resolve('test', '.work', 'some-home')), (e) => e.message.includes(bad), bad);
  }
});

test('run as a program it writes the files under HOME', () => {
  mkdirSync(resolve('test', '.work'), { recursive: true });
  const home = mkdtempSync(join(resolve('test', '.work'), 'home-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [homeFilesFile, filesConnector], {
    env: { ...process.env, HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: 'http://meter.test:1', ANTHROPIC_API_KEY: 'made-up-token' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const written = JSON.parse(readFileSync(join(home, '.files-tool', 'settings.json'), 'utf8'));
  assert.deepEqual(written, { baseUrl: 'http://meter.test:1', token: 'made-up-token' });
});
