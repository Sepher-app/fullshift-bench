// Dollars in the guide always have two decimals. Only made-up functions: no terminal, no Docker, no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { guide } from '../runner/guide.mjs';

const TOKEN = 'sk-ant-oat01-' + 't'.repeat(30);
const SHORT_HALF = /\$0\.5(?!\d)/;

async function setup(answers) {
  const base = join(process.cwd(), '.board-scratch');
  await mkdir(base, { recursive: true });
  const outDir = await mkdtemp(join(base, 'money-'));
  const said = [];
  const asked = [];
  const queue = [...answers];
  const options = {
    ask: async (text) => { asked.push(text); return queue.length ? queue.shift() : ''; },
    askHidden: async () => '',
    say: (text) => { said.push(String(text)); },
    docker: { state: async () => ({ installed: true, running: true, version: '28.1.0' }) },
    runOnce: async () => ({ record: { end: '2026-01-01T00:00:00Z', needsPerson: false }, records: [] }),
    openPage: async () => true,
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    now: () => 0,
    nodeVersion: '22.3.0',
    outDir,
    interrupts: () => () => {},
  };
  return { options, said, asked };
}

test('answering the money question with .5 shows $0.50 and never $0.5 in any line said or asked', async () => {
  // tool, job, pay, model, money, start
  const t = await setup(['', '', '', '', '.5', 'yes']);
  assert.equal(await guide(t.options), 0);
  const all = [...t.said, ...t.asked];
  assert.ok(t.said.some((l) => l.includes('Most the tool may use: $0.50')), t.said.join('\n'));
  for (const line of all) assert.ok(!SHORT_HALF.test(line), line);
});

test('the default money in brackets shows two decimals', async () => {
  const t = await setup(['', '', '', '', '', 'yes']);
  await guide(t.options);
  assert.ok(t.asked.some((q) => q.includes('[$5.00]')), t.asked.join('\n'));
  assert.ok(t.said.some((l) => l.includes('Most the tool may use: $5.00')), t.said.join('\n'));
});

test('the stop line names who pays: the plan or the API key', async () => {
  const plan = await setup(['', '', 'plan', '', '', 'yes']);
  await guide(plan.options);
  assert.ok(plan.said.some((l) => l.includes('Most the tool may use: $5.00, paid by your Claude plan.')), plan.said.join('\n'));
  const key = await setup(['', '', 'key', '', '', 'yes']);
  key.options.env = { ANTHROPIC_API_KEY: 'sk-ant-api03-' + 'k'.repeat(30) };
  await guide(key.options);
  assert.ok(key.said.some((l) => l.includes('Most the tool may use: $5.00, paid by your API key.')), key.said.join('\n'));
});

test('the refusal of a money answer above the stop shows two decimals', async () => {
  // tool, job, pay, model, money too high, money again, start
  const t = await setup(['', '', '', '', '6', '5', 'yes']);
  assert.equal(await guide(t.options), 0);
  const out = t.said.join('\n');
  assert.ok(out.includes('above the stop of $5.00 for a job of this size. Type $5.00 or less.'), out);
  for (const line of [...t.said, ...t.asked]) assert.ok(!SHORT_HALF.test(line), line);
});
