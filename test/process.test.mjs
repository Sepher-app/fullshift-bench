import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProgram, endTree } from '../runner/process.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `process-${process.pid}`);
const isWin = process.platform === 'win32';
const nodeDir = path.dirname(process.execPath);

before(() => fs.mkdirSync(work, { recursive: true }));
after(() => fs.rmSync(work, { recursive: true, force: true }));

function baseEnv(extra = {}) {
  const env = { ...extra };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  return env;
}

function collect(child) {
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  return new Promise((resolve) => child.on('close', () => resolve(out)));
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

test('ending a program also ends the programs it started', async () => {
  const dir = path.join(work, 'tree');
  fs.mkdirSync(dir, { recursive: true });
  const childScript = path.join(dir, 'child.mjs');
  fs.writeFileSync(
    childScript,
    `import fs from 'node:fs'; fs.writeFileSync('child.pid', String(process.pid)); setInterval(() => {}, 1000);`,
  );
  const parentScript = path.join(dir, 'parent.mjs');
  fs.writeFileSync(
    parentScript,
    `import { spawn } from 'node:child_process'; spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`,
  );
  const child = startProgram(process.execPath, [parentScript], { cwd: dir, env: baseEnv() });
  const pidFile = path.join(dir, 'child.pid');
  const until = Date.now() + 5000;
  while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) {
    assert.ok(Date.now() < until, 'child never wrote its pid');
    await new Promise((r) => setTimeout(r, 50));
  }
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  const parentPid = child.pid;
  await endTree(child);
  assert.ok(await waitGone(parentPid), 'the program is still running');
  assert.ok(await waitGone(childPid), 'the program it started is still running');
});

test('a program found only on the given PATH starts and its output arrives', async () => {
  const dir = path.join(work, 'path');
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'hello-impl.mjs');
  fs.writeFileSync(script, `console.log('hello from stand-in');`);
  const name = 'fsbench-hello';
  if (isWin) {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\nnode "${script}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env node\nimport(${JSON.stringify(script)});\n`, { mode: 0o755 });
  }
  const env = baseEnv({ [isWin ? 'Path' : 'PATH']: [dir, nodeDir].join(path.delimiter) });
  const child = startProgram(name, [], { cwd: dir, env });
  const out = await collect(child);
  assert.match(out, /hello from stand-in/);
});

test('a program on no PATH folder is refused with its name', () => {
  const name = 'fsbench-no-such-program';
  assert.throws(
    () => startProgram(name, [], { cwd: work, env: baseEnv({ [isWin ? 'Path' : 'PATH']: nodeDir }) }),
    (e) => e instanceof Error && e.message.includes(name),
  );
});

test('an exe program gets arguments with special characters as they are', async () => {
  const script = path.join(work, 'args.mjs');
  fs.writeFileSync(script, `console.log('ARGS=' + process.argv.slice(2).join('|'));`);
  const child = startProgram(process.execPath, [script, 'a&b', 'c"d', '%x%'], { cwd: work, env: baseEnv() });
  const out = await collect(child);
  assert.match(out, /ARGS=a&b\|c"d\|%x%/);
});

test('a variable of the runner but not in the given env does not reach the program', async () => {
  process.env.FSBENCH_LEAK = 'leaked';
  try {
    const script = path.join(work, 'env.mjs');
    fs.writeFileSync(script, `console.log('VALUE=' + String(process.env.FSBENCH_LEAK));`);
    const child = startProgram(process.execPath, [script], { cwd: work, env: baseEnv() });
    const out = await collect(child);
    assert.match(out, /VALUE=undefined/);
  } finally {
    delete process.env.FSBENCH_LEAK;
  }
});
