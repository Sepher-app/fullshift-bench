// Starts the driver with the stand-in ao and real git. Written for GitHub: never run in the worker's Windows container.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `ao-wt-${process.pid}`);
const bin = path.join(work, 'bin');
const driver = path.resolve(here, '..', 'runner', 'drivers', 'agent-orchestrator.mjs');
const script = path.join(here, 'stand-ins', 'ao-worktree.mjs');
const isWin = process.platform === 'win32';

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'ao.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const f = path.join(bin, 'ao');
    fs.writeFileSync(f, `#!/usr/bin/env node\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(f, 0o755);
  }
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

const gitIn = (cwd, ...a) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim();

let n = 0;
function run(mode) {
  const dir = path.join(work, `job${n++}`);
  const state = path.join(dir, 'state');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(state, 'mode.txt'), mode);
  gitIn(repo, 'init', '-b', 'main');
  gitIn(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
  fs.writeFileSync(path.join(repo, 'gone.txt'), 'to be deleted\n');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-m', 'start');
  fs.writeFileSync(path.join(repo, 'mine.log'), 'my ignored file\n');
  const child = spawn(process.execPath, [driver], {
    cwd: repo,
    env: { ...process.env, AO_STATE: state, PATH: [bin, process.env.PATH].join(path.delimiter) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  let buffer = '';
  child.stdout.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (line.trim()) events.push(JSON.parse(line));
    }
  });
  child.stderr.resume();
  child.stdin.write(JSON.stringify('make the files') + '\n');
  setTimeout(() => child.kill('SIGKILL'), 50000).unref();
  return new Promise((r) => child.on('close', (code) => r({ code, events, state, repo })));
}

const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

test('the work of the tool reaches the job folder and its worktree is removed', { timeout: 60000 }, async () => {
  const { code, events, state, repo } = await run('worktree');
  assert.deepEqual(events, [{ type: 'finished' }]);
  assert.equal(code, 0);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), gitIn(repo, 'rev-parse', 'ao/job-1'), 'the commit was not brought forward');
  assert.equal(read(repo, 'committed.txt'), 'from the tool commit\n');
  assert.equal(read(repo, 'a.txt'), 'changed by the tool\n');
  assert.equal(read(repo, 'new.txt'), 'new by the tool\n');
  assert.ok(!fs.existsSync(path.join(repo, 'gone.txt')), 'the deleted file is still there');
  assert.equal(read(repo, 'mine.log'), 'my ignored file\n');
  assert.ok(!fs.existsSync(path.join(repo, 'tool.log')), 'an ignored file of the worktree was copied');
  const listed = gitIn(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
  assert.equal(listed.length, 1, listed.join(' | '));
  assert.ok(!fs.existsSync(path.join(state, 'wt')), 'the worktree folder is still there');
});

test('a branch that cannot move forward is crashed with why and the job folder stays as it was', { timeout: 60000 }, async () => {
  const { code, events, repo } = await run('diverge');
  assert.equal(code, 1);
  assert.equal(events.at(-1).type, 'crashed');
  assert.equal(typeof events.at(-1).why, 'string');
  assert.match(events.at(-1).why, /cannot be moved forward/);
  assert.doesNotMatch(events.at(-1).why, /NaN/, 'the git output was lost from the reason');
  assert.ok(!events.some((e) => e.type === 'finished'));
  assert.equal(gitIn(repo, 'log', '-1', '--format=%s'), 'job folder moves apart');
  assert.equal(read(repo, 'a.txt'), 'original\n');
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')), 'a new file was copied although the merge failed');
  assert.ok(!fs.existsSync(path.join(repo, 'committed.txt')));
  assert.ok(fs.existsSync(path.join(repo, 'gone.txt')));
});
