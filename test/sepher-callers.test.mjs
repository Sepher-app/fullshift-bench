// Sepher in the home command and the round: the key is read, passed to Sepher's runs alone,
// refused in one line when missing or of another shape, and kept out of everything written.
// Only stand-ins and a made-up key: no network, no Docker, no real key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { guide } from '../runner/guide.mjs';
import { readRound } from '../runner/round.mjs';
import { runRound } from '../runner/run-round.mjs';

const SEPHER_KEY = 'bk_' + 'ab12cd34'.repeat(8);
const API_KEY = 'sk-ant-api03-' + 'k'.repeat(30);
const BAD_KEY = 'not-a-bk-key-' + 'z'.repeat(20);

function scratch(name) {
  const base = resolve('.board-scratch');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `${name}-`));
}

const RECORD = {
  tool: 'sepher', job: 'example-twice', kind: 'feature', size: 'S', n: 1, finished: true,
  why: 'all four points passed', modelUsd: 0, minutes: 3, asks: 0, model: 'claude-sonnet-5-6',
  paidBy: 'key', needsPerson: false, end: '2026-01-01T00:00:00Z', version: '1.0.0',
};

function guideSetup(env) {
  const said = [];
  const calls = [];
  const options = {
    ask: async (text) => {
      if (/Which tool/.test(text)) return 'sepher';
      if (/^Start\?/.test(text)) return 'yes';
      return '';
    },
    askHidden: async () => API_KEY,
    say: (text) => { said.push(String(text)); },
    docker: { state: async () => ({ installed: true, running: true, version: '28.1.0' }) },
    runOnce: async (o) => {
      calls.push(o);
      return { record: { ...RECORD }, records: [] };
    },
    openPage: async () => true,
    env,
    nodeVersion: '22.3.0',
    outDir: scratch('callers-guide'),
    interrupts: () => {},
  };
  return { options, said, calls };
}

test('the guide lists Sepher by name and starts its run with the key given as productKey', async () => {
  const t = guideSetup({ ANTHROPIC_API_KEY: API_KEY, SEPHER_KEY });
  await guide(t.options);
  assert.ok(t.said.some((l) => /^\s*\d+\.\s+Sepher\b/.test(l)), `Sepher is not in the list: ${t.said.join('|')}`);
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0].productKey, SEPHER_KEY);
  assert.ok(!t.said.join('\n').includes(SEPHER_KEY), 'the key was said');
});

test('the guide refuses Sepher without a good key in one line, before anything is built', async () => {
  for (const env of [{ ANTHROPIC_API_KEY: API_KEY }, { ANTHROPIC_API_KEY: API_KEY, SEPHER_KEY: BAD_KEY }]) {
    const t = guideSetup(env);
    const code = await guide(t.options);
    assert.notEqual(code, 0);
    assert.equal(t.calls.length, 0, 'a run was started');
    const lines = t.said.filter((l) => /SEPHER_KEY/.test(l));
    assert.equal(lines.length, 1, t.said.join('|'));
    assert.ok(!t.said.join('\n').includes(BAD_KEY), 'the wrong key was said');
  }
});

test('the run command refuses Sepher without SEPHER_KEY, or with a key of another shape, in one line', () => {
  for (const value of [undefined, BAD_KEY]) {
    const env = { ...process.env, ANTHROPIC_API_KEY: API_KEY };
    delete env.SEPHER_KEY;
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    if (value) env.SEPHER_KEY = value;
    const r = spawnSync(process.execPath, ['bin/fullshift.mjs', 'run', 'test/sample-job', '--connector', 'sepher', '--out', scratch('callers-cli')], {
      env, encoding: 'utf8', timeout: 50000,
    });
    assert.notEqual(r.status, 0);
    const out = `${r.stdout}${r.stderr}`;
    const lines = out.split('\n').filter((l) => l.trim());
    assert.equal(lines.length, 1, out);
    assert.match(lines[0], /SEPHER_KEY/);
    if (value) assert.ok(!out.includes(value), 'the value was printed');
  }
});

test('a round gives the key to the Sepher runs alone and writes it nowhere', async () => {
  const dir = scratch('callers-round');
  const file = join(dir, 'rt.json');
  writeFileSync(file, JSON.stringify({
    name: 'rt', model: 'claude-opus-5-6', jobs: [resolve('test', 'sample-job')], tools: ['sepher', 'claude-code'], tries: 1, limitUsd: 100000,
  }));
  const outDir = join(dir, 'out');
  mkdirSync(outDir);
  const seen = [];
  await runRound({
    round: readRound(file),
    key: API_KEY,
    productKeys: { SEPHER_KEY },
    outDir,
    workDir: dir,
    images: { tool: 'x', gate: 'y' },
    reviewer: async () => ({}),
    docker: {},
    standIn: true,
    runOne: async (o) => {
      seen.push({ tool: o.connector.replace(/^.*[\\/]/, '').replace(/\.mjs$/, ''), productKey: o.productKey });
      return { records: [] };
    },
  });
  assert.ok(seen.length >= 2, JSON.stringify(seen));
  for (const s of seen) {
    if (s.tool === 'sepher') assert.equal(s.productKey, SEPHER_KEY);
    else assert.equal(s.productKey, undefined, `${s.tool} got a product key`);
  }
  assert.ok(seen.some((s) => s.tool === 'sepher') && seen.some((s) => s.tool === 'claude-code'));
  for (const f of readdirSync(outDir)) {
    assert.ok(!readFileSync(join(outDir, f), 'utf8').includes(SEPHER_KEY), `${f} holds the key`);
  }
  rmSync(dir, { recursive: true, force: true });
});

test('a real round with a Sepher run and no good key is refused in one line before the first run', async () => {
  const dir = scratch('callers-round-refuse');
  const file = join(dir, 'rt.json');
  writeFileSync(file, JSON.stringify({
    name: 'rt', model: 'claude-opus-5-6', jobs: [resolve('test', 'sample-job')], tools: ['sepher'], tries: 1, limitUsd: 100000,
  }));
  let started = 0;
  await assert.rejects(
    runRound({
      round: readRound(file), key: API_KEY, productKeys: { SEPHER_KEY: BAD_KEY }, outDir: dir, workDir: dir,
      images: { tool: 'x', gate: 'y' }, reviewer: async () => ({}), docker: {},
      runOne: async () => { started += 1; return { records: [] }; },
    }),
    (e) => /SEPHER_KEY/.test(e.message) && !e.message.includes(BAD_KEY) && !e.message.trim().includes('\n'),
  );
  assert.equal(started, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('round.yml gives secrets.SEPHER_KEY only to the run job\'s run step', () => {
  const text = readFileSync('.github/workflows/round.yml', 'utf8');
  const lines = text.split('\n');
  const hits = lines.map((l, i) => [l, i]).filter(([l]) => /secrets\.SEPHER_KEY/.test(l) && !/^\s*#/.test(l));
  assert.equal(hits.length, 1, 'secrets.SEPHER_KEY must appear exactly once');
  const at = hits[0][1];
  const runJob = lines.findIndex((l) => /^  run:\s*$/.test(l));
  const nextJob = lines.findIndex((l, i) => i > runJob && /^  [a-z-]+:\s*$/.test(l));
  assert.ok(at > runJob && at < nextJob, 'not inside the run job');
  assert.match(hits[0][0], /SEPHER_KEY:\s*\$\{\{\s*inputs\.really == 'run' && secrets\.SEPHER_KEY \|\| ''\s*\}\}/);
  const after = lines.slice(at + 1, nextJob);
  assert.ok(after.some((l) => /run: node tools\/run-round\.mjs/.test(l)), 'not in the step that runs the round');
  const header = lines.slice(0, lines.findIndex((l) => /^jobs:/.test(l))).join('\n');
  assert.match(header, /SEPHER_KEY/);
});
