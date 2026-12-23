import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRound } from '../runner/run-round.mjs';
import { planRound, readRound, runMaxUsd } from '../runner/round.mjs';
import { checkRoundWorkflow } from '../tools/check-workflows.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'fullshift.mjs');
const work = join(root, 'test', '.work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'round-private-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

const SECRET = 'a-long-enough-secret-for-the-records';
const API_KEY = 'sk-test-' + 'p'.repeat(24);

function cli(args, env = {}, script = bin) {
  const base = { ...process.env };
  delete base.ANTHROPIC_API_KEY;
  delete base.FULLSHIFT_RECORDS_KEY;
  delete base.FULLSHIFT_REALLY;
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env: { ...base, ...env }, encoding: 'utf8', timeout: 60000 });
}

let counter = 0;
function folderWith(files) {
  const dir = join(scratch, `f${counter++}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

// ---- the files that are uploaded

test('a folder put in an encrypted file opens again with the same secret, and the file shows nothing of it', () => {
  const dir = folderWith({ 'a.json': '{"finished":true,"points":97}', 'sub/b.json': '{"modelUsd":1.5}' });
  const file = join(scratch, 'one.bin');
  assert.equal(cli(['seal', dir, file], { FULLSHIFT_RECORDS_KEY: SECRET }).status, 0);
  const bytes = readFileSync(file);
  assert.ok(!bytes.includes('finished') && !bytes.includes('points') && !bytes.includes('modelUsd'));
  const target = join(scratch, 'opened');
  const out = cli(['open', file, target], { FULLSHIFT_RECORDS_KEY: SECRET });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(join(target, 'a.json'), 'utf8'), '{"finished":true,"points":97}');
  assert.equal(readFileSync(join(target, 'sub', 'b.json'), 'utf8'), '{"modelUsd":1.5}');
  // a fresh salt and nonce for each file: the same folder never gives the same bytes
  const again = join(scratch, 'two.bin');
  cli(['seal', dir, again], { FULLSHIFT_RECORDS_KEY: SECRET });
  assert.ok(!readFileSync(again).equals(bytes));
});

test('an encrypted file changed in one byte, or opened with another secret, is refused and writes nothing', () => {
  const dir = folderWith({ 'a.json': '{"x":1}' });
  const file = join(scratch, 'tamper.bin');
  cli(['seal', dir, file], { FULLSHIFT_RECORDS_KEY: SECRET });
  const original = readFileSync(file);
  // one byte in the salt, the nonce, the tag, the cipher text and the last byte
  for (const at of [10, 25, 40, 60, original.length - 1]) {
    const changed = Buffer.from(original);
    changed[at] ^= 1;
    writeFileSync(file, changed);
    const target = join(scratch, `t${at}`);
    const out = cli(['open', file, target], { FULLSHIFT_RECORDS_KEY: SECRET });
    assert.equal(out.status, 1, `byte ${at} was let through`);
    assert.match(out.stderr, /cannot be opened|not an encrypted/);
    assert.deepEqual(readdirSync(scratch).filter((n) => n === `t${at}`), []);
  }
  writeFileSync(file, original);
  const wrong = cli(['open', file, join(scratch, 'wrong')], { FULLSHIFT_RECORDS_KEY: `${SECRET}-other` });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /secret is wrong or the file was changed/);
});

test('a secret that is missing or shorter than 20 characters is refused by seal and open, by its name', () => {
  const dir = folderWith({ 'a.json': '{}' });
  for (const env of [{}, { FULLSHIFT_RECORDS_KEY: 'x'.repeat(19) }]) {
    const out = cli(['seal', dir, join(scratch, 'short.bin')], env);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /FULLSHIFT_RECORDS_KEY/);
  }
  assert.equal(cli(['seal', dir, join(scratch, 'ok20.bin')], { FULLSHIFT_RECORDS_KEY: 'x'.repeat(20) }).status, 0);
});

// ---- a real round without the secret never starts

test('a real round without the secret, or with a short one, is refused by plan and by the machine before anything starts', () => {
  for (const secret of [undefined, 'x'.repeat(19)]) {
    const env = { FULLSHIFT_REALLY: 'run', FULLSHIFT_HAS_KEY: 'yes', ANTHROPIC_API_KEY: API_KEY,...(secret ? { FULLSHIFT_RECORDS_KEY: secret } : {}) };
    const plan = cli(['plan', join(root, 'rounds', 'stand-in.json'), '--json'], env);
    assert.equal(plan.status, 1);
    assert.match(plan.stderr, /FULLSHIFT_RECORDS_KEY/);
    assert.equal(plan.stdout, '');
    const out = join(scratch, `real-${counter++}`);
    const machine = cli([join(root, 'rounds', 'stand-in.json'), '--slots', '0', '--out', out], env, join(root, 'tools', 'run-round.mjs'));
    assert.equal(machine.status, 2);
    assert.match(machine.stderr, /FULLSHIFT_RECORDS_KEY/);
    assert.ok(!machine.stdout.includes('Building'), 'Docker was touched');
    assert.ok(!(machine.stdout + machine.stderr).includes(API_KEY));
  }
  // a stand-in round needs no secret
  assert.equal(cli(['plan', join(root, 'rounds', 'stand-in.json'), '--json']).status, 0);
});

// ---- the plan counts what an earlier run spent

function roundFile(name, changes = {}) {
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify({ name, model: 'claude-opus-5-6', jobs: ['test/sample-job'], tools: ['a', 'b'], tries: 2, limitUsd: 1000, ...changes }));
  return file;
}

function earlierRecords(roundName, spend) {
  return folderWith({
    'records-0/slot-0/r0.json': JSON.stringify({ runId: 'r0', round: roundName, slot: 0, scored: true, modelUsd: spend }),
    'records-1/slot-2/round-part-2-aa.json': JSON.stringify({ round: roundName, reviewerUsd: 0.5, slots: [2] }),
  });
}

test('the plan counts what the earlier run spent and refuses a round that would pass its limit with it', () => {
  const probe = readRound(roundFile('probe'));
  const one = runMaxUsd(probe, probe.jobs[0]);
  const file = roundFile('again', { limitUsd: one * 2 + 5 });
  const small = cli(['plan', file, '--json', '--slots', '1,3', '--before', earlierRecords('again', 1)]);
  assert.equal(small.status, 0, small.stderr);
  const json = JSON.parse(small.stdout.trim());
  assert.deepEqual(json.slots, [1, 3]);
  assert.equal(json.earlierUsd, 1.5);
  // the same slots with an earlier spending that leaves no room
  const over = cli(['plan', file, '--json', '--slots', '1,3', '--before', earlierRecords('again', 6)]);
  assert.equal(over.status, 1);
  assert.equal(JSON.parse(over.stdout.trim()).fits, false);
  assert.match(over.stderr, /more than its limit/);
});

test('a slot the earlier run already scored, an unknown slot and records of another round are refused by the plan', () => {
  const file = roundFile('guard');
  const earlier = earlierRecords('guard', 1);
  const again = cli(['plan', file, '--slots', '0', '--before', earlier]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /Slot 0 already has a scored record/);
  assert.equal(cli(['plan', file, '--slots', '99']).status, 2);
  assert.equal(cli(['plan', file, '--slots', '1;ls']).status, 2);
  const other = cli(['plan', file, '--slots', '1', '--before', earlierRecords('another', 1)]);
  assert.equal(other.status, 2);
  assert.match(other.stderr, /another round/);
});

// ---- a second try on a machine that sees only a part of the round

const boxTool = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };

async function brokenMakerRound(limitFactor, slots) {
  const maker = await startFakeModelMaker({ status: 500, json: { type: 'error', error: { message: 'overloaded' } } });
  cleanups.push(() => maker.close());
  const dir = join(scratch, `retry-${counter++}`);
  const job = join(dir, 'a-job');
  mkdirSync(dir, { recursive: true });
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const jobFile = join(job, 'job.json');
  writeFileSync(jobFile, JSON.stringify({ ...JSON.parse(readFileSync(jobFile, 'utf8')), request: 'spend' }));
  const connector = join(dir, 'box-a.mjs');
  writeFileSync(connector, readFileSync(boxTool, 'utf8').replace("name: 'box-stand-in'", "name: 'box-a'"));
  const make = (limitUsd) => {
    const file = join(dir, 'rt.json');
    writeFileSync(file, JSON.stringify({ name: 'rt', model: 'claude-opus-5-6', jobs: [job], tools: ['box-a'], tries: 2, limitUsd }));
    return readRound(file);
  };
  const plan = planRound(make(1e6));
  const round = make(plan.maxUsd * limitFactor);
  const outDir = join(dir, 'out');
  const workDir = join(dir, 'work');
  mkdirSync(outDir);
  mkdirSync(workDir);
  await runRound({
    round, slots, key: API_KEY, upstream: maker.url, outDir, workDir, docker: createPretendDocker(), images,
    timeLimitMs: 1500, connectorOf: () => connector,
  });
  return readdirSync(outDir).filter((f) => f.endsWith('.json') && !f.startsWith('round-part-'))
    .map((f) => JSON.parse(readFileSync(join(outDir, f), 'utf8')));
}

test('a machine with a part of the slots tries a broken run a second time only when the whole round tried twice fits', { timeout: 240000 }, async () => {
  // the limit covers the round once and a half: one machine alone must not start a second try
  const refused = await brokenMakerRound(1.5, [0]);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].scored, false);
  // the limit covers the round twice over: the second try starts
  const allowed = await brokenMakerRound(2.5, [0]);
  assert.equal(allowed.length, 2);
  assert.deepEqual(allowed.map((r) => r.scored).sort(), [false, true]);
});

// ---- the workflow

const workflow = readFileSync(join(root, '.github', 'workflows', 'round.yml'), 'utf8');

test('the round workflow gives the run job 360 minutes, at most 6 machines at once, and passes its own checks', () => {
  assert.deepEqual(checkRoundWorkflow(workflow), []);
  const run = workflow.slice(workflow.indexOf('\n  run:'), workflow.indexOf('\n  collect:'));
  assert.match(run, /timeout-minutes: 360\b/);
  assert.match(run, /max-parallel: 6\b/);
  const bad = workflow.replace('timeout-minutes: 360', 'timeout-minutes: 120').replace('max-parallel: 6', 'max-parallel: 20');
  const problems = checkRoundWorkflow(bad).join('\n');
  assert.match(problems, /timeout-minutes: 360/);
  assert.match(problems, /max-parallel/);
});

test('the round workflow encrypts what a real round uploads, replaces artifacts of the same name, and takes earlier records with permission to read actions only', () => {
  // every upload of a real round comes after a seal step, and every upload replaces one of the same name
  const uploads = workflow.split('actions/upload-artifact@v4').slice(1);
  assert.ok(uploads.length >= 6);
  for (const u of uploads) assert.match(u.slice(0, 300), /overwrite: true/);
  assert.match(workflow, /FULLSHIFT_RECORDS_KEY: \$\{\{ secrets\.FULLSHIFT_RECORDS_KEY \}\}/);
  assert.match(workflow, /run-id: \$\{\{ inputs\.before \}\}/);
  assert.match(workflow, /actions: read/);
  // the secret and the key are given only to a real round, or to the step that seals; never in a shell line
  assert.ok(!/run: .*secrets\./.test(workflow));
  // a real round uploads only the folders that were sealed
  assert.match(workflow, /name: records-\$\{\{ matrix\.slot \}\}\n\s+path: sealed\n/);
  assert.match(workflow, /path: sealed-out\n/);
  // the form of what a person types is checked before it is used
  assert.match(workflow, /\*\[!0-9,\]\*\)/);
  assert.match(workflow, /\*\[!0-9\]\*\)/);
  const slotsAtShell = workflow.split('\n').filter((l) => /run:|^\s+(if|set|node|case)\b/.test(l) && l.includes('${{'));
  assert.deepEqual(slotsAtShell.filter((l) => /inputs\./.test(l) && !/^\s+if:/.test(l)), []);
});
