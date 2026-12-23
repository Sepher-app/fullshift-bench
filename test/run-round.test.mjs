import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runRound } from '../runner/run-round.mjs';
import { readRound, runMaxUsd } from '../runner/round.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'r'.repeat(24);
const boxTool = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `round-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function maker() {
  const m = await startFakeModelMaker({
    status: 200,
    json: {
      type: 'message',
      model: 'claude-opus-5-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'VERDICT: MERGE\nREASON: Looks right.' }],
      usage: { input_tokens: 10, output_tokens: 1000 },
    },
  });
  cleanups.push(() => m.close());
  return m;
}

// A round of one job (request `finish`) and two tools, each a copy of the box stand-in under its own name.
function setup({ tries = 2, limitUsd = 100000 } = {}) {
  const dir = scratch();
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const jobFile = join(job, 'job.json');
  writeFileSync(jobFile, JSON.stringify({ ...JSON.parse(readFileSync(jobFile, 'utf8')), request: 'finish' }));
  const source = readFileSync(boxTool, 'utf8');
  const connectors = {};
  for (const name of ['box-a', 'box-b']) {
    connectors[name] = join(dir, `${name}.mjs`);
    writeFileSync(connectors[name], source.replace("name: 'box-stand-in'", `name: '${name}'`));
  }
  const file = join(dir, 'rt.json');
  writeFileSync(
    file,
    JSON.stringify({ name: 'rt', model: 'claude-opus-5-6', jobs: [job], tools: ['box-a', 'box-b'], tries, limitUsd }),
  );
  const outDir = join(dir, 'out');
  const workDir = join(dir, 'work');
  mkdirSync(outDir);
  mkdirSync(workDir);
  const docker = createPretendDocker();
  const round = readRound(file);
  const run = (extra = {}) =>
    runRound({
      round, key: KEY, outDir, workDir, docker, images, timeLimitMs: 60000,
      connectorOf: (name) => connectors[name], ...extra,
    });
  return { round, run, docker, outDir };
}

function readOut(outDir) {
  const files = readdirSync(outDir).filter((f) => f.endsWith('.json'));
  const records = [];
  const parts = [];
  for (const f of files) {
    const data = JSON.parse(readFileSync(join(outDir, f), 'utf8'));
    (f.startsWith('round-part-') ? parts : records).push(data);
  }
  records.sort((a, b) => a.slot - b.slot);
  return { files, records, parts };
}

test('every record carries its round, slot and stand-in flag, and one tool is never run twice in a row', { timeout: 240000 }, async () => {
  const m = await maker();
  const r = setup();
  await r.run({ upstream: m.url, standIn: true });
  const { records } = readOut(r.outDir);
  assert.deepEqual(records.map((x) => x.slot), [0, 1, 2, 3]);
  for (const rec of records) {
    assert.equal(rec.round, 'rt');
    assert.equal(rec.standIn, true);
    assert.equal(rec.tool, ['box-a', 'box-b'][rec.slot % 2]);
  }
  for (let i = 1; i < records.length; i++) assert.notEqual(records[i].tool, records[i - 1].tool);
});

test('a round whose limit cannot cover its runs refuses them by number and starts no container', { timeout: 240000 }, async () => {
  const m = await maker();
  const probe = setup();
  const limitUsd = runMaxUsd(probe.round, probe.round.jobs[0]) * 1.5;
  const r = setup({ limitUsd });
  await r.run({ upstream: m.url });
  const { records, parts } = readOut(r.outDir);
  assert.equal(records.length, 0);
  assert.equal(parts.length, 1);
  assert.deepEqual(parts[0].refused.map((x) => x.slot), [0, 1, 2, 3]);
  for (const x of parts[0].refused) assert.match(x.why, new RegExp(`\\b${x.slot}\\b`));
  assert.equal(r.docker.calls.filter((c) => c.fn === 'startContainer').length, 0);
});

test('the reviewer money is in the round part and in no tool run', { timeout: 240000 }, async () => {
  const m = await maker();
  const r = setup({ tries: 1 });
  await r.run({ upstream: m.url, slots: [0] });
  const { records, parts } = readOut(r.outDir);
  assert.equal(records.length, 1);
  assert.equal(parts.length, 1);
  const part = parts[0];
  assert.ok(part.reviewerUsd > 0, 'reviewer dollars missing');
  assert.ok(part.reviewerTokens > 0, 'reviewer tokens missing');
  // the `finish` stand-in tool asks the model for nothing, so every dollar here is the reviewer's
  assert.equal(records[0].modelUsd, 0);
  assert.ok(Math.abs(part.spentUsd - (records[0].modelUsd + part.reviewerUsd)) < 1e-9);
  assert.ok(records[0].modelUsd < part.spentUsd);
});

test('the dollars a reviewer has spent count against the round limit before the next slot starts', { timeout: 240000 }, async () => {
  const m = await startFakeModelMaker({
    status: 200,
    json: {
      type: 'message',
      model: 'claude-opus-5-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'VERDICT: MERGE\nREASON: Looks right.' }],
      usage: { input_tokens: 10, output_tokens: 1000000000 },
    },
  });
  cleanups.push(() => m.close());
  const probe = setup({ tries: 1 });
  const limitUsd = runMaxUsd(probe.round, probe.round.jobs[0]) * 2.5;
  const r = setup({ tries: 1, limitUsd });
  await r.run({ upstream: m.url });
  const { records, parts } = readOut(r.outDir);
  assert.deepEqual(records.map((x) => x.slot), [0]);
  assert.ok(parts[0].reviewerUsd > limitUsd);
  assert.deepEqual(parts[0].refused.map((x) => x.slot), [1]);
});

test('slots runs only those slots, and the real key is in no file', { timeout: 240000 }, async () => {
  const m = await maker();
  const r = setup();
  await r.run({ upstream: m.url, slots: [1, 2] });
  const { files, records, parts } = readOut(r.outDir);
  assert.deepEqual(records.map((x) => x.slot), [1, 2]);
  assert.deepEqual(parts[0].slots, [1, 2]);
  assert.match(files.find((f) => f.startsWith('round-part-')), /^round-part-1-[0-9a-f]+\.json$/);
  for (const f of readdirSync(r.outDir, { recursive: true })) {
    try {
      assert.ok(!readFileSync(join(r.outDir, f), 'utf8').includes(KEY), `the key is in ${f}`);
    } catch (e) {
      if (e.code !== 'EISDIR') throw e;
    }
  }
});
