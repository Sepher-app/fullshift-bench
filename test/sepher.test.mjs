// The Sepher connector and the pure steps of its driver. No child program, no network, no Docker.
// The driver file must only start itself when it is the main program, so importing it here is safe.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A part that is not written yet fails as an assertion that says so, not as a load error.
const load = async (...parts) => {
  const file = path.join(repoRoot, ...parts);
  assert.ok(fs.existsSync(file), `${parts.join('/')} is not written yet`);
  return import(pathToFileURL(file).href);
};
const connector = async () => (await load('runner', 'connectors', 'sepher.mjs')).default;

test('the Sepher connector is on the plan, with the Claude Code package, its driver, its host and its product', async () => {
  const c = await connector();
  const claude = (await load('runner', 'connectors', 'claude-code.mjs')).default;
  const { checkHosts, checkProduct } = await load('runner', 'images.mjs');
  assert.equal(c.name, 'sepher');
  assert.equal(c.pays, 'plan');
  assert.ok(c.packages.length > 0);
  assert.deepEqual(c.packages, claude.packages.filter((p) => p.startsWith('@anthropic-ai/claude-code')));
  assert.equal(c.driver, '../drivers/sepher.mjs');
  assert.deepEqual(checkHosts(c.hosts), ['cloud.sepher.app']);
  assert.deepEqual(c.hosts, ['cloud.sepher.app']);
  assert.deepEqual(c.product, {
    key: 'SEPHER_KEY',
    keyPattern: '^bk_[0-9a-f]{64}$',
    url: 'https://cloud.sepher.app/v1/feed/',
    x64: 'sepher-linux-x64.tar.gz',
    arm64: 'sepher-linux-arm64.tar.gz',
    version: '0.5.3',
    into: '/opt/sepher',
  });
  assert.ok(checkProduct(c.product));
  assert.equal(c.downloads, undefined);
  assert.equal(c.files, undefined);
});

test('Sepher starts the driver as T3 Code does, sets nothing that changes its defaults, and reads the version', async () => {
  const c = await connector();
  const started = c.start({ request: 'Fix it' });
  assert.equal(started.program, 'node');
  assert.deepEqual(started.args, ['/fullshift/driver.mjs']);
  assert.equal(started.input, JSON.stringify('Fix it') + '\n');
  for (const k of Object.keys(started.env ?? {})) assert.doesNotMatch(k, /^(SEPHER|BOARD)_/, `env setting ${k}`);
  assert.doesNotMatch(JSON.stringify(started), /bk_[0-9a-f]{64}/);

  assert.equal(c.version.program, '/opt/sepher/sepher');
  assert.deepEqual(c.version.args, ['--version']);
  assert.equal(c.version.read('sepher 0.5.3\n'), '0.5.3');

  const lines = [
    [JSON.stringify({ type: 'question', text: 'Which file?' }), { question: 'Which file?' }],
    [JSON.stringify({ type: 'finished' }), { finished: true }],
    [JSON.stringify({ type: 'crashed', why: 'broke' }), { crashed: true }],
    [JSON.stringify({ type: 'other' }), null],
    ['not json', null],
    ['null', null],
    ['7', null],
  ];
  for (const [line, want] of lines) assert.deepEqual(started.read(line), want, line);
  assert.equal(started.answer('blue'), JSON.stringify('blue') + '\n');
});

test('the driver reads status and needs JSON, and turns them into the next step', async () => {
  const { readStatus, readNeeds, nextStep } = await load('runner', 'drivers', 'sepher.mjs');
  const json = JSON.stringify;

  assert.equal(readStatus(json({ state: 'merged', reason: '' })).state, 'merged');
  assert.equal(readStatus(json({ state: 'stopped', reason: 'No budget' })).reason, 'No budget');
  assert.equal(readStatus('garbage'), null);
  assert.deepEqual(readNeeds(json({ needs: [{ id: 'n1', kind: 'question', text: 'Which?' }] })), [{ id: 'n1', kind: 'question', text: 'Which?' }]);
  assert.deepEqual(readNeeds(json({ needs: [] })), []);
  assert.deepEqual(readNeeds('garbage'), []);

  const running = { state: 'running', reason: '' };
  const question = { id: 'n1', kind: 'question', text: 'Which file?' };
  const merge = { id: 'n2', kind: 'merge', text: 'Merge?' };
  const table = [
    [{ status: running, needs: [] }, { kind: 'wait' }],
    [{ status: running, needs: [question] }, { kind: 'need', need: question }],
    [{ status: running, needs: [merge] }, { kind: 'need', need: merge }],
    [{ status: { state: 'merged', reason: '' }, needs: [] }, { kind: 'finished' }],
    [{ status: { state: 'stopped', reason: 'No budget left' }, needs: [] }, { kind: 'crashed', why: 'No budget left' }],
  ];
  for (const [input, want] of table) {
    const got = nextStep(input);
    assert.equal(got.kind, want.kind, json(input));
    if (want.need) assert.deepEqual(got.need, want.need, json(input));
    if (want.why) assert.match(got.why, /No budget left/, json(input));
  }
  // a stop with no words still crashes, in a line that says so
  const bare = nextStep({ status: { state: 'stopped', reason: '' }, needs: [] });
  assert.equal(bare.kind, 'crashed');
  assert.ok(bare.why.length > 0);
  // no status at all is no good end, and is never a finish
  assert.notEqual(nextStep({ status: null, needs: [] }).kind, 'finished');
});
