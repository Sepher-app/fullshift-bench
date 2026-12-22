import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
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
function scratch() {
  const dir = resolve('test', '.work', `box-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A copy of the sample job whose request picks what the stand-in tool does.
function makeJob(dir, request, extra = {}) {
  const folder = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), folder, { recursive: true });
  const file = join(folder, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request, ...extra }));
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

function run(extra) {
  const dir = scratch();
  const workDir = join(dir, 'work');
  const outDir = join(dir, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const docker = extra.docker ?? createPretendDocker();
  const options = {
    connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images, timeLimitMs: 60000,
    ...extra,
  };
  if (!options.job) options.job = makeJob(dir, 'finish');
  return { dir, workDir, outDir, docker, promise: () => runOnce(options) };
}

function walk(folder) {
  const found = [];
  for (const name of readdirSync(folder)) {
    const full = join(folder, name);
    found.push(full);
    if (statSync(full).isDirectory()) found.push(...walk(full));
  }
  return found;
}

function git(folder, ...args) {
  return execFileSync('git', ['-c', 'safe.directory=*', ...args], { cwd: folder, encoding: 'utf8' }).trim();
}

test('a finished run: the tool is only on the inner network, never sees the key, hidden/ or the job id, and runs setup before the clock', { timeout: 90000 }, async () => {
  const m = await maker();
  const setup = [['node', '-e', "require('fs').writeFileSync('setup-ran.txt', String(Date.now()))"]];
  const dir = scratch();
  const first = run({ job: makeJob(dir, 'finish', { setup }), upstream: m.url });
  const result = await first.promise();
  const { calls } = first.docker;

  // the tool's two networks come first; grading in its own container adds two more after
  const allNets = calls.filter((c) => c.fn === 'createNetwork');
  assert.equal(allNets.length, 4);
  const nets = allNets.slice(0, 2);
  const inner = nets.find((n) => n.internal);
  const outer = nets.find((n) => !n.internal);
  assert.ok(inner && outer);
  const starts = calls.filter((c) => c.fn === 'startContainer');
  const gate = starts.find((c) => c.image === images.gate);
  const tool = starts.find((c) => c.image === images.tool);
  assert.ok(gate && tool);
  assert.deepEqual([...gate.networks].sort(), [inner.name, outer.name].sort());
  assert.deepEqual(tool.networks, [inner.name]);

  assert.equal(gate.env.FULLSHIFT_KEY, KEY);
  assert.equal(gate.env.FULLSHIFT_UPSTREAM, m.url);
  assert.ok(gate.env.FULLSHIFT_RECORD);
  assert.equal(Number(gate.env.FULLSHIFT_MONEY_STOP_USD), 5);
  assert.notEqual(tool.env.ANTHROPIC_API_KEY, KEY);
  assert.ok(tool.env.ANTHROPIC_API_KEY);
  assert.match(tool.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(tool.env.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(tool.env.HTTP_PROXY, tool.env.HTTPS_PROXY);
  assert.ok(tool.env.NO_PROXY.includes('127.0.0.1'));
  const rest = calls.filter((c) => c !== gate);
  assert.ok(!JSON.stringify(rest).includes(KEY), 'the key is in a call that is not the gate container env');
  assert.ok(!JSON.stringify({ ...gate, env: {} }).includes(KEY));
  assert.ok(!JSON.stringify(result).includes(KEY));
  assert.ok(!walk(first.outDir).some((f) => !statSync(f).isDirectory() && readFileSync(f).includes(KEY)), 'the key is in a file');

  // nothing of the job's secrets in a mount, a call or a path
  const jobFolder = resolve(dir, 'a-job');
  for (const mount of tool.mounts) {
    assert.ok(!resolve(mount.source).startsWith(jobFolder), `a mount reaches the job folder: ${mount.source}`);
    assert.ok(!mount.source.toLowerCase().includes('sample-twice'));
  }
  assert.ok(!JSON.stringify(calls.filter((c) => c !== gate)).toLowerCase().includes('sample-twice'));
  assert.ok(!result.runId.includes('sample') && !result.runId.includes('twice'));
  const folderFiles = walk(result.toolFolder).filter((f) => !f.includes(`${join('.git', '')}`));
  assert.ok(!folderFiles.some((f) => /(^|[\\/])(hidden|source\.json)$/.test(f)));
  assert.ok(!existsSync(join(result.toolFolder, 'hidden')) && !existsSync(join(result.toolFolder, 'source.json')));
  assert.ok(resolve(result.toolFolder).startsWith(resolve(first.outDir)));

  // the tool's folder: a git repository, one commit by FullShift at a fixed date
  assert.equal(git(result.toolFolder, 'rev-list', '--count', 'HEAD'), '1');
  assert.equal(git(result.toolFolder, 'log', '-1', '--format=%an|%cn'), 'FullShift|FullShift');
  assert.ok(new Date(git(result.toolFolder, 'log', '-1', '--format=%aI')).getFullYear() < new Date().getFullYear());
  assert.match(readFileSync(join(result.toolFolder, 'sample-sum.mjs'), 'utf8'), /twice/);
  const again = await run({ job: makeJob(scratch(), 'finish'), upstream: m.url }).promise();
  assert.equal(git(again.toolFolder, 'rev-list', '--max-parents=0', 'HEAD'), git(result.toolFolder, 'rev-list', '--max-parents=0', 'HEAD'));

  // setup came before the clock started, and the tool's record says it finished
  const setupTime = Number(readFileSync(join(result.toolFolder, 'setup-ran.txt'), 'utf8'));
  assert.ok(setupTime <= Date.parse(result.tool.start));
  const execs = calls.filter((c) => c.fn === 'exec');
  const setupAt = execs.findIndex((c) => JSON.stringify(c.command).includes('setup-ran'));
  const boxAt = execs.findIndex((c) => JSON.stringify(c.command).includes('tool-box'));
  assert.ok(setupAt >= 0 && boxAt > setupAt);
  assert.equal(result.ended, 'finished');
  assert.equal(result.tool.ended, 'finished');
  assert.ok(Array.isArray(result.gate.hosts));
  assert.ok('meter' in result.gate);
  assert.deepEqual(first.docker.leftovers(result.runId), []);
  assert.ok(!existsSync(join(first.workDir, `fullshift-${result.runId}`)));
});

test('the connector is mounted read-only and a job file with Windows line ends is committed exactly as it is', { timeout: 90000 }, async () => {
  const m = await maker();
  const dir = scratch();
  const job = makeJob(dir, 'finish');
  writeFileSync(join(job, 'start', 'lines.txt'), 'one\r\ntwo\r\n');
  const r = run({ job, upstream: m.url });
  const result = await r.promise();
  const tool = r.docker.calls.find((c) => c.fn === 'startContainer' && c.image === images.tool);
  const mount = tool.mounts.find((x) => x.target === '/fullshift/connector.mjs');
  assert.ok(mount && mount.readOnly === true);
  const blob = execFileSync('git', ['-c', 'safe.directory=*', 'show', 'HEAD:lines.txt'], { cwd: result.toolFolder });
  assert.equal(blob.toString('latin1'), 'one\r\ntwo\r\n');
});

test('the time stop and the money stop each end the tool, and the money reaches the model maker with the real key', { timeout: 90000 }, async () => {
  const m = await maker();
  const t0 = Date.now();
  const slow = run({ job: makeJob(scratch(), 'hang'), upstream: m.url, timeLimitMs: 1500 });
  const timed = await slow.promise();
  assert.equal(timed.ended, 'time limit');
  assert.ok(Date.now() - t0 < 30000);
  assert.deepEqual(slow.docker.leftovers(timed.runId), []);

  const rich = run({ job: makeJob(scratch(), 'spend'), upstream: m.url, moneyStopUsd: 0.01 });
  const spent = await rich.promise();
  assert.equal(spent.ended, 'money stop');
  assert.equal(m.received.length, 1);
  assert.equal(m.received[0].headers['x-api-key'], KEY);
  assert.ok(spent.gate.meter);
  assert.ok(!JSON.stringify(spent).includes(KEY));
  assert.deepEqual(rich.docker.leftovers(spent.runId), []);
});

test('after a thrown error and after Ctrl+C nothing of the run is left, and a container of another run stays', { timeout: 90000 }, async () => {
  const m = await maker();

  const failing = createPretendDocker();
  const other = failing.plantOtherRun('otherrun1234');
  const real = failing.startContainer;
  failing.startContainer = async (options) => {
    if (options.image === images.tool) throw new Error('boom in the box');
    return real(options);
  };
  const thrown = run({ docker: failing, upstream: m.url });
  await assert.rejects(thrown.promise(), /boom/);
  const created = failing.calls.find((c) => c.fn === 'createNetwork');
  assert.ok(created, 'the run made its networks before it failed');
  assert.deepEqual(failing.leftovers(created.runId), []);
  assert.ok(failing.containers.has(other));
  assert.deepEqual(readdirSync(thrown.workDir).filter((n) => n.startsWith('fullshift-')), []);

  const hanging = createPretendDocker();
  const other2 = hanging.plantOtherRun('otherrun5678');
  const abort = new AbortController();
  const ctrlC = run({ docker: hanging, job: makeJob(scratch(), 'hang'), upstream: m.url, signal: abort.signal });
  const promise = ctrlC.promise().catch(() => null);
  for (let i = 0; i < 200 && !hanging.calls.some((c) => c.fn === 'exec' && JSON.stringify(c.command).includes('tool-box')); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  abort.abort();
  await promise;
  const runId = hanging.calls.find((c) => c.fn === 'createNetwork').runId;
  assert.deepEqual(hanging.leftovers(runId), []);
  assert.ok(hanging.containers.has(other2));
  assert.deepEqual(readdirSync(ctrlC.workDir).filter((n) => n.startsWith('fullshift-')), []);
});
