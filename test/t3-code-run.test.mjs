// The T3 Code driver started by node, with the stand-in t3 first in PATH.
// Starts child programs: written for GitHub, not run on the Windows work computer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const driver = path.join(repoRoot, 'runner', 'drivers', 't3-code.mjs');
const script = path.join(here, 'stand-ins', 't3.mjs');
const work = path.join(here, '.work', `t3-code-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 't3.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 't3');
    fs.writeFileSync(file, `#!/usr/bin/env node\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(file, 0o755);
  }
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid) {
  for (let i = 0; i < 100; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

let n = 0;
function folders() {
  const dir = path.join(work, `run${n++}`);
  const job = path.join(dir, 'job');
  const state = path.join(dir, 'state');
  fs.mkdirSync(job, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  return { job, state };
}
const envFor = (state) => {
  const env = {
    PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
    T3_STATE: state,
    ANTHROPIC_MODEL: 'claude-opus-5-6',
  };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  return env;
};
const calls = (state) =>
  fs.readFileSync(path.join(state, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// Starts the driver; every question is answered with `answerWith`.
function runDriver(request, answerWith = 'blue') {
  const { job, state } = folders();
  const child = spawn(process.execPath, [driver], { cwd: job, env: envFor(state), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const events = [];
  let buffer = '';
  child.stdout.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === 'question') child.stdin.write(JSON.stringify(answerWith) + '\n');
    }
  });
  child.stderr.resume();
  child.stdin.write(JSON.stringify(request) + '\n');
  const done = new Promise((r) => child.on('close', (code) => r({ code, events, job, state })));
  const kill = setTimeout(() => child.kill('SIGKILL'), 50000);
  done.then(() => clearTimeout(kill));
  return done;
}

async function serverGone(state) {
  const pid = Number(fs.readFileSync(path.join(state, 'serve.pid'), 'utf8'));
  assert.ok(await gone(pid), 'the t3 server is still running');
}

test('a finished T3 Code turn is finished with exit 0, its file in the job folder and no server left', { timeout: 60000 }, async () => {
  const { code, events, job, state } = await runDriver('Make the file');
  assert.deepEqual(events, [{ type: 'finished' }]);
  assert.equal(code, 0);
  assert.ok(fs.existsSync(path.join(job, 'done.txt')));
  const all = calls(state);
  const serve = all.find((c) => c.args[0] === 'serve');
  assert.deepEqual(serve.args, ['serve', '--host', '127.0.0.1']);
  assert.equal(path.resolve(serve.cwd), path.resolve(job));
  const start = all.find((c) => c.args[0] === 'thread' && c.args[1] === 'start');
  assert.deepEqual(start.args, ['thread', 'start', '.', '-', '--provider', 'claudeAgent', '--model', 'claude-opus-5-6', '--wait', '--json']);
  assert.equal(start.input.trim(), 'Make the file');
  assert.ok(all.some((c) => c.args.join(' ') === 'project add .'));
  await serverGone(state);
});

test('a waiting T3 Code thread asks the text found in thread show and goes on with the answer', { timeout: 60000 }, async () => {
  const { code, events, state } = await runDriver('ask');
  assert.deepEqual(events, [{ type: 'question', text: 'Which file should I change?' }, { type: 'finished' }]);
  assert.equal(code, 0);
  const send = calls(state).find((c) => c.args[0] === 'thread' && c.args[1] === 'send');
  assert.deepEqual(send.args, ['thread', 'send', 'th-1', '-', '--wait', '--json']);
  assert.equal(send.input.trim(), 'blue');
  await serverGone(state);
});

test('a waiting thread without the question text asks with the fallback words', { timeout: 60000 }, async () => {
  const { code, events } = await runDriver('ask-blank');
  assert.deepEqual(events, [{ type: 'question', text: 'T3 Code asked a question' }, { type: 'finished' }]);
  assert.equal(code, 0);
});

test('a completed turn whose reply ends in a question mark is a question too', { timeout: 60000 }, async () => {
  const { code, events, state } = await runDriver('reply-q');
  assert.deepEqual(events, [{ type: 'question', text: 'Shall I go on?' }, { type: 'finished' }]);
  assert.equal(code, 0);
  assert.ok(calls(state).some((c) => c.args[1] === 'send'));
});

test('a T3 Code failure with exit 1 is crashed with its error, exit 1 and no server left', { timeout: 60000 }, async () => {
  const { code, events, state } = await runDriver('crash');
  assert.equal(code, 1);
  assert.equal(events.at(-1).type, 'crashed');
  assert.match(events.at(-1).why, /the model is gone/);
  assert.ok(!events.some((e) => e.type === 'finished'));
  await serverGone(state);
});

test('runTool with the T3 Code connector, its driver and the stand-in t3 is finished', { timeout: 60000 }, async () => {
  const { runTool } = await import(pathToFileURL(path.join(repoRoot, 'runner', 'run-tool.mjs')).href);
  const c = (await import(pathToFileURL(path.join(repoRoot, 'runner', 'connectors', 't3-code.mjs')).href)).default;
  const swapped = {
    ...c,
    start(options) {
      const s = c.start(options);
      return { ...s, program: process.execPath, args: [driver], env: { ...s.env } };
    },
  };
  const { job, state } = folders();
  const r = await runTool({ connector: swapped, folder: job, request: 'ask', limitMs: 50000, env: envFor(state) });
  assert.equal(r.ended, 'finished', `exit ${r.exitCode}: ${r.outputEnd}`);
  assert.deepEqual(r.questions, ['Which file should I change?']);
  assert.equal(r.answered, 1);
  assert.ok(fs.existsSync(path.join(job, 'done.txt')));
});
