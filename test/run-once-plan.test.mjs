import { test, afterEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runOnce, paysOf } from '../runner/run-once.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'sk-test-' + 'q'.repeat(24);
const PLAN = 'sk-ant-oat01-' + 'p'.repeat(30);
const connector = resolve('test', 'stand-ins', 'plan-tool.mjs');
const boxConnector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];

// the computer running the tests may hold a token or a key of its own
const saved = {};
before(() => {
  for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});
after(() => {
  for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `plan-${process.pid}-${counter++}`);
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

const answer = { status: 200, json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 1000 } } };

async function maker() {
  const m = await startFakeModelMaker(answer);
  cleanups.push(() => m.close());
  return m;
}

function run(request, extra = {}) {
  const dir = scratch();
  const workDir = join(dir, 'work');
  const outDir = join(dir, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const docker = extra.docker ?? createPretendDocker();
  const options = {
    connector, job: makeJob(dir, request), key: KEY, planToken: PLAN, pay: 'plan', model: 'claude-opus-5-6',
    outDir, workDir, docker, images, timeLimitMs: 60000, ...extra,
  };
  return { workDir, outDir, docker, promise: () => runOnce(options) };
}

function files(folder) {
  const found = [];
  for (const name of readdirSync(folder)) {
    const full = join(folder, name);
    if (statSync(full).isDirectory()) found.push(...files(full));
    else found.push(full);
  }
  return found;
}

test('each connector says how it may be paid, and one that says nothing counts as key', async () => {
  const table = [
    ['claude-code', resolve('runner', 'connectors', 'claude-code.mjs'), 'plan'],
    ['pi', resolve('runner', 'connectors', 'pi.mjs'), 'key'],
    ['opencode', resolve('runner', 'connectors', 'opencode.mjs'), 'key'],
    ['cline', resolve('runner', 'connectors', 'cline.mjs'), 'key'],
    ['no pays', boxConnector, 'key'],
    ['plan stand-in', connector, 'plan'],
  ];
  for (const [name, file, expected] of table) assert.equal(await paysOf(file), expected, name);
});

test('a connector file that cannot be loaded counts as key', async () => {
  assert.equal(await paysOf(resolve('test', 'stand-ins', 'no-such-connector.mjs')), 'key');
});

test('a plan run that finished is scored even when the plan limit was seen once on the way', { timeout: 90000 }, async () => {
  const m = await maker();
  m.reply({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'Claude AI usage limit reached' } } });
  const reviewer = async () => ({ verdict: 'merge', reason: 'Looks right.' });
  const result = await run('finish', { upstream: m.url, reviewer }).promise();
  assert.equal(result.ended, 'finished');
  assert.equal(result.record.finished, true);
  assert.equal(result.record.scored, true);
  assert.notEqual(result.record.brokenBy, 'plan limit');
  assert.ok(!('planOpensAt' in result.record) || result.record.planOpensAt == null);
});

test('a plan run with a key-only connector, or with no plan token, is refused before anything starts', async () => {
  for (const file of [resolve('runner', 'connectors', 'pi.mjs'), boxConnector]) {
    const r = run('finish', { connector: file });
    await assert.rejects(r.promise(), (e) => /plan/i.test(e.message) && /Claude Code/.test(e.message));
    assert.deepEqual(r.docker.calls, []);
  }
  const noToken = run('finish', { planToken: undefined });
  await assert.rejects(noToken.promise(), /plan/i);
  assert.deepEqual(noToken.docker.calls, []);
});

test('a plan run finishes: the maker gets the real token in Authorization and no x-api-key, the tool only a made-up token, the record says plan, and the cost is the same as on a key', { timeout: 90000 }, async () => {
  const m = await maker();
  const onPlan = run('finish', { upstream: m.url });
  const result = await onPlan.promise();
  assert.equal(result.ended, 'finished');
  assert.equal(result.record.paidBy, 'plan');
  assert.equal(m.received.length, 1);
  assert.equal(m.received[0].headers.authorization, `Bearer ${PLAN}`);
  assert.equal(m.received[0].headers['x-api-key'], undefined);
  assert.equal(m.received[0].headers['anthropic-beta'], 'oauth-2025-04-20');

  const { calls } = onPlan.docker;
  const gate = calls.find((c) => c.fn === 'startContainer' && c.image === images.gate);
  const tool = calls.find((c) => c.fn === 'startContainer' && c.image === images.tool);
  assert.equal(gate.env.FULLSHIFT_KEY, PLAN);
  assert.equal(gate.env.FULLSHIFT_PAY, 'plan');
  assert.ok(tool.env.CLAUDE_CODE_OAUTH_TOKEN);
  assert.notEqual(tool.env.CLAUDE_CODE_OAUTH_TOKEN, PLAN);
  assert.equal(tool.env.ANTHROPIC_API_KEY, undefined);
  const seen = JSON.parse(readFileSync(join(result.toolFolder, 'env-seen.json'), 'utf8'));
  assert.ok(seen.CLAUDE_CODE_OAUTH_TOKEN);
  assert.notEqual(seen.CLAUDE_CODE_OAUTH_TOKEN, PLAN);
  assert.equal(seen.ANTHROPIC_API_KEY, undefined);
  assert.ok(!JSON.stringify(m.received).includes(tool.env.CLAUDE_CODE_OAUTH_TOKEN), 'the made-up token reached the maker');

  const m2 = await maker();
  const onKey = await run('finish', { upstream: m2.url, pay: 'key', planToken: undefined }).promise();
  assert.equal(onKey.record.paidBy, 'key');
  assert.equal(m2.received[0].headers['x-api-key'], KEY);
  assert.ok(result.record.modelUsd > 0);
  assert.equal(result.record.modelUsd, onKey.record.modelUsd);
});

test('the money stop ends a plan run as it does on a key', { timeout: 90000 }, async () => {
  const m = await maker();
  const r = run('spend', { upstream: m.url, moneyStopUsd: 0.01 });
  const result = await r.promise();
  assert.equal(result.ended, 'money stop');
  assert.equal(m.received[0].headers.authorization, `Bearer ${PLAN}`);
  assert.deepEqual(r.docker.leftovers(result.runId), []);
});

test('a plan that reached its limit gives one record, not scored, with the opening time; a short 429 still gets its second try', { timeout: 90000 }, async () => {
  const m = await maker();
  m.reply({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'Claude AI usage limit reached' } } });
  const limited = await run('send', { upstream: m.url }).promise();
  assert.equal(limited.records.length, 1);
  assert.equal(limited.record.scored, false);
  assert.equal(limited.record.brokenBy, 'plan limit');
  assert.ok('planOpensAt' in limited.record);
  assert.match(limited.record.why, /plan/i);
  assert.equal(m.received.length, 1);

  const m2 = await maker();
  m2.reply({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } });
  const short = await run('send', { upstream: m2.url }).promise();
  assert.equal(short.records.length, 2);
  assert.equal(short.records[0].brokenBy, 'model maker');
  assert.equal(short.records[0].scored, false);
});

test('after a plan run the real token is in no container option, exec env, tool file, output file or gate record', { timeout: 90000 }, async () => {
  const m = await maker();
  const r = run('finish', { upstream: m.url });
  const result = await r.promise();
  assert.equal(result.ended, 'finished');
  const { calls } = r.docker;
  const gate = calls.find((c) => c.fn === 'startContainer' && c.image === images.gate);
  const rest = calls.filter((c) => c !== gate);
  assert.ok(rest.some((c) => c.fn === 'startContainer'));
  assert.ok(!JSON.stringify(rest).includes(PLAN), 'the token is in a docker call');
  assert.ok(!JSON.stringify({ ...gate, env: {} }).includes(PLAN));
  assert.ok(!JSON.stringify(result.gate).includes(PLAN), 'the token is in the gate record');
  assert.ok(!JSON.stringify(result.record).includes(PLAN));
  assert.ok(existsSync(join(result.toolFolder, 'env-seen.json')));
  for (const folder of [result.toolFolder, r.outDir]) {
    for (const file of files(folder)) {
      assert.ok(!readFileSync(file).includes(PLAN), `the token is in ${file}`);
    }
  }
});
