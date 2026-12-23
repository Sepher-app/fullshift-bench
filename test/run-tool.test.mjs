import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import connector from './stand-ins/pretend-connector.mjs';

// Loaded inside each run so a missing module fails each test, not the whole file.
const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `run-tool-${process.pid}`);
const isWin = process.platform === 'win32';
const LIMIT = 4000;

before(() => fs.mkdirSync(work, { recursive: true }));
after(() => fs.rmSync(work, { recursive: true, force: true }));

function baseEnv(extra = {}) {
  const env = { ...extra };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  return env;
}

let n = 0;
function folder() {
  const dir = path.join(work, `job${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function run(request, extra = {}) {
  const dir = folder();
  return runTool({ connector, folder: dir, request, limitMs: LIMIT, env: baseEnv(), ...extra }).then((r) => ({ r, dir }));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

async function waitGone(pid, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

const cases = [
  { request: 'finish', ended: 'finished', answered: 0, questions: 0 },
  { request: 'ask twice', ended: 'finished', answered: 2, questions: 2 },
  { request: 'ask forever', ended: 'too many questions', answered: 10, questions: 11 },
  { request: 'hang with child', ended: 'time limit', answered: 0, questions: 0 },
  { request: 'crash', ended: 'crashed', answered: 0, questions: 0 },
];

test('each kind of run gets the right ending, answers and questions', async () => {
  for (const c of cases) {
    const { r } = await run(c.request);
    assert.equal(r.ended, c.ended, c.request);
    assert.equal(r.answered, c.answered, c.request);
    assert.equal(r.questions.length, c.questions, c.request);
  }
});

test('a finished run leaves its file in the folder and gives the tool version and a consistent time', async () => {
  const { r, dir } = await run('finish');
  assert.ok(fs.existsSync(path.join(dir, 'done.txt')));
  assert.equal(r.version, '1.2.3');
  assert.equal(r.exitCode, 0);
  assert.match(r.outputEnd, /DONE/);
  const ms = Date.parse(r.end) - Date.parse(r.start);
  assert.ok(ms >= 0);
  assert.ok(Math.abs(r.minutes - ms / 60000) <= 0.01);
});

test('the answer text reaches the tool exactly', async () => {
  const { r } = await run('ask twice');
  assert.deepEqual(r.questions, ['question 1?', 'question 2?']);
  assert.match(r.outputEnd, /GOT Use your best judgment and continue/);
});

test('a tool that hangs with a child is ended at the time limit and the child is gone', async () => {
  const t0 = Date.now();
  const { r, dir } = await run('hang with child', { limitMs: 3000 });
  assert.equal(r.ended, 'time limit');
  assert.equal(r.exitCode, null);
  assert.ok(Date.now() - t0 < 3000 + 8000, 'took far longer than the limit');
  const pidFile = path.join(dir, 'child.pid');
  assert.ok(fs.existsSync(pidFile), 'child never started');
  assert.ok(await waitGone(Number(fs.readFileSync(pidFile, 'utf8'))), 'child still running');
});

test('time spent reading the version counts against the time limit', async () => {
  const slowVersion = {
    ...connector,
    version: {
      program: process.execPath,
      args: ['-e', 'setTimeout(() => console.log("stand-in 9.9"), 1500)'],
      read: connector.version.read,
    },
  };
  const t0 = Date.now();
  const { r } = await run('hang with child', { connector: slowVersion, limitMs: 2500 });
  assert.equal(r.version, '9.9');
  assert.equal(r.ended, 'time limit');
  assert.ok(Date.now() - t0 < 4500, 'limit was counted from after the version read');
});

test('a crashing tool ends crashed and its error message is in the output end', async () => {
  const { r } = await run('crash');
  assert.equal(r.ended, 'crashed');
  assert.equal(r.exitCode, 1);
  assert.match(r.outputEnd, /the tool broke badly/);
});

test('a variable of the runner but not in the given env does not reach the tool', async () => {
  process.env.FSBENCH_LEAK = 'leaked';
  try {
    const { r } = await run('env FSBENCH_LEAK');
    assert.match(r.outputEnd, /ENV undefined/);
  } finally {
    delete process.env.FSBENCH_LEAK;
  }
});
