// The second half of the guide: progress, Ctrl+C, the end with the round file and the page.
// Only made-up functions: no real runOnce, no Docker, no model, no real key or token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { guide } from '../runner/guide.mjs';

const KEY = 'sk-ant-api03-' + 'k'.repeat(30);
const TOKEN = 'sk-ant-oat01-' + 't'.repeat(30);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function scratch() {
  const base = join(process.cwd(), '.board-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, 'guide-run-'));
}

const RECORD = {
  tool: 'claude-code', job: 'example-twice', kind: 'feature', size: 'S', n: 1, finished: true,
  why: 'all four points passed', modelUsd: 0.12, minutes: 3, asks: 0, model: 'claude-sonnet-5-6',
  paidBy: 'plan', needsPerson: false, end: '2026-01-01T00:00:00Z', version: '1.0.0',
};

// Defaults on a plan: tool, job, pay, model, money, start; then the Enter at the end.
async function setup({ run, openPage, env = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, answers, now, everyMs } = {}) {
  const outDir = await scratch();
  const said = [];
  const asked = [];
  const calls = [];
  const queue = [...(answers ?? ['', '', '', '', '', 'yes'])];
  let interrupt;
  const options = {
    ask: async (text) => { asked.push(text); return queue.length ? queue.shift() : ''; },
    askHidden: async () => KEY,
    say: (text) => { said.push(String(text)); },
    docker: { state: async () => ({ installed: true, running: true, version: '28.1.0' }) },
    runOnce: async (o) => {
      calls.push(o);
      if (run) return run(o);
      return { record: { ...RECORD }, records: [] };
    },
    openPage: openPage ?? (async () => true),
    env,
    now: now ?? (() => 0),
    nodeVersion: '22.3.0',
    outDir,
    interrupts: (handler) => { interrupt = handler; },
    ...(everyMs ? { everyMs } : {}),
  };
  return { options, said, asked, calls, outDir, interrupt: () => interrupt() };
}

test('while the run goes, a line shows the minutes and the dollars so far, or the minutes only', async () => {
  let clock = 0;
  const t = await setup({
    everyMs: 10,
    now: () => clock,
    run: async (o) => {
      clock = 3 * 60000 + 5000;
      await sleep(60);
      o.onProgress?.({ usd: 0.42 });
      await sleep(60);
      return { record: { ...RECORD }, records: [] };
    },
  });
  await guide(t.options);
  const lines = t.said.filter((l) => /3 minutes/.test(l));
  assert.ok(lines.length >= 2, 'lines with the minutes came');
  assert.ok(lines.some((l) => !/\$/.test(l)), 'minutes only before the meter gave dollars');
  assert.ok(lines.some((l) => /\$0\.42/.test(l)), 'dollars once the meter gave them');
});

test('the minutes count from the start of the run, not from the clock itself', async () => {
  let clock = 500 * 60000;
  const t = await setup({
    everyMs: 10,
    now: () => clock,
    run: async () => {
      clock += 2 * 60000 + 1000;
      await sleep(60);
      return { record: { ...RECORD }, records: [] };
    },
  });
  await guide(t.options);
  const lines = t.said.filter((l) => /Still running/.test(l));
  assert.ok(lines.length >= 1);
  assert.ok(lines.every((l) => /\b2 minutes/.test(l)), lines.join('|'));
});

test('a plan run gets the plan token, a key run gets no plan token', async () => {
  const plan = await setup();
  await guide(plan.options);
  assert.equal(plan.calls[0].planToken, TOKEN);
  const key = await setup({ env: {}, answers: ['', '', 'key', '', '', 'yes'] });
  await guide(key.options);
  assert.equal(key.calls[0].pay, 'key');
  assert.ok(!('planToken' in key.calls[0]));
});

test('Ctrl+C stops the run, says so, ends with 130 and opens no page', async () => {
  let opened = 0;
  let aborted = false;
  const t = await setup({
    openPage: async () => { opened += 1; return true; },
    run: (o) => new Promise((resolve) => {
      o.signal.addEventListener('abort', () => {
        aborted = true;
        resolve({ record: { ...RECORD, finished: false }, records: [] });
      });
      setTimeout(() => t.interrupt(), 20);
    }),
  });
  const code = await guide(t.options);
  assert.equal(aborted, true);
  assert.equal(code, 130);
  assert.equal(opened, 0);
  assert.match(t.said.join('\n'), /stopping/i);
  assert.match(t.said.join('\n'), /container/i);
});

test('at the end the round file is one early, not verified home run and the page answers with it, then closes after Enter', async () => {
  let url;
  let served;
  let entersAsked = 0;
  const t = await setup({
    openPage: async (u) => {
      url = u;
      served = await (await fetch(new URL('data/round.json', u))).json();
      return true;
    },
  });
  const ask = t.options.ask;
  t.options.ask = async (text) => {
    if (/press enter/i.test(text)) {
      entersAsked += 1;
      await fetch(url).then((r) => assert.equal(r.status, 200));
    }
    return ask(text);
  };
  const code = await guide(t.options);
  assert.equal(code, 0);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+/);
  const file = JSON.parse(await readFile(join(t.outDir, 'home-round.json'), 'utf8'));
  assert.equal(file.runs.length, 1);
  assert.equal(file.early, true);
  assert.equal(file.verified, false);
  assert.equal(file.example, false);
  assert.deepEqual(served, file);
  assert.equal(entersAsked, 1);
  await assert.rejects(fetch(url), 'the server is closed after Enter');
  assert.match(t.said.join('\n'), /sent later/i);
  assert.match(t.said.join('\n'), /result was not sent to anyone/i);
});

test('when no browser opens, the address is said', async () => {
  let url;
  const t = await setup({ openPage: async (u) => { url = u; return false; } });
  await guide(t.options);
  assert.ok(url && t.said.join('\n').includes(url));
});

test('a plan run with no API key gives the run no key and says nobody reviewed it', async () => {
  const t = await setup({
    run: async () => ({
      record: { ...RECORD, finished: false, needsPerson: true },
      records: [],
    }),
  });
  await guide(t.options);
  assert.equal(t.calls.length, 1);
  assert.ok(!t.calls[0].key, 'no key given to the run');
  assert.match(t.said.join('\n'), /nobody (will have )?reviewed|nobody will review/i);
  assert.match(t.said.join('\n'), /not counted as finished/i);
});

test('the typed key is in no line said and no file written', async () => {
  const t = await setup({
    env: {},
    answers: ['', '', 'key', '', '', 'yes'],
  });
  await guide(t.options);
  assert.equal(t.calls[0].key, KEY);
  assert.ok(!t.said.join('\n').includes(KEY));
  for (const name of await readdir(t.outDir)) {
    assert.ok(!(await readFile(join(t.outDir, name), 'utf8')).includes(KEY), name);
  }
});
