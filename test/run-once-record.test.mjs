import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { runOnce } from '../runner/run-once.mjs';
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

test('the grader can only write in its scratch folder', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', { upstream: m.url });
  await r.promise();
  const grader = r.docker.calls.find((c) => c.fn === 'startContainer' && JSON.stringify(c.command).includes('grade-box'));
  assert.ok(grader, 'no grader container');
  for (const mount of grader.mounts) {
    if (mount.target === '/fullshift/scratch') continue;
    assert.equal(mount.readOnly, true, `${mount.target} is writable in the grader`);
  }
});

test('a finished tool whose change the reviewer turns down is not a finished run', { timeout: 120000 }, async () => {
  const m = await maker();
  const r = start('finish', {
    upstream: m.url,
    reviewer: async () => ({ verdict: 'no', reason: 'Not right.' }),
  });
  const { record } = await r.promise();
  assert.equal(record.ended, 'finished');
  assert.equal(record.finished, false);
  assert.match(record.why, /Point 4/);
});

test('a connector with an empty name is recorded under its file name', { timeout: 120000 }, async () => {
  const m = await maker();
  const dir = scratch();
  const file = join(dir, 'nameless-tool.mjs');
  const source = readFileSync(connector, 'utf8');
  assert.ok(source.includes("name: 'box-stand-in'"));
  writeFileSync(file, source.replace("name: 'box-stand-in'", "name: ''"));
  const r = start('finish', { upstream: m.url, connector: file });
  const { record } = await r.promise();
  assert.equal(record.tool, 'nameless-tool');
});

test('fullshift run with no arguments prints how to use it and exits 2', { timeout: 30000 }, () => {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const out = spawnSync(process.execPath, [resolve('bin', 'fullshift.mjs'), 'run'], { env, encoding: 'utf8' });
  assert.equal(out.status, 2);
  assert.match(out.stdout + out.stderr, /fullshift run <job folder> --connector/);
});
