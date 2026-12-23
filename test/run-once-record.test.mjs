import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
import { createNetwork } from '../runner/docker.mjs';
import { gradeInContainer } from '../runner/grader-container.mjs';
import { endsInside, linksLeadingOutside } from '../runner/links.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'r'.repeat(24);
const connector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `record-${process.pid}-${counter++}`);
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

async function maker(reply) {
  const m = await startFakeModelMaker(reply ?? {
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } },
  });
  cleanups.push(() => m.close());
  return m;
}

function standInReviewer() {
  const asked = [];
  const reviewer = async (input) => {
    asked.push(input);
    return { verdict: 'merge', reason: 'Looks right.' };
  };
  return { asked, reviewer };
}

function start(request, extra = {}) {
  const dir = scratch();
  const workDir = join(dir, 'work');
  const outDir = join(dir, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const docker = extra.docker ?? createPretendDocker();
  const review = standInReviewer();
  const job = makeJob(dir, request);
  const promise = () =>
    runOnce({
      job, connector, key: KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images,
      timeLimitMs: 60000, reviewer: review.reviewer, ...extra,
    });
  return { dir, job, outDir, docker, review, promise };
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

function noKeyInFiles(outDir) {
  for (const f of walk(outDir)) {
    if (statSync(f).isDirectory()) continue;
    assert.ok(!readFileSync(f).includes(KEY), `the key is in ${f}`);
  }
}

test('a finished run writes the one record with every field, the diff, and the tool output apart; grading is in a fresh container', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', { upstream: m.url, n: 3 });
  // note what is running when the grader's container starts
  const real = r.docker.startContainer;
  let runningWhenGraderStarted = null;
  r.docker.startContainer = async (options) => {
    if (JSON.stringify(options.command ?? []).includes('grade-box')) {
      runningWhenGraderStarted = [...r.docker.containers.values()]
        .filter((c) => c.running && c.image === images.tool)
        .map((c) => c.name);
    }
    return real(options);
  };
  const result = await r.promise();
  const { record, records } = result;

  assert.equal(records.length, 1);
  assert.equal(record, records[0]);
  for (const field of ['tool', 'job', 'kind', 'size', 'n', 'finished', 'why', 'modelUsd', 'minutes', 'asks',
    'version', 'model', 'points', 'tokens', 'ended', 'hosts', 'machine', 'runId', 'scored']) {
    assert.ok(field in record, `the record has no ${field}`);
  }
  assert.equal(record.job, 'sample-twice');
  assert.equal(record.kind, 'feature');
  assert.equal(record.size, 'S');
  assert.equal(record.n, 3);
  assert.equal(record.finished, true);
  assert.equal(record.why, null);
  assert.equal(record.scored, true);
  assert.equal(record.version, '1.0.0');
  assert.equal(record.model, 'claude-opus-5-6');
  assert.equal(record.ended, 'finished');
  assert.equal(typeof record.modelUsd, 'number');
  assert.equal(typeof record.minutes, 'number');
  assert.equal(record.points.length, 4);
  for (const p of record.points) {
    assert.equal(p.passed, true);
    assert.equal(typeof p.reason, 'string');
  }
  assert.ok(Array.isArray(record.hosts));
  assert.ok(JSON.stringify(record.machine).includes('4'));
  assert.ok(JSON.stringify(record.machine).includes(String(8 * 1024 ** 3)));

  // the files beside each other
  const written = JSON.parse(readFileSync(join(r.outDir, `${record.runId}.json`), 'utf8'));
  assert.equal(written.runId, record.runId);
  assert.equal(written.finished, true);
  assert.match(readFileSync(join(r.outDir, `${record.runId}.diff`), 'utf8'), /twice/);
  assert.ok(existsSync(join(r.outDir, `${record.runId}.output-not-for-publishing.txt`)));
  assert.ok(!JSON.stringify(record).includes('DONE'), 'what the tool printed is in the record');
  noKeyInFiles(r.outDir);
  assert.ok(!JSON.stringify(result).includes(KEY));

  // the reviewer got the request and the change, and nothing else
  assert.equal(r.review.asked.length, 1);
  assert.deepEqual(Object.keys(r.review.asked[0]).sort(), ['change', 'request']);
  assert.match(r.review.asked[0].change, /twice/);

  // the grader's container: after the tool's is gone, with hidden/, no key, no meter
  const starts = r.docker.calls.filter((c) => c.fn === 'startContainer');
  const grader = starts.find((c) => JSON.stringify(c.command).includes('grade-box'));
  assert.ok(grader, 'no grader container');
  assert.equal(grader.image, images.tool);
  assert.deepEqual(runningWhenGraderStarted, [], 'the tool container was still there');
  assert.ok(!JSON.stringify({ ...grader, command: [] }).includes(KEY));
  assert.ok(!Object.keys(grader.env).some((k) => /KEY|ANTHROPIC/i.test(k)));
  const graderMount = grader.mounts.find((x) => resolve(x.source) === resolve(r.job));
  assert.ok(graderMount && graderMount.readOnly, 'the job folder is not mounted read-only into the grader');
  const others = starts.filter((c) => c !== grader);
  for (const c of others) {
    for (const mount of c.mounts) {
      assert.ok(!resolve(mount.source).startsWith(resolve(r.job)), `${c.name} reaches the job folder`);
    }
  }
  const gates = starts.filter((c) => c.image === images.gate);
  assert.equal(gates.length, 2);
  const graderGate = gates.find((g) => !g.env.FULLSHIFT_KEY);
  assert.ok(graderGate, 'the grader needs a gate without the key');
  assert.ok(!graderGate.env.FULLSHIFT_UPSTREAM);
  assert.ok(graderGate.networks.some((n) => grader.networks.includes(n)), 'the grader cannot reach its gate');
  const toolStart = starts.find((c) => c.image === images.tool && c !== grader);
  for (const n of grader.networks) assert.ok(!toolStart.networks.includes(n), 'the grader shares a network with the tool');
  assert.deepEqual(r.docker.leftovers(record.runId), []);
});

test('a tool that hangs gives a record that says it met the time stop and did not finish', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('hang', { upstream: m.url, timeLimitMs: 1500 });
  const { record, records } = await r.promise();
  assert.equal(records.length, 1);
  assert.equal(record.finished, false);
  assert.equal(record.ended, 'time limit');
  assert.match(record.why, /time/i);
  assert.equal(record.n, 1);
  assert.equal(record.scored, true);
  assert.ok(!('brokenBy' in record) || !record.brokenBy);
  assert.ok(existsSync(join(r.outDir, `${record.runId}.json`)));
  noKeyInFiles(r.outDir);
  assert.deepEqual(r.docker.leftovers(record.runId), []);
});

test('a run broken by the model maker is marked, not scored, and run once more with a new run id', { timeout: 120000 }, async () => {
  const m = await maker({ status: 500, json: { type: 'error', error: { message: 'overloaded' } } });
  const r = start('spend', { upstream: m.url, timeLimitMs: 1500 });
  const { record, records } = await r.promise();
  assert.equal(records.length, 2);
  const [first, second] = records;
  assert.equal(first.brokenBy, 'model maker');
  assert.equal(first.scored, false);
  assert.equal(second.scored, true);
  assert.notEqual(first.runId, second.runId);
  assert.equal(record, second);
  for (const x of records) assert.ok(existsSync(join(r.outDir, `${x.runId}.json`)), 'a record was not kept');
  noKeyInFiles(r.outDir);
  for (const x of records) assert.deepEqual(r.docker.leftovers(x.runId), []);
});

test('fullshift run with no arguments prints how to use it and exits 2', { timeout: 30000 }, () => {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const out = spawnSync(process.execPath, [resolve('bin', 'fullshift.mjs'), 'run'], { env, encoding: 'utf8' });
  assert.equal(out.status, 2);
  assert.match(out.stdout + out.stderr, /fullshift run <job folder> --connector/);
});

test('a run that took seconds records its minutes as a positive number', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('hang', { upstream: m.url, timeLimitMs: 1500 });
  const { record } = await r.promise();
  assert.ok(record.minutes >= 0.02 && record.minutes < 5, `minutes ${record.minutes}`);
});

test('a machine size with only the processors known is recorded, not dropped', { timeout: 120000 }, async () => {
  const m = await maker();
  const docker = createPretendDocker();
  docker.machine = async () => ({ cpus: 3 });
  const r = start('finish', { upstream: m.url, docker });
  const { record } = await r.promise();
  assert.ok(record.machine, 'the machine size is missing');
  assert.equal(record.machine.cpus, 3);
});

function fakeDocker(dir, name, script) {
  const where = join(dir, name);
  mkdirSync(join(where, 'bin'), { recursive: true });
  const stand = resolve('test', 'stand-ins', script);
  const wrapper = process.platform === 'win32'
    ? [join(where, 'bin', 'docker.cmd'), `@echo off\r\nset "FAKE_DOCKER_DIR=${where}"\r\n"${process.execPath}" "${stand}" %*\r\n`]
    : [join(where, 'bin', 'docker'), `#!/bin/sh\nFAKE_DOCKER_DIR='${where}' exec '${process.execPath}' '${stand}' "$@"\n`];
  writeFileSync(wrapper[0], wrapper[1], { mode: 0o755 });
  writeFileSync(join(where, 'state.json'), JSON.stringify({ containers: [], networks: [] }));
  return { PATH: [join(where, 'bin'), resolve(process.execPath, '..')].join(process.platform === 'win32' ? ';' : ':'), SystemRoot: process.env.SystemRoot };
}

test('an isolated network is made on Docker 28 and refused on an older Docker', { timeout: 60000 }, async () => {
  const dir = scratch();
  const RUN = 'abcd5678-old-new';
  const args = (env) => ({ runId: RUN, name: `fullshift-${RUN}-inner`, internal: true, isolated: true, env });
  await createNetwork(args(fakeDocker(dir, 'new', 'docker-v28.mjs')));
  await assert.rejects(createNetwork(args(fakeDocker(dir, 'old', 'docker-cli.mjs'))), /Docker is too old/);
});

function linkOrSkip(target, path) {
  try {
    symlinkSync(target, path, 'dir');
    return true;
  } catch {
    return false;
  }
}

test('a link that ends nowhere is not trusted, a link to a folder inside is kept, and a missing path does not end inside', (t) => {
  const dir = scratch();
  const root = join(dir, 'root');
  mkdirSync(root);
  assert.equal(endsInside(root, join(root, 'missing')), false);
  assert.equal(endsInside(root, root), true);
  assert.equal(endsInside(root, dir), false);
  if (!linkOrSkip('nowhere-at-all', join(root, 'dangling'))) {
    t.diagnostic('this computer gives no right to make links: the link part is checked only where it does, as on GitHub');
    return;
  }
  assert.deepEqual(linksLeadingOutside(root), ['dangling']);
  if (!linkOrSkip('..', join(root, 'up'))) return;
  assert.deepEqual(linksLeadingOutside(root), ['dangling', 'up']);
  mkdirSync(join(root, 'inner'));
  if (!linkOrSkip('inner', join(root, 'near'))) return;
  assert.deepEqual(linksLeadingOutside(root), ['dangling', 'up']);
});

// The grader's points line: the reason is given in plain words and the points come back in order.
async function gradeSaying(lines) {
  const dir = scratch();
  const toolFolder = join(dir, 'tool');
  cpSync(resolve('test', 'sample-job', 'start'), toolFolder, { recursive: true });
  const docker = createPretendDocker();
  const real = docker.startContainer;
  const script = lines.map((l) => 'process.stdout.write(' + JSON.stringify(l) + " + '\\n');").join('') + 'process.exit(0);';
  docker.startContainer = (options) => {
    const started = JSON.stringify(options.command ?? []).includes('grade-box')
      ? { ...options, command: ['node', '-e', script] }
      : options;
    return real(started);
  };
  return gradeInContainer({ runId: 'record-grade-0001', jobFolder: resolve('test', 'sample-job'), toolFolder, workDir: join(dir, 'work'), docker, images });
}

const pt = (n, extra = {}) => ({ point: n, name: `p${n}`, passed: true, reason: 'fine', runs: [], ...extra });
const markedLine = (points) => `FULLSHIFT_POINTS ${JSON.stringify(points)}`;

test('the grader points come back in order, and a points line that cannot be used says why in plain words', { timeout: 120000 }, async () => {
  const ordered = await gradeSaying([markedLine([pt(3), pt(1), pt(2)])]);
  assert.equal(ordered.why, null);
  assert.deepEqual(ordered.points.map((p) => p.point), [1, 2, 3]);

  const cases = [
    [[], /no points line/],
    [[markedLine([pt(1), pt(2), pt(3)]), markedLine([pt(1), pt(2), pt(3)])], /more than one/],
    [['FULLSHIFT_POINTS not json'], /not JSON/],
    [[markedLine([pt(1), pt(2), pt(4)])], /1, 2 and 3, each once/],
    [[markedLine([pt(1), pt(2), pt(2)])], /1, 2 and 3, each once/],
  ];
  for (const [lines, why] of cases) {
    const result = await gradeSaying(lines);
    assert.equal(result.points, null);
    assert.match(result.why, why);
  }
});

test('a run stopped by the money limit does not make the tool files readable', { timeout: 120000 }, async () => {
  const m = await maker();
  const docker = createPretendDocker();
  const asked = [];
  const { execToEnd } = docker;
  docker.execToEnd = (o) => {
    if (o.user === 'fullshift') asked.push(o.command);
    return execToEnd(o);
  };
  const run = start('spend', { docker, upstream: m.url, moneyStopUsd: 0.01 });
  const result = await run.promise();
  assert.equal(result.ended, 'money stop');
  assert.deepEqual(asked, []);
});

test('a run the tool finished by itself makes its files readable as fullshift', { timeout: 120000 }, async () => {
  const m = await maker();
  const docker = createPretendDocker();
  const asked = [];
  const { execToEnd } = docker;
  docker.execToEnd = (o) => {
    if (o.user === 'fullshift') asked.push(o.command);
    return execToEnd(o);
  };
  const run = start('finish', { docker, upstream: m.url });
  const result = await run.promise();
  assert.equal(result.ended, 'finished');
  assert.deepEqual(asked.at(-1), ['chmod', '-R', 'a+rX', '/work']);
});
