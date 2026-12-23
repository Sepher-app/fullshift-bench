// Driver of Agent Orchestrator, run in the tool's box as /fullshift/driver.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDriver, outputTail } from './shared.mjs';

const TOOL_FOLDER = '/opt/ao/resources/daemon';
const SERVE_WAIT_MS = 120000;

function lastJson(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === 'object') return v;
    } catch {
      // not JSON: look at the line before
    }
  }
  return null;
}

/** Throws a plain error with the end of the output when a program ended with a code other than 0. */
export function mustSucceed(what, result) {
  if (result.code !== 0) throw new Error(`${what} failed: ${outputTail(result.stdout + result.stderr, 500)}`);
}

/** The task id in the output of `ao task start`; throws when there is none. */
export function taskIdFrom(output) {
  const v = lastJson(output);
  if (!v || typeof v.taskId !== 'string' || !v.taskId) throw new Error(`ao task start gave no task id: ${outputTail(output, 300)}`);
  return v.taskId;
}

/** What the result of `ao task wait` means: { step: 'done' | 'question' | 'failed', why? }. */
export function nextStep(code, output) {
  const v = lastJson(output);
  if (code === 0 && v?.status === 'done') return { step: 'done' };
  if (code === 3 && v?.status === 'needs_input') return { step: 'question' };
  const reason = typeof v?.reason === 'string' && v.reason ? v.reason : null;
  return { step: 'failed', why: reason ?? `ao task wait ended with exit ${code}: ${outputTail(output, 300) || 'no output'}` };
}

/** The question in the output of `ao session answer <id>`. */
export function questionFrom(output) {
  const text = String(output ?? '').trim();
  const i = text.indexOf('asks: ');
  return i >= 0 ? text.slice(i + 'asks: '.length).trim() : text;
}

const sameFolder = (a, b) => {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** `git worktree list --porcelain` read into { worktree: { path, head } | null } or { why }. */
export function readWorktrees(text, jobFolder) {
  const others = [];
  for (const block of String(text ?? '').split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const p = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
    if (!p || sameFolder(p, jobFolder)) continue;
    const head = lines.find((l) => l.startsWith('HEAD '))?.slice('HEAD '.length) ?? '';
    others.push({ path: p, head });
  }
  if (others.length === 0) return { worktree: null };
  if (others.length > 1) return { why: `more than one worktree besides the job folder: ${others.map((o) => o.path).join(', ')}` };
  return { worktree: others[0] };
}

const leavesFolder = (p) =>
  path.posix.isAbsolute(p) || path.win32.isAbsolute(p) || path.posix.normalize(p.replace(/\\/g, '/')).split('/').includes('..');

/** `git status --porcelain=v1 -z` read into { copies, deletes } or { why }. */
export function readStatus(text) {
  const parts = String(text ?? '').split('\0');
  const copies = [];
  const deletes = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    const renamed = xy.includes('R') || xy.includes('C');
    const from = renamed ? parts[++i] : undefined;
    for (const p of [file, from]) {
      if (p && leavesFolder(p)) return { why: `the tool changed a path outside the job folder: ${p}` };
    }
    if (xy.includes('D')) deletes.push(file);
    else copies.push(file);
    if (xy.includes('R') && from) deletes.push(from);
  }
  return { copies, deletes };
}

async function bringWorktree(run, jobFolder) {
  const listed = await run('git', ['worktree', 'list', '--porcelain'], { cwd: jobFolder });
  const found = readWorktrees(listed.stdout, jobFolder);
  if (found.why) throw new Error(found.why);
  if (!found.worktree) return;
  const { path: wt, head } = found.worktree;
  const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const status = await run('git', statusArgs, { cwd: wt });
  if (status.code !== 0) throw new Error(`git status in the worktree failed: ${outputTail(status.stdout + status.stderr, 500)}`);
  const changes = readStatus(status.stdout);
  if (changes.why) throw new Error(changes.why);
  const mine = readStatus((await run('git', statusArgs, { cwd: jobFolder })).stdout);
  const mineChanged = new Set([...(mine.copies ?? []), ...(mine.deletes ?? [])]);
  for (const p of [...changes.copies, ...changes.deletes]) {
    if (mineChanged.has(p)) throw new Error(`the job folder has its own change in ${p}, which the tool changed too`);
  }
  const moved = await run('git', ['merge', '--ff-only', head], { cwd: jobFolder });
  if (moved.code !== 0) throw new Error(`the tool's commits cannot be moved forward into the job folder: ${outputTail(moved.stdout + moved.stderr, 500)}`);
  for (const p of changes.copies) {
    const to = path.join(jobFolder, p);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(wt, p), to);
  }
  for (const p of changes.deletes) fs.rmSync(path.join(jobFolder, p), { force: true });
  const removed = await run('git', ['worktree', 'remove', '--force', wt], { cwd: jobFolder });
  if (removed.code !== 0) throw new Error(`git worktree remove failed: ${outputTail(removed.stdout + removed.stderr, 500)}`);
}

async function main({ request, ask, run, start }) {
  const server = start('ao', ['serve', '--json']);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ao serve did not become ready')), SERVE_WAIT_MS);
    let buffer = '';
    server.stdout?.on('data', (d) => {
      buffer += d;
      if (buffer.includes('\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.on('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`ao serve ended early with exit ${code}`));
    });
    server.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim() || 'main';
  const added = await run('ao', ['project', 'add', '--path', process.cwd(), '--default-branch', branch, '--id', 'job', '--json']);
  mustSucceed('ao project add', added);

  const started = await run('ao', ['task', 'start', '--project', 'job', '--worker', '--json', '--', request]);
  mustSucceed('ao task start', started);
  const id = taskIdFrom(started.stdout);

  for (;;) {
    const waited = await run('ao', ['task', 'wait', id, '--until', 'done', '--timeout', '24h', '--json']);
    const next = nextStep(waited.code, waited.stdout);
    if (next.step === 'done') return bringWorktree(run, process.cwd());
    if (next.step === 'failed') throw new Error(next.why);
    const shown = await run('ao', ['session', 'answer', id]);
    const answer = await ask(questionFrom(shown.stdout));
    const sent = await run('ao', ['session', 'answer', id, answer]);
    mustSucceed('ao session answer', sent);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDriver(main, { toolFolder: TOOL_FOLDER });
}
