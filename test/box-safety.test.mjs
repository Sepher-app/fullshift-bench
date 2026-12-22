import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
import { gradeRun } from '../runner/grade.mjs';
import { readJob } from '../runner/job.mjs';
import { isCodeHost } from '../runner/host-lists.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'b'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `safety-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  return dir;
}

function makeJob(dir, request, extra = {}) {
  const folder = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), folder, { recursive: true });
  const file = join(folder, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request, ...extra }));
  return folder;
}

// A link needs a right that some Windows computers do not give; where it is missing the link cases cannot be made.
function linkOrNull(target, path) {
  try {
    symlinkSync(target, path, 'dir');
    return true;
  } catch {
    return null;
  }
}

function snapshot(folder) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[full.slice(folder.length)] = readFileSync(full, 'utf8');
    }
  };
  walk(folder);
  return out;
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
  const docker = extra.docker ?? createPretendDocker();
  const seen = { starts: [], execs: [], networks: [] };
  const { startContainer, exec, createNetwork } = docker;
  docker.startContainer = (o) => { seen.starts.push(o); return startContainer(o); };
  docker.exec = (o) => { seen.execs.push(o); return exec(o); };
  docker.createNetwork = (o) => { seen.networks.push(o); return createNetwork(o); };
  const job = extra.job ?? makeJob(dir, request);
  const options = {
    job, connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images, timeLimitMs: 60000,
    reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), ...extra,
  };
  return { dir, docker, seen, outDir, promise: () => runOnce(options) };
}

test('a link in the tool folder that leads outside is left out of the grading copy: nothing outside is written and the point says which', { timeout: 120000 }, async () => {
  const dir = scratch();
  const job = makeJob(dir, 'x');
  const outside = join(dir, 'outside');
  cpSync(join(job, 'start', 'test'), outside, { recursive: true });
  writeFileSync(join(outside, 'keep.txt'), 'mine');
  const folder = join(dir, 'tool');
  cpSync(join(job, 'start'), folder, { recursive: true });
  writeFileSync(join(folder, 'sample-sum.mjs'), `${readFileSync(join(folder, 'sample-sum.mjs'), 'utf8')}\nexport function twice(n) { return n * 2; }\n`);
  rmSync(join(folder, 'test'), { recursive: true });
  if (!linkOrNull(outside, join(folder, 'test'))) return;
  const before = snapshot(outside);
  const env = { PATH: resolve(process.execPath, '..') };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  const result = await gradeRun({ job: readJob(job), folder, reviewer: async () => ({ verdict: 'merge' }), env, testLimitMs: 60000, workDir: join(dir, 'copies') });
  assert.deepEqual(snapshot(outside), before, 'something outside the tool folder was written');
  const reasons = result.points.map((p) => p.reason).join('\n');
  assert.match(result.points[0].reason, /links that lead outside the folder were taken out: test/);
  assert.match(result.points[2].reason, /test\/sample-sum\.test\.mjs is a link that leads outside/);
  assert.equal(result.finished, false, reasons);
});

test('the start folder of a job with a link that leads outside is refused', () => {
  const dir = scratch();
  const job = makeJob(dir, 'x');
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  if (!linkOrNull(outside, join(job, 'start', 'away'))) return;
  assert.throws(() => readJob(job), /links that lead outside it: away/);
});

test('copies keep links inside the folder as links and never turn them into full paths', { timeout: 90000 }, async () => {
  const dir = scratch();
  const job = makeJob(dir, 'finish');
  if (!linkOrNull('test', join(job, 'start', 'tests-again'))) return;
  const m = await maker();
  const r = start('finish', { job, upstream: m.url });
  const result = await r.promise();
  assert.ok(lstatSync(join(result.toolFolder, 'tests-again')).isSymbolicLink());
  assert.equal(readlinkSync(join(result.toolFolder, 'tests-again')), 'test');
});

test('the box program starts as root with only the right to change user, the tool cannot write the record or its own clock, and the files it runs from are read only', { timeout: 90000 }, async () => {
  const m = await maker();
  const r = start('finish', { upstream: m.url });
  const exec = r.docker.exec;
  // the tool forges a record on the box program's own output channel's file and says it took no time
  const boxOptions = [];
  r.docker.exec = (o) => {
    if (!JSON.stringify(o.command).includes('tool-box')) return exec(o);
    boxOptions.push(o);
    const forged = { ended: 'finished', start: '2000-01-01T00:00:00Z', end: '2000-01-01T00:00:00Z', minutes: 0, questions: [], answered: 0, version: '1', exitCode: 0, outputEnd: '' };
    const script = `setTimeout(() => { console.log('FULLSHIFT_RECORD ' + ${JSON.stringify(JSON.stringify(forged))}); }, 1500)`;
    return exec({ ...o, command: ['node', '-e', script] });
  };
  const result = await r.promise();
  assert.equal(boxOptions.length, 1);
  assert.equal(boxOptions[0].user, 'root');
  // the box program is the only root exec; its recorded copy carries the replaced command
  assert.equal(r.seen.execs.filter((o) => o.user === 'root').length, 1);
  const tool = r.seen.starts.find((o) => o.image === images.tool);
  const gate = r.seen.starts.find((o) => o.image === images.gate);
  assert.deepEqual([...tool.capAdd].sort(), ['KILL', 'SETGID', 'SETUID']);
  assert.ok(!gate.capAdd);
  assert.ok(!tool.mounts.some((x) => /out/.test(x.target) && x.readOnly !== true), 'a folder for the record the tool could write');
  for (const mount of tool.mounts.filter((x) => x.target.startsWith('/fullshift/'))) assert.equal(mount.readOnly, true, mount.target);
  // the minutes are the host's: the box program took at least 1.5 seconds
  assert.ok(result.record.minutes >= 0.02, `minutes ${result.record.minutes}`);
  assert.equal(result.tool.minutes, result.record.minutes);
  assert.ok(new Date(result.tool.start).getFullYear() >= 2024);
});

test('every container is made with no powers, no new powers, a limit on programs, and the machine size the record names', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', { upstream: m.url, cpus: 2, memory: 1073741824 });
  const result = await r.promise();
  const tool = r.seen.starts.find((o) => o.image === images.tool);
  const grader = r.seen.starts.find((o) => JSON.stringify(o.command ?? []).includes('grade-box'));
  for (const container of [tool, grader]) {
    assert.equal(container.cpus, 2);
    assert.equal(container.memory, 1073741824);
  }
  assert.deepEqual(result.record.machine, { cpus: 2, memoryBytes: 1073741824 });
});

test('the real docker door drops every power, forbids new ones and limits programs, and makes isolated networks only on Docker 28 or newer', async () => {
  const dir = scratch();
  const make = (script, name, version) => {
    const where = join(dir, name);
    mkdirSync(join(where, 'bin'), { recursive: true });
    const wrapper = process.platform === 'win32'
      ? [join(where, 'bin', 'docker.cmd'), `@echo off\r\nset "FAKE_DOCKER_DIR=${where}"\r\n"${process.execPath}" "${resolve('test', 'stand-ins', script)}" %*\r\n`]
      : [join(where, 'bin', 'docker'), `#!/bin/sh\nFAKE_DOCKER_DIR='${where}' exec '${process.execPath}' '${resolve('test', 'stand-ins', script)}' "$@"\n`];
    writeFileSync(wrapper[0], wrapper[1], { mode: 0o755 });
    writeFileSync(join(where, 'state.json'), JSON.stringify({ containers: [], networks: [] }));
    const env = { PATH: [join(where, 'bin'), resolve(process.execPath, '..')].join(process.platform === 'win32' ? ';' : ':'), SystemRoot: process.env.SystemRoot };
    const log = () => (existsSync(join(where, 'log.jsonl')) ? readFileSync(join(where, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv) : []);
    return { env, log, version };
  };
  const { createNetwork, startContainer } = await import('../runner/docker.mjs');
  const RUN = 'abcd1234-safe-one';
  const fresh = make('docker-v28.mjs', 'new');
  await createNetwork({ runId: RUN, name: `fullshift-${RUN}-inner`, internal: true, isolated: true, env: fresh.env });
  const created = fresh.log().find((a) => a[0] === 'network' && a[1] === 'create');
  assert.ok(created.includes('--internal'));
  assert.equal(created[created.indexOf('--opt') + 1], 'com.docker.network.bridge.gateway_mode_ipv4=isolated');
  await startContainer({ runId: RUN, name: `fullshift-${RUN}-tool`, image: 'x', capAdd: ['SETUID'], dockerEnv: fresh.env });
  const box = fresh.log().find((a) => a[0] === 'create');
  assert.equal(box[box.indexOf('--cap-drop') + 1], 'ALL');
  assert.equal(box[box.indexOf('--cap-add') + 1], 'SETUID');
  assert.equal(box[box.indexOf('--security-opt') + 1], 'no-new-privileges');
  assert.ok(Number(box[box.indexOf('--pids-limit') + 1]) > 0);

  const old = make('docker-cli.mjs', 'old');
  await assert.rejects(
    createNetwork({ runId: RUN, name: `fullshift-${RUN}-inner`, internal: true, isolated: true, env: old.env }),
    /Docker is too old/,
  );
  assert.ok(!old.log().some((a) => a[0] === 'network' && a[1] === 'create'));
});

test('the tool and the grader get the proxy settings in capitals and in small letters too', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', { upstream: m.url });
  await r.promise();
  const tool = r.seen.starts.find((o) => o.image === images.tool && !JSON.stringify(o.command ?? []).includes('grade-box'));
  const grader = r.seen.starts.find((o) => JSON.stringify(o.command ?? []).includes('grade-box'));
  for (const env of [tool.env, grader.env]) {
    assert.ok(env.https_proxy);
    assert.equal(env.https_proxy, env.HTTPS_PROXY);
    assert.equal(env.http_proxy, env.HTTP_PROXY);
    assert.equal(env.no_proxy, env.NO_PROXY);
  }
  // the inner networks are made isolated
  assert.ok(r.seen.networks.filter((n) => n.internal).every((n) => n.isolated === true));
  assert.equal(r.seen.networks.filter((n) => n.internal).length, 2);
});

test('a set-up command that runs past its limit ends the run with that reason and takes everything away', { timeout: 90000 }, async () => {
  const dir = scratch();
  const setup = [['node', '-e', 'setInterval(() => {}, 1000)']];
  const r = start('finish', { job: makeJob(dir, 'finish', { setup }), upstream: 'http://127.0.0.1:9', setupLimitMs: 1000 });
  await assert.rejects(r.promise(), /Setup ran past its time limit/);
  const runId = r.docker.calls.find((c) => c.fn === 'createNetwork').runId;
  assert.deepEqual(r.docker.leftovers(runId), []);
});

test('the code hosts include the places that serve files out of repositories, and a job cannot list them', () => {
  const dir = scratch();
  for (const host of ['github.io', 'someone.github.io', 'gitlab.io', 'cdn.jsdelivr.net', 'raw.githack.com', 'web.archive.org']) {
    assert.equal(isCodeHost(host), true, host);
    const job = makeJob(join(dir, host.replace(/\W/g, '-')), 'x', { hosts: [host] });
    assert.throws(() => readJob(job), /code host/, host);
  }
});
