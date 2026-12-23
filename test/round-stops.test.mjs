import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { planRound, readRound } from '../runner/round.mjs';
import { runRound } from '../runner/run-round.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 's'.repeat(24);
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `stops-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function roundFile(dir, extra = {}) {
  const file = join(dir, 'st.json');
  writeFileSync(
    file,
    JSON.stringify({ name: 'st', model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['a', 'b'], tries: 2, limitUsd: 1000, ...extra }),
  );
  return file;
}

test('each wrong moneyStopUsd is refused by the name of the field', () => {
  const dir = scratch();
  const bad = [
    { S: 5.01 },
    { Q: 1 },
    { S: 0 },
    { S: -1 },
    { S: '3' },
    {},
    [],
    'cheap',
  ];
  for (const moneyStopUsd of bad) {
    assert.throws(() => readRound(roundFile(dir, { moneyStopUsd })), /moneyStopUsd/, JSON.stringify(moneyStopUsd));
  }
});

test('a plan that does not fit at the stops of RULES.md fits with lower stops', () => {
  const dir = scratch();
  const size = readRound(roundFile(dir)).jobs[0].size;
  const full = planRound(readRound(roundFile(dir)));
  const limitUsd = full.maxUsd / 2;
  assert.equal(planRound(readRound(roundFile(dir, { limitUsd }))).fits, false);
  const lowered = planRound(readRound(roundFile(dir, { limitUsd, moneyStopUsd: { [size]: 0.01 } })));
  assert.equal(lowered.fits, true);
  assert.ok(lowered.maxUsd < full.maxUsd);
});

test('runOnce is given the lower stop of the round', { timeout: 240000 }, async () => {
  const dir = scratch();
  const m = await startFakeModelMaker({ status: 200, json: { type: 'message', model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'VERDICT: MERGE\nREASON: ok' }], usage: { input_tokens: 1, output_tokens: 1 } } });
  cleanups.push(() => m.close());
  const job = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const jobFile = join(job, 'job.json');
  const size = JSON.parse(readFileSync(jobFile, 'utf8')).size;
  const connector = join(dir, 'box-a.mjs');
  writeFileSync(connector, readFileSync(resolve('test', 'stand-ins', 'box-tool.mjs'), 'utf8').replace("name: 'box-stand-in'", "name: 'box-a'"));
  const file = join(dir, 'st.json');
  writeFileSync(file, JSON.stringify({ name: 'st', model: 'claude-opus-5-6', jobs: [job], tools: ['box-a'], tries: 1, limitUsd: 1000, moneyStopUsd: { [size]: 1.5 } }));
  const outDir = join(dir, 'out');
  const workDir = join(dir, 'work');
  mkdirSync(outDir);
  mkdirSync(workDir);
  const docker = createPretendDocker();
  await runRound({
    round: readRound(file), key: KEY, upstream: m.url, outDir, workDir, docker,
    images: { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' },
    timeLimitMs: 60000, connectorOf: () => connector,
  });
  const stops = docker.calls.filter((c) => c.fn === 'startContainer' && c.env?.FULLSHIFT_MONEY_STOP_USD).map((c) => c.env.FULLSHIFT_MONEY_STOP_USD);
  assert.deepEqual([...new Set(stops)], ['1.5']);
});
