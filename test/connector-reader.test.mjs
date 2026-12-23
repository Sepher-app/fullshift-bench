import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runTool = async (options) => (await import('../runner/run-tool.mjs')).runTool(options);
const loadClaude = async () => (await import('../runner/connectors/claude-code.mjs')).default;

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `connector-reader-${process.pid}`);
before(() => fs.mkdirSync(work, { recursive: true }));
after(() => fs.rmSync(work, { recursive: true, force: true }));

const baseEnv = () => {
  const env = { PATH: path.dirname(process.execPath) };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  return env;
};
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const result = JSON.stringify({ type: 'result' });

test('two Claude Code runs at once each keep their own last text', async () => {
  const c = await loadClaude();
  const a = c.start({ request: 'a', env: {} });
  const b = c.start({ request: 'b', env: {} });
  a.read(assistant('Which file?'));
  b.read(assistant('Done.'));
  assert.deepEqual(a.read(result), { question: 'Which file?' });
  assert.deepEqual(b.read(result), { finished: true });
});

test('a tool that is on no PATH ends as not found and names the program', async () => {
  const dir = path.join(work, 'missing');
  fs.mkdirSync(dir, { recursive: true });
  const connector = {
    name: 'missing',
    start: () => ({ program: 'fullshift-no-such-tool', args: [], input: '', read: () => null, answer: () => '' }),
    version: { program: 'fullshift-no-such-tool', args: ['--version'], read: () => null },
  };
  const r = await runTool({ connector, folder: dir, request: 'x', limitMs: 10000, env: baseEnv() });
  assert.equal(r.ended, 'not found');
  assert.match(r.outputEnd, /fullshift-no-such-tool/);
});

const envCases = [
  { title: 'a name only the connector gives reaches the tool', caller: {}, given: { ADDED_BY_TOOL: 'yes' }, name: 'ADDED_BY_TOOL', expect: 'yes' },
  { title: 'a name the caller gave is never replaced by the connector', caller: { FS_KEY: 'caller' }, given: { FS_KEY: 'connector' }, name: 'FS_KEY', expect: 'caller' },
];
for (const c of envCases) {
  test(`env from start: ${c.title}`, async () => {
    const dir = path.join(work, `env-${c.name}`);
    fs.mkdirSync(dir, { recursive: true });
    const code = `require('fs').writeFileSync('seen.txt', String(process.env[${JSON.stringify(c.name)}]))`;
    const connector = {
      name: 'env-tool',
      start: () => ({ program: process.execPath, args: ['-e', code], input: '', env: c.given, read: () => null, answer: () => '' }),
      version: { program: process.execPath, args: ['--version'], read: () => null },
    };
    const r = await runTool({ connector, folder: dir, request: 'x', limitMs: 10000, env: { ...baseEnv(), ...c.caller } });
    assert.equal(r.ended, 'finished');
    assert.equal(fs.readFileSync(path.join(dir, 'seen.txt'), 'utf8'), c.expect);
  });
}

test('Claude Code packages are each one exact name@x.y.z', async () => {
  const c = await loadClaude();
  assert.ok(Array.isArray(c.packages) && c.packages.length > 0);
  for (const p of c.packages) assert.match(p, /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
});
