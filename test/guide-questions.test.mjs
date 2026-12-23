// The first half of the guide: checks, questions with defaults, secrets in memory, the start question.
// Only made-up functions: no terminal, no Docker, no model, no real key or token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { guide, listenForInterrupt } from '../runner/guide.mjs';
import { homeRound } from '../runner/results-page.mjs';
import { readJob } from '../runner/job.mjs';
import { reviewerMaxUsd } from '../runner/round.mjs';

const KEY = 'sk-ant-api03-' + 'k'.repeat(30);
const TOKEN = 'sk-ant-oat01-' + 't'.repeat(30);

async function scratch() {
  const base = join(process.cwd(), '.board-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, 'guide-'));
}

// Answers are given in the order the questions come; an empty answer once they are used up.
async function setup({ answers = [], hidden = [], env = {}, nodeVersion = '22.3.0', docker, run } = {}) {
  const outDir = await scratch();
  const said = [];
  const asked = [];
  const askedHidden = [];
  const calls = [];
  const queue = [...answers];
  const hiddenQueue = [...hidden];
  const options = {
    ask: async (text) => { asked.push(text); return queue.length ? queue.shift() : ''; },
    askHidden: async (text) => { askedHidden.push(text); return hiddenQueue.length ? hiddenQueue.shift() : ''; },
    say: (text) => { said.push(String(text)); },
    docker: { state: async () => docker ?? { installed: true, running: true, version: '28.1.0' } },
    runOnce: async (runOptions) => {
      calls.push(runOptions);
      if (run) return run(runOptions);
      return { record: { end: '2026-01-01T00:00:00Z', needsPerson: false }, records: [] };
    },
    openPage: async () => true,
    env,
    now: () => 0,
    nodeVersion,
    outDir,
  };
  return { options, said, asked, askedHidden, calls, outDir };
}

const text = (lines) => lines.join('\n');

test('a missing Node or Docker, a stopped Docker and Docker 27 each stop with a plain line and a page, before any question', async () => {
  const cases = [
    { name: 'node', args: { nodeVersion: '20.11.0' }, words: /node/i, page: 'https://nodejs.org/en/download' },
    { name: 'no docker', args: { docker: { installed: false, running: false, version: null } }, words: /docker/i,
      page: 'https://docs.docker.com/desktop/setup/install/windows-install/' },
    { name: 'docker off', args: { docker: { installed: true, running: false, version: null } }, words: /not running|start docker|running/i,
      page: 'https://docs.docker.com/engine/install/' },
    { name: 'docker 27', args: { docker: { installed: true, running: true, version: '27.5.1' } }, words: /28/,
      page: 'https://docs.docker.com/desktop/setup/install/mac-install/' },
  ];
  for (const c of cases) {
    const t = await setup(c.args);
    const code = await guide(t.options);
    const out = text(t.said);
    assert.equal(code, 1, c.name);
    assert.match(out, c.words, c.name);
    assert.ok(out.includes(c.page), `${c.name} names ${c.page}`);
    assert.equal(t.asked.length + t.askedHidden.length, 0, `${c.name} asks nothing`);
    assert.equal(t.calls.length, 0, `${c.name} starts nothing`);
  }
});

test('empty answers take the defaults and they reach the run', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  const code = await guide(t.options);
  assert.equal(code, 0);
  assert.equal(t.calls.length, 1);
  const o = t.calls[0];
  assert.match(o.connector, /claude-code\.mjs$/);
  assert.match(JSON.stringify(o.job), /example-twice/);
  assert.equal(o.pay, 'plan');
  assert.equal(o.model, 'claude-sonnet-5-6');
  assert.equal(o.moneyStopUsd, 5);
  assert.equal(o.planToken, TOKEN);
  assert.equal(o.outDir, t.outDir);
  assert.ok(o.signal && typeof o.signal.aborted === 'boolean');
  assert.ok(t.asked.some((q) => q.includes('[claude-sonnet-5-6]')), 'the default model is shown in brackets');
  assert.ok(t.asked.some((q) => q.includes('[5]') || q.includes('[$5]')), 'the default money is shown in brackets');
});

test('an unusable tool, model or money answer is asked again', async () => {
  // tool, tool again, job, pay, model, model again, spend, spend again, spend again, start
  const t = await setup({
    answers: ['no-such-tool', '', '', '', 'gpt-nothing', '', '100', '0', '3', 'y'],
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  });
  const code = await guide(t.options);
  assert.equal(code, 0);
  assert.equal(t.calls.length, 1);
  assert.match(t.calls[0].connector, /claude-code\.mjs$/);
  assert.equal(t.calls[0].model, 'claude-sonnet-5-6');
  assert.equal(t.calls[0].moneyStopUsd, 3);
  assert.equal(t.asked.filter((a) => !/press enter/i.test(a)).length, 10);
});

test('the tool list is numbered from 1 and says which tools can run on a plan', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'no'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  await guide(t.options);
  assert.ok(t.said.some((l) => /^\s*1\. Claude Code \(can run on a Claude plan\)$/.test(l)), text(t.said));
  assert.ok(t.said.some((l) => /^\s*2\. .*\(needs an API key\)$/.test(l)) || t.said.some((l) => /^\s*2\. .*\(can run on a Claude plan\)$/.test(l)));
  assert.ok(!t.said.some((l) => /^\s*0\. /.test(l)), 'no entry is numbered 0');
});

test('a tool that cannot run on a plan is paid by key with no pay question', async () => {
  const t = await setup({ answers: ['pi', '', '', '', 'yes'], env: { ANTHROPIC_API_KEY: KEY } });
  const code = await guide(t.options);
  assert.equal(code, 0);
  assert.equal(t.asked.filter((a) => !/press enter/i.test(a)).length, 5, 'tool, job, model, money, start only');
  assert.equal(t.calls[0].pay, 'key');
  assert.equal(t.calls[0].key, KEY);
  assert.match(t.calls[0].connector, /pi\.mjs$/);
});

test('a typed key reaches the run and is shown nowhere or written anywhere', async () => {
  const t = await setup({ answers: ['pi', '', '', '', 'yes'], hidden: ['', KEY] });
  await guide(t.options);
  assert.equal(t.askedHidden.length, 2, 'an empty answer is asked again');
  assert.equal(t.calls[0].key, KEY);
  assert.ok(!text(t.said).includes(KEY));
  assert.ok(!t.asked.some((q) => q.includes(KEY)));
  for (const name of await readdir(t.outDir, { recursive: true })) {
    try {
      assert.ok(!(await readFile(join(t.outDir, name), 'utf8')).includes(KEY), name);
    } catch (e) {
      if (e.code !== 'EISDIR') throw e;
    }
  }
});

test('a missing plan token is asked after saying that claude setup-token makes one', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], hidden: [TOKEN] });
  await guide(t.options);
  assert.match(text(t.said) + text(t.askedHidden), /claude setup-token/);
  assert.equal(t.calls[0].planToken, TOKEN);
  assert.ok(!text(t.said).includes(TOKEN));
});

test('before starting it shows every item and starts only after yes', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  await guide(t.options);
  const out = text(t.said);
  for (const [name, re] of [
    ['tool', /claude code/i],
    ['job', /example-twice/],
    ['model', /claude-sonnet-5-6/],
    ['pays', /plan/i],
    ['most it can cost', /\$\s?5\b/],
    ['time limit', /1 hour|1h|one hour/i],
    ['where it goes', new RegExp(t.outDir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))],
    ['own files', /never[^.]*your files|your files[^.]*never/i],
    ['sent only to', /model maker[^.]*package servers|package servers[^.]*model maker/i],
  ]) assert.match(out, re, name);
  assert.ok(t.asked.find((a) => /^start/i.test(a)).includes('[no]'));
});

test('an empty answer or no at the start question never starts the run', async () => {
  for (const last of ['', 'no', 'maybe']) {
    const t = await setup({ answers: ['', '', '', '', '', last], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
    assert.equal(await guide(t.options), 0, last);
    assert.equal(t.calls.length, 0, last);
  }
});

// A made-up readline that gives only the event SIGINT, as a terminal in raw mode does.
function fakeTerminal() {
  const readline = new EventEmitter();
  const proc = new EventEmitter();
  return { readline, proc, interrupts: listenForInterrupt({ readline, proc }) };
}
const hang = () => new Promise(() => {});

test('Ctrl+C at a question, heard only as the readline event SIGINT, ends the guide with 130 and starts nothing', async () => {
  const t = await setup({ answers: [''], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  const term = fakeTerminal();
  let count = 0;
  const first = t.options.ask;
  t.options.ask = (q) => (++count === 3 ? (setTimeout(() => term.readline.emit('SIGINT'), 10), hang()) : first(q));
  t.options.interrupts = term.interrupts;
  assert.equal(await guide(t.options), 130);
  assert.equal(t.calls.length, 0);
  assert.match(text(t.said), /stopped/i);
  assert.equal(term.readline.listenerCount('SIGINT') + term.proc.listenerCount('SIGINT'), 0, 'it stops listening');
});

test('Ctrl+C during the run aborts once and the guide waits until the run has taken everything away', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  const term = fakeTerminal();
  t.options.interrupts = term.interrupts;
  let aborts = 0;
  let cleaned = false;
  t.options.runOnce = (o) => new Promise((resolve) => {
    o.signal.addEventListener('abort', () => {
      aborts += 1;
      setTimeout(() => { cleaned = true; resolve({ record: { finished: false }, records: [] }); }, 30);
    });
    setTimeout(() => { term.readline.emit('SIGINT'); term.proc.emit('SIGINT'); term.readline.emit('SIGINT'); }, 10);
  });
  assert.equal(await guide(t.options), 130);
  assert.equal(aborts, 1);
  assert.equal(cleaned, true, 'it did not return before the run was over');
});

test('a run that rejects because Ctrl+C stopped it ends the guide with 130, not as a failure', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  const term = fakeTerminal();
  t.options.interrupts = term.interrupts;
  t.options.runOnce = (o) => new Promise((_, reject) => {
    o.signal.addEventListener('abort', () => reject(new Error('aborted')));
    setTimeout(() => term.readline.emit('SIGINT'), 10);
  });
  assert.equal(await guide(t.options), 130);
  assert.match(text(t.said), /was stopped/i);
  assert.ok(!/run failed/i.test(text(t.said)));
});

test('Ctrl+C at the closed page ends with 130 and closes the page', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  const term = fakeTerminal();
  t.options.interrupts = term.interrupts;
  let url;
  t.options.openPage = async (u) => { url = u; return true; };
  const first = t.options.ask;
  t.options.ask = (q) => (/press enter/i.test(q) ? (setTimeout(() => term.readline.emit('SIGINT'), 10), hang()) : first(q));
  assert.equal(await guide(t.options), 130);
  await assert.rejects(fetch(url), 'the page is closed');
  assert.match(text(t.said), /not sent to anyone/i);
});

test('a run that fails is one plain line, with no stack and no key or token in it', async () => {
  const t = await setup({
    answers: ['pi', '', '', '', 'yes'],
    env: { ANTHROPIC_API_KEY: KEY },
    run: async () => { throw new Error(`The box broke with ${KEY} inside\n    at somewhere (file.mjs:1:1)`); },
  });
  assert.equal(await guide(t.options), 1);
  const out = text(t.said);
  assert.ok(!out.includes(KEY));
  assert.ok(!/\n\s+at /.test(out) && !/file\.mjs/.test(out));
  assert.equal(t.said.filter((l) => /box broke/.test(l)).length, 1);
  assert.match(out, /not sent to anyone/i);
});

test('the summary says apart what the tool, the reviewer and the key can cost, and that the tool can go over its stop', async () => {
  const job = readJob(join(process.cwd(), 'jobs', 'example-twice'));
  const review = reviewerMaxUsd({ reviewModel: 'claude-opus-5-6' }, job);
  const both = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: KEY };
  const cases = [
    { env: both, answers: ['', '', '', '', '', 'no', 'yes'], key: false },
    { env: both, answers: ['', '', '', '', '', 'yes', 'yes'], key: true, sum: review },
    { env: { ANTHROPIC_API_KEY: KEY }, answers: ['pi', '', '', '', 'yes'], key: true, sum: 5 + review },
  ];
  for (const c of cases) {
    const t = await setup({ answers: c.answers, env: c.env });
    await guide(t.options);
    const out = text(t.said);
    assert.match(out, /a little over/i);
    assert.match(out, /Most the tool may use: \$5\b/);
    if (c.key) {
      assert.ok(out.includes(`Most the reviewer may use: $${review.toFixed(2)}, with the model claude-opus-5-6`), out);
      assert.ok(out.includes(`The most that can go on your API key: $${c.sum.toFixed(2)}`), out);
    } else {
      assert.ok(!/most the reviewer may use/i.test(out));
      assert.match(out, /nobody will review/i);
    }
  }
});

test('a key found in the environment is given to the reviewer only after a yes, default no', async () => {
  for (const [last, gets] of [['', false], ['no', false], ['yes', true]]) {
    const t = await setup({ answers: ['', '', '', '', '', last, 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: KEY } });
    await guide(t.options);
    assert.equal(t.calls.length, 1, last);
    assert.equal(t.calls[0].key, gets ? KEY : undefined, `answer "${last}"`);
    assert.ok(t.asked.find((q) => /may the reviewer use/i.test(q)).includes('[no]'));
  }
  // a key chosen as what pays is not asked about
  const t = await setup({ answers: ['pi', '', '', '', 'yes'], env: { ANTHROPIC_API_KEY: KEY } });
  await guide(t.options);
  assert.ok(!t.asked.some((q) => /may the reviewer use/i.test(q)));
});

test('input that ends stops the guide in plain words and starts nothing; an empty secret is asked three times at most', async () => {
  for (const [name, mutate] of [
    ['a question', (o) => { o.ask = async () => undefined; }],
    ['a hidden question', (o) => { o.askHidden = async () => undefined; }],
  ]) {
    const t = await setup({ answers: ['pi', '', '', ''] });
    mutate(t.options);
    const code = await guide(t.options);
    assert.equal(code, 1, name);
    assert.equal(t.calls.length, 0, name);
    assert.match(text(t.said), /input ended/i, name);
    assert.ok(!/undefined/.test(text(t.said)), name);
  }
  const t = await setup({ answers: ['pi', '', '', ''] });
  await guide(t.options);
  assert.equal(t.askedHidden.length, 3, 'an empty secret is asked three times and then given up');
  assert.equal(t.calls.length, 0);
});

test('the summary names what is reached to build the box, and the end never says that nothing was sent', async () => {
  const t = await setup({ answers: ['', '', '', '', '', 'yes'], env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
  await guide(t.options);
  const out = text(t.said);
  assert.match(out, /Docker, npm, Debian and the download pages of the tools/);
  assert.match(out, /result was not sent to anyone/i);
  assert.ok(!/nothing was sent/i.test(out));
});

test('the round file of a home run counts the money of the reviewer too when the record holds it', async () => {
  assert.equal(homeRound({ record: { tool: 'x', modelUsd: 0.5, reviewerUsd: 0.25 }, exampleJob: true }).spentUsd, 0.75);
  assert.equal(homeRound({ record: { tool: 'x', modelUsd: 0.5 }, exampleJob: true }).spentUsd, 0.5);
});
