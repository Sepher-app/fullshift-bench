import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `run-tool-turns-${process.pid}`);
const standIn = path.join(here, 'stand-ins', 'turn-program.mjs');
const isWin = process.platform === 'win32';

before(() => fs.mkdirSync(work, { recursive: true }));
after(() => fs.rmSync(work, { recursive: true, force: true }));

let n = 0;
function folder() {
  const dir = path.join(work, `job${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// first: the arguments after the stand-in's path for the first start;
// second: the same for the start that carries the answer ({ session } is filled in).
function makeConnector({ first, second, closeInput = true }) {
  let session = null;
  return {
    name: 'turns',
    packages: [],
    files: () => ({}),
    start: () => ({
      program: process.execPath,
      args: [standIn, ...first],
      input: 'the request',
      closeInput,
      env: { TURN_MARK: 'from-connector' },
      read: (line) => {
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          return null;
        }
        if (o.session) session = o.session;
        if (typeof o.question === 'string') return { question: o.question };
        return null;
      },
      restart: (answer) => ({
        program: process.execPath,
        args: [standIn, ...(second ?? ['answer']), session ?? 'none'],
        input: answer,
      }),
    }),
  };
}

async function run(options, limitMs = 60000) {
  const dir = folder();
  const env = {};
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const connector = makeConnector(options);
  const r = await runTool({ connector, folder: dir, request: 'the request', limitMs, env });
  return { r, dir };
}

const seen = (dir, mode) => JSON.parse(fs.readFileSync(path.join(dir, `turn-${mode}.json`), 'utf8'));

test('a tool that waits for its stdin to end finishes when the connector asks to close it', async () => {
  const { r, dir } = await run({ first: ['plain'] });
  assert.equal(r.ended, 'finished');
  assert.equal(seen(dir, 'plain').stdin, 'the request');
});

test('a question is answered by a second start in the same folder with the same environment', async () => {
  const { r, dir } = await run({ first: ['ask'] });
  assert.equal(r.ended, 'finished');
  assert.equal(r.answered, 1);
  assert.equal(r.questions.length, 1);
  assert.equal(r.exitCode, 0);
  const second = seen(dir, 'answer');
  assert.equal(second.stdin, 'Use your best judgment and continue');
  assert.deepEqual(second.argv, ['answer', 'sess-1']);
  assert.equal(second.mark, 'from-connector');
  assert.match(r.outputEnd, /sess-1/);
});

test('a tool that asks at every start ends as too many questions after ten answers', async () => {
  const { r } = await run({ first: ['ask'], second: ['ask'] });
  assert.equal(r.ended, 'too many questions');
  assert.equal(r.answered, 10);
  assert.equal(r.questions.length, 11);
});

test('the time limit counts across both starts, not afresh for the second', async () => {
  const t0 = Date.now();
  const { r } = await run({ first: ['ask-sleep', 'x', '2000'], second: ['hang'] }, 3000);
  const took = Date.now() - t0;
  assert.equal(r.ended, 'time limit');
  assert.equal(r.exitCode, null);
  assert.ok(took < 4600, `took ${took} ms, the limit is 3000 ms in all`);
});

test('a first start that asks and then exits 1 is not started again', async () => {
  const { r, dir } = await run({ first: ['ask-exit1'] });
  assert.equal(r.ended, 'crashed');
  assert.equal(r.exitCode, 1);
  assert.equal(fs.existsSync(path.join(dir, 'turn-answer.json')), false);
});

test('a second start that exits 1 ends the run as crashed with that exit code', async () => {
  const { r } = await run({ first: ['ask'], second: ['exit1'] });
  assert.equal(r.ended, 'crashed');
  assert.equal(r.exitCode, 1);
});
