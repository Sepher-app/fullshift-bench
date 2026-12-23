import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loaded inside each run so a missing module fails each test, not the whole file.
const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);
const loadConnector = async () => (await import('../runner/connectors/claude-code.mjs')).default;

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `claude-code-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';
const script = path.join(here, 'stand-ins', 'claude.mjs');

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 'claude');
    fs.writeFileSync(file, `#!/usr/bin/env node\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(file, 0o755);
  }
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

let n = 0;
async function run(request) {
  const dir = path.join(work, `job${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  const env = { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter) };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const r = await runTool({ connector: await loadConnector(), folder: dir, request, limitMs: 10000, env });
  return { r, dir };
}

test('a finishing Claude Code run is finished, with its version and its file in the job folder', async () => {
  const { r, dir } = await run('fix the bug');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.version, '9.9.9');
  assert.equal(r.answered, 0);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
});

test('a Claude Code run that asks one question gets one answer and then finishes', async () => {
  const { r, dir } = await run('ask');
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.equal(r.answered, 1);
  assert.deepEqual(r.questions, ['Which file should I change?']);
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
});

test('a Claude Code program that exits with an error is crashed', async () => {
  const { r } = await run('crash');
  assert.equal(r.ended, 'crashed');
  assert.equal(r.exitCode, 2);
});

test('Claude Code output that is not an assistant message or holds odd content blocks never counts as the question', async () => {
  const c = await loadConnector();
  const r = c.start({ request: 'x' });
  const feed = (m) => r.read(JSON.stringify(m));
  // a user message with text content is not the assistant's text
  assert.equal(feed({ type: 'user', message: { content: [{ type: 'text', text: 'Why?' }] } }), null);
  assert.deepEqual(feed({ type: 'result' }), { finished: true });
  // null and non-text blocks are skipped without a crash and give no text
  assert.equal(feed({ type: 'assistant', message: { content: [null, { type: 'thinking', text: 'Why?' }] } }), null);
  assert.deepEqual(feed({ type: 'result' }), { finished: true });
});
