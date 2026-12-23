import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);
const loadConnector = async () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runner', 'connectors', 'cline.mjs');
  assert.ok(fs.existsSync(file), 'the Cline connector (runner/connectors/cline.mjs, code under test) is not written yet');
  return (await import('../runner/connectors/cline.mjs')).default;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `cline-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';
const script = path.join(here, 'stand-ins', 'cline.mjs');

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'cline.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 'cline');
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

test('a finishing Cline run is finished, with its version, no answers and its file in the job folder', async () => {
  const { r, dir } = await run('fix the bug', { ANTHROPIC_MODEL: 'claude-test-model' });
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.version, '9.9.9');
  assert.equal(r.answered, 0);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
  const seen = read(dir, 'seen.json');
  assert.equal(seen.prompt, 'fix the bug');
  assert.equal(seen.provider, 'anthropic');
  assert.equal(seen.model, 'claude-test-model');
});

test('a Cline run that ends with finishReason error is crashed, not finished', async () => {
  const { r } = await run('crash');
  assert.equal(r.ended, 'crashed');
});

test('a request that begins with a dash reaches Cline as its prompt, not as an option', async () => {
  const { r, dir } = await run('-x begins with a dash');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(read(dir, 'seen.json').prompt, '-x begins with a dash');
});

test('the telemetry and trust names reach Cline', async () => {
  const { dir } = await run('fix');
  const seen = read(dir, 'seen.json');
  assert.equal(seen.env.CLINE_TELEMETRY_DISABLED, '1');
  assert.equal(seen.env.DO_NOT_TRACK, '1');
  assert.equal(seen.env.CLINE_TRUST_WORKSPACE, '1');
});

test('Cline lines are read: error and run_result error crash, others finish or say nothing', async () => {
  const c = await loadConnector();
  const r = c.start({ request: 'x', env: {} });
  assert.equal(r.closeInput, true);
  assert.equal(r.input, '');
  assert.equal(r.restart, undefined);
  const line = (o) => JSON.stringify(o);
  assert.deepEqual(r.read(line({ type: 'run_result', finishReason: 'error' })), { crashed: true });
  assert.deepEqual(r.read(line({ type: 'run_result', finishReason: 'completed' })), { finished: true });
  assert.deepEqual(r.read(line({ type: 'error', message: 'boom' })), { crashed: true });
  assert.equal(r.read('not json'), null);
  assert.equal(r.read(line({ type: 'other' })), null);
});

test('Cline gets providers.json with the made-up token and no other secret; its package has one exact version', async () => {
  const c = await loadConnector();
  const env = {
    ANTHROPIC_BASE_URL: 'http://gate.test:8080',
    ANTHROPIC_API_KEY: 'made-up-token-123',
    ANTHROPIC_MODEL: 'claude-test-model',
    OPENAI_API_KEY: 'real-secret-xyz',
    SOME_OTHER: 'real-secret-abc',
  };
  const out = c.files(env);
  const list = Object.entries(out);
  const hit = list.find(([p]) => p === '.cline/data/settings/providers.json');
  assert.ok(hit, 'providers.json is given');
  const s = JSON.parse(hit[1]);
  assert.equal(s.version, 1);
  assert.equal(s.lastUsedProvider, 'anthropic');
  assert.deepEqual(s.modes, {});
  const a = s.providers.anthropic;
  assert.equal(a.settings.provider, 'anthropic');
  assert.equal(a.settings.apiKey, 'made-up-token-123');
  assert.equal(a.settings.model, 'claude-test-model');
  assert.equal(a.settings.baseUrl, 'http://gate.test:8080/v1');
  assert.equal(a.tokenSource, 'manual');
  assert.equal(new Date(a.updatedAt).toISOString(), a.updatedAt);
  assert.ok(!JSON.stringify(list).includes('real-secret'));
  assert.equal(c.packages.length, 1);
  assert.equal(c.packages[0], 'cline@3.0.77');
});
