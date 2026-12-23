import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `ao-${process.pid}`);
const bin = path.join(work, 'bin');
const driver = path.resolve(here, '..', 'runner', 'drivers', 'agent-orchestrator.mjs');
const script = path.join(here, 'stand-ins', 'ao.mjs');
const isWin = process.platform === 'win32';

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'ao.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const f = path.join(bin, 'ao');
    fs.writeFileSync(f, `#!/usr/bin/env node\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(f, 0o755);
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
const gone = async (pid) => {
  for (let i = 0; i < 100; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

let n = 0;
function run(request, answer = 'blue') {
  const dir = path.join(work, `job${n++}`);
  const state = path.join(dir, 'state');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'start');
  const child = spawn(process.execPath, [driver], {
    cwd: repo,
    env: { ...process.env, AO_STATE: state, PATH: [bin, process.env.PATH].join(path.delimiter) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  let buffer = '';
  child.stdout.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      events.push(e);
      if (e.type === 'question') child.stdin.write(JSON.stringify(answer) + '\n');
    }
  });
  child.stderr.resume();
  child.stdin.write(JSON.stringify(request) + '\n');
  const done = new Promise((r) => child.on('close', (code) => r({ code, events, state })));
  setTimeout(() => child.kill('SIGKILL'), 50000).unref();
  return done;
}

const calls = (state) =>
  fs
    .readFileSync(path.join(state, 'calls.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test('a task that is done ends finished with exit 0 and ao serve is gone', { timeout: 60000 }, async () => {
  const { code, events, state } = await run('make the file');
  assert.deepEqual(events, [{ type: 'finished' }]);
  assert.equal(code, 0);
  const c = calls(state);
  assert.deepEqual(c[0], ['serve', '--json']);
  assert.deepEqual(c.at(-1), ['stop']);
  const add = c.find((a) => a[0] === 'project' && a[1] === 'add');
  assert.ok(add.includes('--id') && add.includes('job') && add.includes('main'), add.join(' '));
  assert.ok(await gone(Number(fs.readFileSync(path.join(state, 'serve.pid'), 'utf8'))), 'ao serve is still running');
});

test('a task that needs input is one question, answered with session answer, and then finishes', { timeout: 60000 }, async () => {
  const { code, events, state } = await run('ask');
  assert.deepEqual(events, [{ type: 'question', text: 'Which name should I use?' }, { type: 'finished' }]);
  assert.equal(code, 0);
  assert.deepEqual(calls(state).filter((a) => a[0] === 'session').pop(), ['session', 'answer', 'job-1', '--', 'blue']);
});

test('a failed task is crashed with the reason from ao and exits 1', { timeout: 60000 }, async () => {
  const { code, events } = await run('fail');
  assert.equal(code, 1);
  assert.equal(events.at(-1).type, 'crashed');
  assert.match(events.at(-1).why, /the model broke/);
  assert.ok(!events.some((e) => e.type === 'finished'));
});

test('a request that begins with a dash reaches task start after --', { timeout: 60000 }, async () => {
  const { events, state } = await run('--dash first');
  assert.deepEqual(events, [{ type: 'finished' }]);
  const start = calls(state).find((a) => a[0] === 'task' && a[1] === 'start');
  assert.deepEqual(start.slice(-2), ['--', '--dash first']);
});
