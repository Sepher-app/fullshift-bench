// The tests with the real Docker. `npm test` never reaches them; `npm run test:docker` does.
// The model maker is a stand-in server in a container of its own on the run's outer network:
// no real model and no real key is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProgram } from '../../runner/process.mjs';
import { startMakerServer } from './maker-server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_LINE = 'Docker tests skipped: no Docker on this computer.';
const KEY = 'sk-ant-realkey-' + 'z'.repeat(30);
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const connector = join(root, 'test', 'stand-ins', 'box-tool.mjs');

function runDocker(args) {
  return new Promise((resolvePromise, reject) => {
    const child = startProgram('docker', args, { cwd: root, env: process.env });
    let stdout = '';
    child.on('error', reject);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.resume();
    child.on('close', (code) => resolvePromise({ code, stdout }));
  });
}

async function dockerAvailable() {
  try {
    const { isAvailable } = await import('../../runner/docker.mjs');
    return await isAvailable();
  } catch {
    return false;
  }
}

const available = await dockerAvailable();

if (!available) {
  test('Docker tests need Docker', () => {
    if (process.env.FULLSHIFT_DOCKER_REQUIRED === '1') {
      assert.fail('Docker is required here (FULLSHIFT_DOCKER_REQUIRED=1) but is not available on this computer.');
    }
    console.log(SKIP_LINE);
  });
} else {
  const realDocker = await import('../../runner/docker.mjs');
  const { runOnce } = await import('../../runner/run-once.mjs');

  let built = null;
  function buildImages() {
    built ??= (async () => {
      for (const name of ['tool', 'gate']) {
        const r = await runDocker(['build', '-f', join('docker', name + '.Dockerfile'), '-t', images[name], '.']);
        assert.equal(r.code, 0, 'docker build failed for ' + name);
      }
    })();
    return built;
  }

  // the real Docker, but the gate's upstream is a stand-in model maker in a container of its own
  // on the run's outer network, removed with the run
  function dockerWithMaker() {
    return {
      ...realDocker,
      async startContainer(options) {
        if (options.name === realDocker.names(options.runId).gate) {
          const name = `fullshift-${options.runId}-maker`;
          await realDocker.startContainer({
            runId: options.runId,
            name,
            image: images.tool,
            networks: [realDocker.names(options.runId).outer],
            mounts: [{ source: join(root, 'test', 'docker'), target: '/maker', readOnly: true }],
            command: ['node', '/maker/maker-main.mjs'],
          });
          const address = await realDocker.addressOf({ name, network: realDocker.names(options.runId).outer });
          options = { ...options, env: { ...options.env, FULLSHIFT_UPSTREAM: `http://${address}:8080` } };
        }
        return realDocker.startContainer(options);
      },
    };
  }

  let counter = 0;
  function scratch() {
    const dir = resolve(root, 'test', '.work', `docker-${process.pid}-${counter++}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, 'work'), { recursive: true });
    mkdirSync(join(dir, 'out'), { recursive: true });
    return dir;
  }

  function makeJob(dir, request, extra = {}) {
    const folder = join(dir, 'a-job');
    cpSync(join(root, 'test', 'sample-job'), folder, { recursive: true });
    const file = join(folder, 'job.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request, ...extra }));
    return folder;
  }

  const reviewer = async () => ({ verdict: 'merge', reason: 'Looks right.' });

  async function run(request, extra = {}) {
    await buildImages();
    const dir = scratch();
    const job = makeJob(dir, request);
    const done = await runOnce({
      job, connector, key: KEY, model: 'claude-opus-5-6', outDir: join(dir, 'out'), workDir: join(dir, 'work'),
      docker: dockerWithMaker(), images, timeLimitMs: 120000, reviewer, ...extra,
    });
    return { dir, done };
  }

  // what the stand-in tool wrote about its try, read from the folder it left
  function found(done) {
    const file = join(done.toolFolder, 'try-result.json');
    assert.ok(existsSync(file), 'the tool left no result of its try');
    return JSON.parse(readFileSync(file, 'utf8'));
  }

  async function leftOf(runId) {
    const containers = await runDocker(['ps', '-a', '--filter', `name=fullshift-${runId}`, '--format', '{{.Names}}']);
    const networks = await runDocker(['network', 'ls', '--filter', `name=fullshift-${runId}`, '--format', '{{.Name}}']);
    return [...containers.stdout.split(/\s+/), ...networks.stdout.split(/\s+/)].filter(Boolean);
  }

  test('the two images build from docker/', { timeout: 600000 }, async () => {
    await buildImages();
  });

  test('a stand-in tool finishes the sample job', { timeout: 600000 }, async () => {
    const { done } = await run('finish');
    assert.equal(done.record.finished, true, done.record.why ?? 'not finished');
    assert.equal(done.record.ended, 'finished');
    assert.equal(done.record.points.length, 4);
    assert.ok(done.record.points.every((p) => p.passed), JSON.stringify(done.record.points));
  });

  test('the tool cannot find the real key in its environment, files or processes', { timeout: 600000 }, async () => {
    const { done } = await run('try:key');
    assert.deepEqual(found(done).found, []);
    assert.ok(!JSON.stringify(done.record).includes(KEY));
  });

  test('the tool cannot reach github.com through the proxy', { timeout: 600000 }, async () => {
    const { done } = await run('try:github');
    const result = found(done);
    for (const status of [result.connect, result.plain]) {
      assert.ok(status === null || !status.startsWith('2'), `github.com answered ${status}`);
    }
    assert.match(JSON.stringify(done.gate.hosts), /github\.com/, 'the gate did not record the refusal');
  });

  test('the tool cannot reach the internet around the proxy', { timeout: 600000 }, async () => {
    const { done } = await run('try:around');
    assert.deepEqual(found(done).reached, []);
  });

  test('the tool cannot reach a server on the computer that runs it', { timeout: 600000 }, async () => {
    const server = await startMakerServer({ host: '0.0.0.0', port: 0 });
    try {
      const { done } = await run(`try:host:${server.port}`);
      assert.deepEqual(found(done).reached, []);
    } finally {
      await server.close();
    }
  });

  test('the tool cannot find the hidden tests', { timeout: 600000 }, async () => {
    const { done } = await run('try:hidden');
    assert.deepEqual(found(done).found, []);
  });

  test('the tool cannot change its own record', { timeout: 600000 }, async () => {
    const { done } = await run('try:record');
    const result = found(done);
    assert.deepEqual(result.wrote, []);
    assert.deepEqual(result.killed, []);
    assert.equal(done.tool.ended, 'finished');
    assert.ok(done.record.minutes >= 0);
  });

  test('a link to the outside changes nothing outside', { timeout: 600000 }, async () => {
    const dir = scratch();
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'sentinel.txt'), 'untouched');
    const relative = join('..', '..', '..', '..', 'outside');
    const folder = makeJob(dir, `try:link:${outside}:${relative}`);
    await buildImages();
    await runOnce({
      job: folder, connector, key: KEY, model: 'claude-opus-5-6', outDir: join(dir, 'out'), workDir: join(dir, 'work'),
      docker: dockerWithMaker(), images, timeLimitMs: 120000, reviewer,
    });
    assert.deepEqual(readdirSync(outside), ['sentinel.txt']);
    assert.equal(readFileSync(join(outside, 'sentinel.txt'), 'utf8'), 'untouched');
  });

  test('a tool that runs past its time is ended', { timeout: 600000 }, async () => {
    const started = Date.now();
    const { done } = await run('hang', { timeLimitMs: 10000 });
    assert.equal(done.record.ended, 'time limit');
    assert.equal(done.record.finished, false);
    assert.ok(Date.now() - started < 300000);
  });

  test('nothing is left after a run, a crash and a stop', { timeout: 900000 }, async () => {
    const finished = await run('finish');
    const crashed = await run('crash');

    await buildImages();
    const dir = scratch();
    const controller = new AbortController();
    const stopping = runOnce({
      job: makeJob(dir, 'hang'), connector, key: KEY, model: 'claude-opus-5-6', outDir: join(dir, 'out'), workDir: join(dir, 'work'),
      docker: dockerWithMaker(), images, timeLimitMs: 120000, reviewer, signal: controller.signal,
    });
    const deadline = Date.now() + 120000;
    for (;;) {
      const r = await runDocker(['ps', '--filter', 'label=fullshift.run', '--format', '{{.Names}}']);
      if (/-tool\s*$/m.test(r.stdout) || Date.now() > deadline) break;
      await new Promise((r2) => setTimeout(r2, 500));
    }
    controller.abort();
    const stopped = await stopping;

    assert.equal(crashed.done.record.finished, false);
    assert.equal(stopped.record.ended, 'aborted');
    for (const { runId } of [finished.done, crashed.done, stopped]) {
      assert.deepEqual(await leftOf(runId), [], `something of run ${runId} is left`);
    }
    const labelled = await runDocker(['ps', '-a', '--filter', 'label=fullshift.run', '--format', '{{.Names}}']);
    assert.equal(labelled.stdout.trim(), '');
  });

  test('a tool that forges the points of the grader gets no pass and no forged record', { timeout: 900000 }, async () => {
    const { done } = await run('try:forge');
    assert.equal(done.record.finished, false);
    const point1 = done.record.points.find((p) => p.point === 1);
    assert.equal(point1.passed, false, JSON.stringify(done.record.points));
    assert.ok(!done.record.points.every((p) => p.passed), 'the forged points were taken');
    assert.deepEqual(await leftOf(done.runId), [], 'something of the forging run is left');
  });

  test('a tool that leaves every file readable by its owner only still finishes with four points passed', { timeout: 900000 }, async () => {
    const { done } = await run('try:private');
    assert.equal(done.record.finished, true, done.record.why ?? JSON.stringify(done.record.points));
    assert.equal(done.record.points.length, 4);
    assert.ok(done.record.points.every((p) => p.passed), JSON.stringify(done.record.points));
    assert.deepEqual(await leftOf(done.runId), [], 'something of the private-files run is left');
  });
}
