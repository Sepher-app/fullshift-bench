import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const driver = resolve('test', 'stand-ins', 'echo-driver.mjs');
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `driver-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid) {
  for (let i = 0; i < 100; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// Starts the driver; onQuestion(text, child) is called for each question event.
function runDriver(request, onQuestion) {
  const state = join(scratch(), 'state.json');
  const child = spawn(process.execPath, [driver], {
    env: { ...process.env, ECHO_STATE: state },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  cleanups.push(() => child.kill('SIGKILL'));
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
      if (event.type === 'question') onQuestion?.(event.text, child);
    }
  });
  child.stderr.resume();
  child.stdin.write(JSON.stringify(request) + '\n');
  const done = new Promise((r) => child.on('close', (code) => r({ code, events, state })));
  return { child, done, state };
}

const readState = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('the request and the answer come back as JSON lines and the server is gone at the end', { timeout: 60000 }, async () => {
  const run = runDriver('Make the file', (text, child) => child.stdin.write(JSON.stringify('blue') + '\n'));
  const { code, events, state } = await run.done;
  assert.deepEqual(events, [{ type: 'question', text: 'you said Make the file' }, { type: 'finished' }]);
  assert.equal(code, 0);
  const s = readState(state);
  assert.equal(s.answer, 'blue');
  assert.ok(await gone(s.pid), 'the server child is still running');
});

test('run gives the program its input, and a run without input still works', { timeout: 60000 }, async () => {
  const { code, state } = await runDriver('run').done;
  assert.equal(code, 0);
  const s = readState(state);
  assert.equal(s.withInput, 'hello there');
  assert.equal(s.withoutInput, '');
});

test('a long JSON reply with letters of more than one byte is read back equal', { timeout: 60000 }, async () => {
  const { code, state } = await runDriver('big').done;
  assert.equal(code, 0);
  assert.equal(readState(state).big, true);
});

test('output of exactly 16 MB is read whole', { timeout: 60000 }, async () => {
  const { code, state } = await runDriver('edge').done;
  assert.equal(code, 0);
  assert.equal(readState(state).length, 16 * 1024 * 1024);
});

test('output of more than 16 MB is refused with a plain error', { timeout: 60000 }, async () => {
  const { code, state } = await runDriver('huge').done;
  assert.equal(code, 0);
  const s = readState(state);
  assert.equal(s.length, undefined);
  assert.match(s.error, /more than 16 MB/);
});

test('a thrown error prints crashed with why, exits 1 and leaves no server', { timeout: 60000 }, async () => {
  const { code, events, state } = await runDriver('fail').done;
  assert.equal(code, 1);
  const last = events.at(-1);
  assert.equal(last.type, 'crashed');
  assert.match(last.why, /the server broke/);
  assert.ok(!events.some((e) => e.type === 'finished'));
  assert.ok(await gone(readState(state).pid), 'the server child is still running');
});

test('the server is gone after SIGTERM (stdin closing on Windows)', { timeout: 60000 }, async () => {
  const run = runDriver('wait here', (text, child) => {
    if (process.platform === 'win32') child.stdin.end();
    else child.kill('SIGTERM');
  });
  const { code, events, state } = await run.done;
  assert.ok(!events.some((e) => e.type === 'finished'));
  assert.notEqual(code, 0);
  assert.ok(await gone(readState(state).pid), 'the server child is still running');
});
