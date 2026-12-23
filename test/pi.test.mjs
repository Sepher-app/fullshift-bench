import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loaded inside each run so a missing module fails each test, not the whole file.
const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);
const loadConnector = async () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runner', 'connectors', 'pi.mjs');
  assert.ok(fs.existsSync(file), 'the Pi connector (runner/connectors/pi.mjs, code under test) is not written yet');
  return (await import('../runner/connectors/pi.mjs')).default;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `pi-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';
const script = path.join(here, 'stand-ins', 'pi.mjs');

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'pi.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 'pi');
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
  const r = await runTool({ connector: await loadConnector(), folder: dir, request, limitMs: 10000, env });
  return { r, dir };
}

const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('a finishing Pi run is finished, with its version and its file in the job folder', async () => {
  const { r, dir } = await run('fix the bug');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.version, '9.9.9');
  assert.equal(r.answered, 0);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
});

test('a Pi run is not ended at agent_end: work done before agent_settled is kept', async () => {
  const { r, dir } = await run('slow');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
});

test('a Pi run that asks one question in its text gets one answer and then finishes', async () => {
  const { r, dir } = await run('ask');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.answered, 1);
  assert.deepEqual(r.questions, ['Which file should I change?']);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
});

test('a waiting extension dialog is answered in its own form and counted; a fire-and-forget one is not', async () => {
  const table = [
    ['select', 1, (c) => ['Allow', 'Block'].includes(c.value)],
    ['confirm', 1, (c) => c.confirmed === true],
    ['input', 1, (c) => typeof c.value === 'string' && c.value.length > 0],
    ['editor', 1, (c) => typeof c.value === 'string' && c.value.length > 0],
    ['notify', 0, null],
    ['setStatus', 0, null],
  ];
  for (const [method, answered, form] of table) {
    const { r, dir } = await run(`ui:${method}`);
    assert.equal(r.ended, 'finished', `${method}: exit ${r.exitCode}: ${r.outputEnd}`);
    assert.equal(r.answered, answered, method);
    if (form) {
      const c = read(dir, `ui-${method}.json`);
      assert.equal(c.type, 'extension_ui_response', method);
      assert.equal(c.id, 'ui-1', method);
      assert.ok(form(c), method);
    }
  }
});

test('a select dialog with nothing to choose is cancelled, not answered with a value', async () => {
  const { r, dir } = await run('ui:selectnone');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.answered, 1);
  assert.equal(read(dir, 'ui-selectnone.json').cancelled, true);
});

test('a model maker error that Pi gives up on is crashed, not left hanging', async () => {
  const { r } = await run('modelerror');
  assert.equal(r.ended, 'crashed');
});

test('the model and PI_OFFLINE reach Pi from the env', async () => {
  const { r, dir } = await run('fix', { ANTHROPIC_MODEL: 'claude-opus-5-6' });
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  const seen = read(dir, 'seen.json');
  assert.ok(seen.args.join(' ').includes('claude-opus-5-6'));
  assert.ok(seen.args.join(' ').startsWith('--mode rpc --no-session'));
  assert.ok(seen.offline && seen.offline !== '0');
});

test('two Pi runs at once do not mix their questions', async () => {
  const [a, b] = await Promise.all([run('ask'), run('fix')]);
  assert.deepEqual(a.r.questions, ['Which file should I change?']);
  assert.equal(a.r.answered, 1);
  assert.deepEqual(b.r.questions, []);
  assert.equal(b.r.answered, 0);
});

test('Pi gets models.json with the meter address and no other secret; its package has one exact version', async () => {
  const c = await loadConnector();
  const env = {
    ANTHROPIC_BASE_URL: 'http://gate.test:8080',
    ANTHROPIC_API_KEY: 'made-up-token-123',
    OPENAI_API_KEY: 'real-secret-xyz',
    SOME_OTHER: 'real-secret-abc',
  };
  const out = c.files(env);
  assert.ok(!Array.isArray(out), 'files is an object from path to text');
  const list = Object.entries(out);
  const hit = list.find(([p]) => p === '.pi/agent/models.json');
  assert.ok(hit, 'models.json is given');
  const models = JSON.parse(hit[1]);
  assert.equal(models.providers.anthropic.baseUrl, 'http://gate.test:8080');
  const all = JSON.stringify(list);
  assert.ok(!all.includes('real-secret'));
  assert.equal(c.packages.length, 1);
  assert.match(c.packages[0], /^@earendil-works\/pi-coding-agent@\d+\.\d+\.\d+$/);
});

test('Pi lines about a prompt that are not a refusal do not end the run', async () => {
  const c = await loadConnector();
  const r = c.start({ request: 'x', env: {} });
  const line = (o) => JSON.stringify(o);
  assert.deepEqual(r.read(line({ type: 'response', command: 'prompt', success: false })), { crashed: true });
  assert.equal(r.read(line({ type: 'response', command: 'prompt', success: true })), null);
  assert.equal(r.read(line({ type: 'other', command: 'prompt', success: false })), null);
  assert.equal(r.read(line({ type: 'response', command: 'abort', success: false })), null);
});
