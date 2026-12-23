// The T3 Code connector and the pure steps of its driver. No child program, no network, no Docker.
// The driver file must only start itself when it is the main program, so importing it here is safe.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (...parts) => import(pathToFileURL(path.join(repoRoot, ...parts)).href);
const connector = async () => (await load('runner', 'connectors', 't3-code.mjs')).default;

test('the T3 Code connector is on the plan, with the pinned Claude Code, its driver and its server env', async () => {
  const c = await connector();
  const claude = (await load('runner', 'connectors', 'claude-code.mjs')).default;
  assert.equal(c.name, 't3-code');
  assert.equal(c.pays, 'plan');
  assert.deepEqual(c.packages, claude.packages);
  assert.equal(c.driver, '../drivers/t3-code.mjs');
  const started = c.start({ request: 'Fix it' });
  assert.equal(started.program, 'node');
  assert.deepEqual(started.args, ['/fullshift/driver.mjs']);
  assert.equal(started.input, JSON.stringify('Fix it') + '\n');
  assert.deepEqual(started.env, { DO_NOT_TRACK: '1', T3CODE_TELEMETRY_ENABLED: 'false' });
});

test('the T3 Code downloads are the 0.1.17 release with its sums and pass the image check', async () => {
  const c = await connector();
  const { checkDownloads } = await load('runner', 'images.mjs');
  assert.deepEqual(checkDownloads(c.downloads), c.downloads);
  assert.deepEqual(c.downloads, [
    {
      into: '/opt/t3',
      strip: 1,
      x64: {
        url: 'https://github.com/pingdotgg/t3code/releases/download/v0.1.17/t3-0.1.17-linux-x64.tar.gz',
        sha256: 'bf4f5fb427ccc44d980f67884252febc8f34f5902ac07734c1cac2b2b33f332e',
      },
      arm64: {
        url: 'https://github.com/pingdotgg/t3code/releases/download/v0.1.17/t3-0.1.17-linux-arm64.tar.gz',
        sha256: '16e3f22dcad0a3263d8c8908961ab085a7ccdfcbc69abd9400f262a7def0f931',
      },
    },
  ]);
});

test('the version, the driver lines and the answer line of T3 Code are read as told', async () => {
  const c = await connector();
  assert.equal(c.version.program, '/opt/t3/t3');
  assert.deepEqual(c.version.args, ['--version']);
  assert.equal(c.version.read('t3 v0.1.17\n'), '0.1.17');
  const r = c.start({ request: 'x' });
  const lines = [
    [JSON.stringify({ type: 'question', text: 'Which file?' }), { question: 'Which file?' }],
    [JSON.stringify({ type: 'finished' }), { finished: true }],
    [JSON.stringify({ type: 'crashed', why: 'broke' }), { crashed: true }],
    [JSON.stringify({ type: 'other' }), null],
    ['not json', null],
  ];
  for (const [line, want] of lines) assert.deepEqual(r.read(line), want, line);
  assert.equal(r.answer('blue'), JSON.stringify('blue') + '\n');
});

test('the driver turns the result of thread start and thread send into the next step', async () => {
  const { nextStep } = await load('runner', 'drivers', 't3-code.mjs');
  const out = (o) => JSON.stringify(o);
  const table = [
    [{ code: 0, stdout: out({ threadId: 't1', status: 'completed', reply: 'Done.' }) }, { kind: 'finished', threadId: 't1' }],
    [{ code: 0, stdout: out({ threadId: 't1', status: 'completed', reply: 'Shall I go on? ' }) }, { kind: 'question', threadId: 't1', text: 'Shall I go on? ' }],
    [{ code: 2, stdout: out({ threadId: 't1', status: 'waiting' }) }, { kind: 'waiting', threadId: 't1' }],
    [{ code: 1, stdout: out({ threadId: 't1', status: 'failed', error: 'no model' }) }, { kind: 'crashed', why: 'no model' }],
    // exit 0 with a status that is not completed, and exit 2 with a status that is not waiting, are no good end
    [{ code: 0, stdout: out({ threadId: 't1', status: 'failed', error: 'odd' }) }, { kind: 'crashed', why: 'odd' }],
    [{ code: 2, stdout: out({ threadId: 't1', status: 'completed' }) }, { kind: 'crashed' }],
  ];
  for (const [input, want] of table) {
    const got = nextStep(input);
    assert.equal(got.kind, want.kind, JSON.stringify(input));
    for (const k of Object.keys(want)) assert.equal(got[k], want[k], `${JSON.stringify(input)} ${k}`);
    if (want.kind === 'crashed') assert.equal(typeof got.why, 'string');
  }
  // output that is not JSON is a crash that says so, not a throw
  const bad = nextStep({ code: 0, stdout: 'garbage' });
  assert.equal(bad.kind, 'crashed');
  assert.ok(bad.why.length > 0);
});

test('the question text is the last assistant message of thread show, or nothing', async () => {
  const { questionFromThread } = await load('runner', 'drivers', 't3-code.mjs');
  const m = (role, text) => ({ role, text });
  const table = [
    [{ messages: [m('user', 'Go'), m('assistant', 'First'), m('assistant', 'Which file?')] }, 'Which file?'],
    [{ messages: [m('assistant', 'Which file?'), m('user', 'Go')] }, 'Which file?'],
    [{ messages: [m('user', 'Go')] }, null],
    [{ messages: [] }, null],
    [{}, null],
    [null, null],
  ];
  for (const [json, want] of table) assert.equal(questionFromThread(json), want, JSON.stringify(json));
});
