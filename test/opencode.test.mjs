import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loaded inside each run so a missing module fails each test, not the whole file.
const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);
const loadConnector = async () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runner', 'connectors', 'opencode.mjs');
  assert.ok(fs.existsSync(file), 'the OpenCode connector (runner/connectors/opencode.mjs, code under test) is not written yet');
  return (await import('../runner/connectors/opencode.mjs')).default;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `opencode-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';
const script = path.join(here, 'stand-ins', 'opencode.mjs');

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 'opencode');
    fs.writeFileSync(file, `#!/usr/bin/env node\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(file, 0o755);
  }
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

let n = 0;
async function run(request, extraEnv = {}) {
  const dir = path.join(work, `job${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  const env = { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), ...extraEnv };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const r = await runTool({ connector: await loadConnector(), folder: dir, request, limitMs: 60000, env });
  return { r, dir };
}

const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('an OpenCode run that waits for its stdin to end is finished, with its version without the v', async () => {
  const { r, dir } = await run('fix the bug', { ANTHROPIC_MODEL: 'claude-opus-5-6' });
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.version, '9.9.9');
  assert.equal(r.answered, 0);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
  const seen = read(dir, 'seen.json');
  assert.equal(seen.input, 'fix the bug');
  assert.ok(seen.args.join(' ').includes('-m anthropic/claude-opus-5-6'));
});

test('a question at the end of a turn is answered by a second start with --session', async () => {
  const { r, dir } = await run('ask');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.answered, 1);
  assert.deepEqual(r.questions, ['Which file should I change?']);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
  const second = read(dir, 'seen-second.json');
  assert.equal(second.args[second.args.indexOf('--session') + 1], 'ses_stand_in_1');
});

test('an OpenCode error line is crashed with exit code 1', async () => {
  const { r } = await run('crash');
  assert.equal(r.ended, 'crashed');
  assert.equal(r.exitCode, 1);
});

test('OpenCode gets its settings with /v1 on the address and no key; its package has one exact version', async () => {
  const c = await loadConnector();
  for (const base of ['http://gate.test:8080', 'http://gate.test:8080/']) {
    const out = c.files({ ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'made-up-token-123' });
    assert.deepEqual(Object.keys(out), ['.config/opencode/opencode.json']);
    const s = JSON.parse(out['.config/opencode/opencode.json']);
    assert.equal(s.update, 'disable');
    assert.equal(s.share, 'disabled');
    assert.equal(s.providers.anthropic.settings.baseURL, 'http://gate.test:8080/v1');
    assert.ok(!JSON.stringify(out).includes('made-up-token-123'));
  }
  assert.deepEqual(c.packages, ['@opencode/cli@2.6.7']);
  const started = c.start({ request: 'x', env: {} });
  assert.equal(started.closeInput, true);
  assert.ok(!started.args.includes('-m'));
});

test('OpenCode lines: stop with a question mark asks, stop otherwise finishes, error crashes, the rest is nothing', async () => {
  const c = await loadConnector();
  const line = (o) => JSON.stringify({ sessionID: 's1', ...o });
  const text = (t) => line({ type: 'text', part: { text: t } });
  const stop = line({ type: 'step_finish', part: { reason: 'stop' } });
  const r = c.start({ request: 'x', env: {} });
  assert.equal(r.read('not json'), null);
  assert.equal(r.read(line({ type: 'step_start' })), null);
  assert.equal(r.read(text('Which one?  ')), null);
  assert.equal(r.read(line({ type: 'step_finish', part: { reason: 'tool-calls' } })), null);
  assert.deepEqual(r.read(stop), { question: 'Which one?  ' });
  assert.equal(r.read(text('Done.')), null);
  assert.deepEqual(r.read(stop), { finished: true });
  assert.deepEqual(r.read(line({ type: 'error' })), { crashed: true });
  const again = r.restart('yes');
  assert.equal(again.program, 'opencode');
  assert.equal(again.input, 'yes');
  assert.deepEqual(again.args.slice(-2), ['--session', 's1']);
});

test('OpenCode: a line that is JSON null, or text without text, or another line type carrying text, never changes the answer', async () => {
  const c = await loadConnector();
  const line = (o) => JSON.stringify({ sessionID: 's1', ...o });
  const stop = line({ type: 'step_finish', part: { reason: 'stop' } });
  const r = c.start({ request: 'x', env: {} });
  assert.equal(r.read('null'), null);
  assert.equal(r.read('7'), null);
  assert.equal(r.read(line({ type: 'text', part: {} })), null);
  assert.equal(r.read(line({ type: 'step_start', part: { text: 'Really?' } })), null);
  assert.deepEqual(r.read(stop), { finished: true });
});
