import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runRound } from '../runner/run-round.mjs';
import { readRound } from '../runner/round.mjs';
import { collectRound } from '../runner/collect-round.mjs';
import { imagesForRun, baseTag, toolTag, GATE_IMAGE } from '../runner/images.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'i'.repeat(24);
const root = resolve('.');
const boxTool = resolve('test', 'stand-ins', 'box-tool.mjs');
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `round-images-${process.pid}-${counter++}`);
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

// Two tools, each a copy of the box stand-in. `variants` says what each one is.
function setup(variants) {
  const dir = scratch();
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const jobFile = join(job, 'job.json');
  writeFileSync(jobFile, JSON.stringify({ ...JSON.parse(readFileSync(jobFile, 'utf8')), request: 'finish' }));
  const source = readFileSync(boxTool, 'utf8');
  const connectors = {};
  for (const [name, v] of Object.entries(variants)) {
    connectors[name] = join(dir, `${name}.mjs`);
    if (v.missing) {
      writeFileSync(
        connectors[name],
        `export default { name: '${name}', start() { return { program: 'no-such-program-fullshift', args: [], input: '' }; }, read() { return null; }, answer(t) { return t; } };\n`,
      );
    } else {
      writeFileSync(
        connectors[name],
        source.replace("name: 'box-stand-in'", `name: '${name}', packages: ${JSON.stringify(v.packages)}`),
      );
    }
  }
  const file = join(dir, 'ri.json');
  writeFileSync(
    file,
    JSON.stringify({ name: 'ri', model: 'claude-opus-5-6', jobs: [job], tools: Object.keys(variants), tries: 1, limitUsd: 100000 }),
  );
  const outDir = join(dir, 'out');
  const workDir = join(dir, 'work');
  mkdirSync(outDir);
  mkdirSync(workDir);
  const docker = createPretendDocker();
  const round = readRound(file);
  const run = (extra) =>
    runRound({
      round, key: KEY, outDir, workDir, docker, timeLimitMs: 60000,
      connectorOf: (name) => connectors[name], standIn: true,
      imagesFor: (connectorFile) => imagesForRun(connectorFile, { docker, root }), ...extra,
    });
  return { round, run, docker, outDir };
}

test('two tools of one round run in two different images and both are graded in the base image', { timeout: 240000 }, async () => {
  const m = await maker();
  const r = setup({ 'box-a': { packages: ['aaa@1.0.0'] }, 'box-b': { packages: ['bbb@1.0.0'] } });
  await r.run({ upstream: m.url });
  const text = readFileSync(join(root, 'docker', 'tool.Dockerfile'), 'utf8');
  const a = toolTag(text, ['aaa@1.0.0']);
  const b = toolTag(text, ['bbb@1.0.0']);
  const base = baseTag(text);
  assert.notEqual(a, b);
  const used = r.docker.calls.filter((c) => c.fn === 'startContainer').map((c) => c.image);
  assert.deepEqual([...new Set(used)].sort(), [a, b, base, GATE_IMAGE].sort());
  const records = readdirSync(r.outDir).filter((f) => f.endsWith('.json') && !f.startsWith('round-part-'));
  assert.equal(records.length, 2);
});

test('a tool that is not found leaves its slot missing, with the reason', { timeout: 240000 }, async () => {
  const m = await maker();
  const r = setup({ 'box-a': { packages: [] }, gone: { missing: true } });
  await r.run({ upstream: m.url });
  const records = readdirSync(r.outDir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('round-part-'))
    .map((f) => JSON.parse(readFileSync(join(r.outDir, f), 'utf8')));
  const lost = records.find((x) => x.tool === 'gone');
  assert.equal(lost.scored, false);
  assert.equal(lost.brokenBy, 'missing tool');
  assert.throws(
    () => collectRound({ round: r.round, recordsDir: r.outDir }),
    (e) => new RegExp(`Slot ${lost.slot}\\b[^]*missing[^]*not found`).test(e.message),
  );
});
