import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runRound } from '../runner/run-round.mjs';
import { readRound } from '../runner/round.mjs';
import { collectRound } from '../runner/collect-round.mjs';
import { standInRound } from '../runner/stand-in.mjs';
import { scoreRound } from '../site/score.js';
import { createPretendDocker } from './helpers/pretend-docker.mjs';

const KEY = 'sk-test-' + 's'.repeat(24);
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `standin-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a stand-in round finishes the sample job and gives a round file the page draws, marked as an example, with no key in any file', { timeout: 240000 }, async () => {
  const dir = scratch();
  const outDir = join(dir, 'out');
  const workDir = join(dir, 'work');
  mkdirSync(outDir);
  mkdirSync(workDir);
  const docker = createPretendDocker();
  const round = readRound(resolve('rounds', 'stand-in.json'));
  await runRound({
    round, key: KEY, outDir, workDir, docker, images, timeLimitMs: 60000, ...standInRound(),
  });

  const file = collectRound({ round, recordsDir: outDir });
  assert.equal(file.example, true);
  assert.equal(file.runs.length, 4);
  assert.ok(file.runs.every((r) => r.finished === true), 'the stand-in did not finish the sample job');
  assert.deepEqual([...new Set(file.runs.map((r) => r.tool))].sort(), ['stand-in claude-code', 'stand-in pi']);
  assert.doesNotThrow(() => scoreRound(file.runs));

  for (const f of readdirSync(outDir, { recursive: true })) {
    try {
      assert.ok(!readFileSync(join(outDir, f), 'utf8').includes(KEY), `the key is in ${f}`);
    } catch (e) {
      if (e.code !== 'EISDIR') throw e;
    }
  }
  const runIds = readdirSync(outDir).filter((f) => !f.startsWith('round-part-') && f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
  for (const id of runIds) assert.deepEqual(docker.leftovers(id), []);
});

test('the round command with a bad --slots stops with a plain message before touching Docker, without a key', () => {
  const dir = scratch();
  const env = { ...process.env };
  delete env.FULLSHIFT_REALLY;
  delete env.ANTHROPIC_API_KEY;
  const r = spawnSync(
    process.execPath,
    [resolve('tools', 'run-round.mjs'), resolve('rounds', 'stand-in.json'), '--slots', 'banana', '--out', join(dir, 'out')],
    { env, encoding: 'utf8', timeout: 60000 },
  );
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /slots?/i);
  assert.doesNotMatch(r.stderr + r.stdout, /docker/i);
  assert.doesNotMatch(r.stderr, /\bat .*\.mjs:\d+/, 'a stack trace is not a plain message');
});
