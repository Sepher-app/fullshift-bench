// The Sepher driver started by node, with the stand-in sepher first in PATH. No network, no real key.
// The key is made here: 'bk_' and 64 hex characters.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const driver = path.join(repoRoot, 'runner', 'drivers', 'sepher.mjs');
const script = path.join(here, 'stand-ins', 'sepher.mjs');
const work = path.join(here, '.work', `sepher-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';
const KEY = 'bk_' + 'a1b2c3d4'.repeat(8);
const METER = 'http://meter.test:4321';
const TOKEN = 'made-up-oauth-token';

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'sepher.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 'sepher');
    fs.writeFileSync(file, `#!/usr/bin/env node\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(file, 0o755);
  }
});
// Every run has ended (each test waits for the driver's close and for its engine to be gone) before the folder goes;
// on Windows a program still in the folder holds it, so the removal tries again.
after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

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
  const userData = path.join(dir, 'home', 'sepher-data');
  fs.mkdirSync(job, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.dirname(userData), { recursive: true });
  return { job, state, userData };
}
const calls = (state) => {
  const f = path.join(state, 'calls.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const sepherCalls = (state) => calls(state).filter((c) => c.type === 'call');

// Starts the driver; every question is answered with 'blue'. withKey false leaves SEPHER_KEY out.
function runDriver({ scene = 'finish', withKey = true } = {}) {
  const { job, state, userData } = folders();
  const env = {
    PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
    SEPHER_STATE: state,
    SEPHER_SCENE: scene,
    BOARD_USER_DATA: userData,
    ANTHROPIC_BASE_URL: METER,
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
  };
  if (withKey) env.SEPHER_KEY = KEY;
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, [driver], { cwd: job, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const events = [];
  let stdout = '';
  let stderr = '';
  let buffer = '';
  child.stdout.on('data', (d) => {
    stdout += d;
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === 'question') child.stdin.write(JSON.stringify('blue') + '\n');
    }
  });
  child.stderr.on('data', (d) => (stderr += d));
  child.stdin.write(JSON.stringify('Make the file') + '\n');
  const done = new Promise((r) => child.on('close', (code) => r({ code, events, stdout, stderr, job, state, userData })));
  const kill = setTimeout(() => child.kill('SIGKILL'), 50000);
  done.then(() => clearTimeout(kill));
  return done;
}

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('a finished Sepher goal asks its question and the merge ask, lands, and holds the key as Sepher does', { timeout: 60000 }, async () => {
  const r = await runDriver();
  assert.deepEqual(r.events, [
    { type: 'question', text: 'Which file should I change?' },
    { type: 'question', text: 'Merge the work into the branch?' },
    { type: 'finished' },
  ]);
  assert.equal(r.code, 0);
  assert.ok(fs.existsSync(path.join(r.job, 'done.txt')), 'the landed work shows in the job folder');

  const all = sepherCalls(r.state);
  const names = all.map((c) => c.args.join(' '));
  const at = (cmd) => names.findIndex((x) => x === cmd || x.startsWith(cmd + ' '));
  assert.ok(at('report off') >= 0, 'report off was called');
  assert.ok(at('engine') > at('report off'), 'report off came before engine');
  assert.ok(at('goal') > at('engine'));
  const goal = all.find((c) => c.args[0] === 'goal');
  assert.equal(goal.input.trim(), 'Make the file');
  assert.deepEqual(all.find((c) => c.args[0] === 'status').args, ['status', '--json']);
  assert.deepEqual(all.find((c) => c.args[0] === 'needs').args, ['needs', '--json']);
  const answers = all.filter((c) => c.args[0] === 'answer');
  assert.equal(answers.length, 1, 'only the plain question is answered; the merge ask is landed');
  assert.deepEqual(answers[0].args, ['answer', 'n1']);
  assert.equal(answers[0].input.trim(), 'blue');
  const lands = all.filter((c) => c.args[0] === 'land');
  assert.equal(lands.length, 1);
  assert.ok(names.indexOf('land') > names.findIndex((x) => x === 'answer n1'), 'land came after the answer');

  // the feed key: the file holds the key, readable by the user only, outside the job folder
  const engine = all.find((c) => c.args[0] === 'engine');
  assert.equal(engine.feedKey.sha256, hash(KEY));
  assert.equal(path.resolve(engine.feedKey.dir), path.resolve(r.userData));
  assert.ok(!path.resolve(engine.feedKey.dir).startsWith(path.resolve(r.job)), 'feed-key lies outside the job folder');
  if (!isWin) {
    assert.equal(engine.feedKey.mode, 0o600);
    assert.equal(engine.feedKey.folderMode, 0o700);
  }

  // the engine is driven through its own door: list, then update with the meter's address and the run's token
  const door = calls(r.state).filter((c) => c.type === 'engine');
  assert.deepEqual(door.map((c) => c.path), ['/connections.list', '/connections.update']);
  assert.ok(door.every((c) => c.authorized), 'every engine call carried the engine secret');
  assert.deepEqual(door[1].body, { id: 'conn-claude', route: 'gateway', baseUrl: METER, authToken: TOKEN });

  // children get the grants and the metered route, and never the key
  for (const c of all) {
    assert.equal(c.keyVariable, false, `${c.args.join(' ')} had SEPHER_KEY in its env`);
    assert.equal(c.keyInEnv, false, `${c.args.join(' ')} had the key in its env`);
    assert.equal(c.keyInArgs, false, `${c.args.join(' ')} had the key on its command line`);
    assert.equal(c.grants, 'goal,answer,land');
    assert.equal(c.baseUrl, METER);
    assert.equal(c.authToken, TOKEN);
    assert.equal(path.resolve(c.userData), path.resolve(r.userData));
  }
  assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), 'the key is in no line the driver printed');

  const pid = Number(fs.readFileSync(path.join(r.state, 'engine.pid'), 'utf8'));
  assert.ok(await gone(pid), 'the engine is still running');
});

test('a connections.update that fails ends the run as crashed before any goal is started', { timeout: 60000 }, async () => {
  const r = await runDriver({ scene: 'update-fails' });
  assert.equal(r.code, 1);
  assert.equal(r.events.at(-1).type, 'crashed');
  assert.match(r.events.at(-1).why, /no such connection/);
  assert.ok(!r.events.some((e) => e.type === 'finished'));
  assert.ok(!sepherCalls(r.state).some((c) => c.args[0] === 'goal'), 'no goal was started unmetered');
  assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY));
});

test('a goal that stops for good ends the run as crashed with Sepher\'s words, the key replaced', { timeout: 60000 }, async () => {
  const r = await runDriver({ scene: 'stop' });
  assert.equal(r.code, 1);
  assert.equal(r.events.at(-1).type, 'crashed');
  assert.match(r.events.at(-1).why, /Stopped for good/);
  assert.ok(!r.events.some((e) => e.type === 'finished'));
  assert.ok(!r.stdout.includes(KEY), 'the key is not in the driver\'s output');
  assert.ok(!r.stderr.includes(KEY), 'the key is not in the driver\'s error output');
});

test('a run without SEPHER_KEY ends as crashed in one plain line and starts nothing', { timeout: 60000 }, async () => {
  const r = await runDriver({ withKey: false });
  assert.equal(r.code, 1);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].type, 'crashed');
  assert.match(r.events[0].why, /SEPHER_KEY/);
  assert.ok(!r.events[0].why.includes('\n'));
  assert.deepEqual(calls(r.state), [], 'no sepher program was started');
  assert.ok(!fs.existsSync(path.join(r.userData, 'feed-key')), 'no feed-key was written');
});
