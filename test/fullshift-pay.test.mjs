import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const bin = resolve('bin', 'fullshift.mjs');
const job = resolve('test', 'sample-job');
const KEY = 'sk-ant-api03-' + 'k'.repeat(30);
const TOKEN = 'sk-ant-oat01-' + 'p'.repeat(30);

function run(extraArgs, secrets) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name === 'ANTHROPIC_API_KEY' || name.startsWith('CLAUDE_CODE_')) continue;
    env[name] = value;
  }
  Object.assign(env, secrets);
  const r = spawnSync(process.execPath, [bin, 'run', job, ...extraArgs], { env, encoding: 'utf8', timeout: 60000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.ok(!out.includes(KEY), 'the key was printed');
  assert.ok(!out.includes(TOKEN), 'the plan token was printed');
  return { status: r.status, out };
}

const both = { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN };

test('a key and a plan token with no --pay ask for --pay key or --pay plan', () => {
  const r = run(['--connector', 'claude-code'], both);
  assert.equal(r.status, 2);
  assert.match(r.out, /--pay key/);
  assert.match(r.out, /--pay plan/);
});

test('--pay plan with a key-only connector is refused and names the connector', () => {
  const r = run(['--connector', 'pi', '--pay', 'plan'], both);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /pi/);
  assert.match(r.out, /unchanged Claude Code/);
});

test('a plan token with no key is refused because the reviewer is paid by the key', () => {
  const r = run(['--connector', 'claude-code', '--pay', 'plan'], { CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /reviewer/i);
  assert.match(r.out, /ANTHROPIC_API_KEY/);
});

test('a --pay value other than key or plan is a usage error', () => {
  const r = run(['--connector', 'claude-code', '--pay', 'gold'], both);
  assert.equal(r.status, 2);
  assert.match(r.out, /--pay/);
});
