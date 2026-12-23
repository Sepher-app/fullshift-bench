// Driver of Agent Orchestrator, run in the tool's box as /fullshift/driver.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { runDriver, outputTail, readsAsQuestion } from './shared.mjs';

const TOOL_FOLDER = '/opt/ao/resources/daemon';
const MAX_EMPTY_WAITS = 5;

/** The JSON value (object or list) in the output: the whole text, or what follows noise before it. */
export function readJson(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && !/^[{[]/.test(lines[i].trim())) continue;
    try {
      const v = JSON.parse(lines.slice(i).join('\n'));
      if (v && typeof v === 'object') return v;
    } catch {
      // not JSON from here: try from the next line
    }
  }
  return null;
}
const lastJson = readJson;

const asText = (v) => (typeof v === 'string' ? v.trim() : '');

/** The list of waiting requests in the output of `ao session answer <id> --json`, or null when it is not that JSON. */
export function pendingFrom(output) {
  const v = readJson(output);
  if (!v || Array.isArray(v) || !Array.isArray(v.pending)) return null;
  return v.pending
    .filter((p) => p && typeof p === 'object')
    .map((p) => {
      const detail = p.detail && typeof p.detail === 'object' ? p.detail : {};
      const decisions = Array.isArray(detail.decisions)
        ? detail.decisions.filter((d) => d && typeof d === 'object').map((d) => ({ id: asText(d.id), label: asText(d.label) }))
        : [];
      const props = detail.schema?.properties && typeof detail.schema.properties === 'object' ? detail.schema.properties : {};
      return {
        requestId: asText(p.requestId),
        kind: p.activityKind === 'approval' || (!p.activityKind && decisions.length) ? 'approval' : 'user_input',
        message: asText(detail.message),
        summary: asText(p.summary),
        command: asText(detail.command),
        decisions,
        properties: props,
      };
    });
}

/** The names of the fields a request asks for, without `x_custom` and `x_other` when `x` is a field too. */
export function fieldNames(request) {
  const names = Object.keys(request?.properties ?? {});
  return names.filter((n) => {
    const base = /_(custom|other)$/.exec(n) ? n.replace(/_(custom|other)$/, '') : null;
    return !(base && names.includes(base));
  });
}

const choicesOf = (field) => {
  if (!field || typeof field !== 'object') return [];
  const list = Array.isArray(field.enum)
    ? field.enum
    : [...(field.oneOf ?? []), ...(field.anyOf ?? [])].map((o) => o?.title ?? o?.const);
  return list.filter((c) => typeof c === 'string' && c);
};

/** The words a person reads for a waiting request. */
export function questionText(request) {
  const names = fieldNames(request);
  let text = request.message || request.summary || 'Agent Orchestrator asked a question';
  if (request.kind === 'approval' && request.command) text += `\n${request.command}`;
  if (names.length > 1) {
    for (const n of names) {
      const f = request.properties[n];
      const label = asText(f?.title) || asText(f?.description) || n;
      const choices = choicesOf(f);
      text += `\n- ${label}${choices.length ? ` (${choices.join(', ')})` : ''}`;
    }
  }
  return text;
}

const startsWithAny = (s, words) => words.some((w) => s.toLowerCase().startsWith(w));
const OKAY = ['allow', 'accept', 'approve'];
const REFUSE = ['deny', 'reject', 'decline', 'cancel'];

/** The id of the decision to give, or null. A decision the person named wins; else allow-once; else the first not refusing. */
export function chooseDecision(decisions, said = '') {
  const named = decisions.find((d) => said && (d.id.toLowerCase() === said.toLowerCase() || d.label.toLowerCase() === said.toLowerCase()));
  if (named) return named.id;
  const once = decisions.find(
    (d) => (startsWithAny(d.id, OKAY) || startsWithAny(d.label, OKAY)) && /once|this time|one time|just this/i.test(`${d.id} ${d.label}`),
  );
  if (once) return once.id;
  const fine = decisions.find((d) => !startsWithAny(d.id, REFUSE) && !startsWithAny(d.label, REFUSE));
  return fine ? fine.id : null;
}

/** The arguments of `ao session answer` for one request; `several` is true when more than one request waits. */
export function answerArgs(id, request, answer, several) {
  const args = ['session', 'answer', id];
  if (request.kind === 'approval' || several) {
    if (!request.requestId) throw new Error('ao session answer needs a request id, and none was given');
    args.push('--request', request.requestId);
  }
  if (request.kind === 'approval') {
    const decision = chooseDecision(request.decisions, answer);
    if (!decision) throw new Error('the approval has no decision that can be given');
    return [...args, '--', decision];
  }
  const count = Math.max(1, fieldNames(request).length);
  return [...args, '--', ...Array.from({ length: count }, () => answer)];
}

/** What to do with the list of waiting requests: answer them, wait again, or crash after too many empty lists. */
export function nextAction(pending, emptyInRow) {
  if (pending.length) return { action: 'answer', emptyInRow: 0 };
  const n = emptyInRow + 1;
  if (n >= MAX_EMPTY_WAITS) {
    return { action: 'crash', emptyInRow: n, why: `ao said it needs input ${n} times in a row, but nothing was waiting for an answer` };
  }
  return { action: 'again', emptyInRow: n };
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
export function nextStep(code, output, errorOutput = '') {
  const v = lastJson(output);
  if (code === 0 && v?.status === 'done') return { step: 'done' };
  if (code === 3 && v?.status === 'needs_input') return { step: 'question' };
  const e = readJson(errorOutput)?.error;
  const errorText = typeof e === 'string' ? e : typeof e?.message === 'string' ? e.message : '';
  const reason = [v?.reason, errorText].find((r) => typeof r === 'string' && r) ?? null;
  return { step: 'failed', why: reason ?? `ao task wait ended with exit ${code}: ${outputTail(output, 300) || 'no output'}` };
}

/** The question in the output of `ao session answer <id>`. */
export function questionFrom(output) {
  const text = String(output ?? '').trim();
  const i = text.indexOf('asks: ');
  return i >= 0 ? text.slice(i + 'asks: '.length).trim() : text;
}

const realPath = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

const sameFolder = (a, b) => {
  const x = realPath(a);
  const y = realPath(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

const worktreePathOf = (block) => block.split(/\r?\n/).find((l) => l.startsWith('worktree '))?.slice('worktree '.length);

/** The blocks of `git worktree list --porcelain` that are not the job folder; the first block is the main working tree. */
function otherBlocks(text, jobFolder) {
  const blocks = String(text ?? '').split(/\r?\n\r?\n/).filter((b) => worktreePathOf(b));
  const isJob = blocks.map((b) => sameFolder(worktreePathOf(b), jobFolder));
  if (isJob.some(Boolean)) return blocks.filter((_, i) => !isJob[i]);
  return blocks.slice(1);
}

/** `git worktree list --porcelain` read into { worktree: { path, head } | null } or { why }. */
export function readWorktrees(text, jobFolder, taskId = '') {
  const others = [];
  for (const block of otherBlocks(text, jobFolder)) {
    const lines = block.split(/\r?\n/);
    const head = lines.find((l) => l.startsWith('HEAD '))?.slice('HEAD '.length) ?? '';
    others.push({ path: worktreePathOf(block), head });
  }
  if (others.length === 0) return { worktree: null };
  const named = taskId ? others.filter((o) => path.basename(o.path.replace(/[\\/]+$/, '')) === taskId) : [];
  if (named.length === 1) return { worktree: named[0] };
  if (others.length > 1) return { why: `more than one worktree besides the job folder: ${others.map((o) => o.path).join(', ')}` };
  return { worktree: others[0] };
}

/** The paths of all worktrees in `git worktree list --porcelain` besides the job folder. */
export function otherWorktreePaths(text, jobFolder) {
  return otherBlocks(text, jobFolder).map(worktreePathOf);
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

const STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];

const hashOf = (buf) => createHash('sha256').update(buf).digest('hex');

/** A short text that changes when the file, link or folder at p changes (its content, link target or right to run). */
export function fingerprint(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 'missing';
  }
  if (st.isSymbolicLink()) return `link:${fs.readlinkSync(p)}`;
  if (st.isDirectory()) {
    const parts = fs
      .readdirSync(p)
      .filter((n) => n !== '.git')
      .sort()
      .map((n) => `${n}=${fingerprint(path.join(p, n))}`);
    return `dir:${hashOf(parts.join('\n'))}`;
  }
  const run = process.platform !== 'win32' && st.mode & 0o111 ? 'x' : '-';
  return `file:${run}:${hashOf(fs.readFileSync(p))}`;
}

/** The paths the job folder has changed or not committed now, with what is at each: { path: fingerprint }. */
export async function noteSetup(run, jobFolder) {
  const status = await run('git', STATUS_ARGS, { cwd: jobFolder });
  const noted = {};
  if (status.code !== 0) return noted;
  const mine = readStatus(status.stdout);
  for (const p of [...(mine.copies ?? []), ...(mine.deletes ?? [])]) noted[p] = fingerprint(path.join(jobFolder, p));
  return noted;
}

const removeInWay = (to, jobFolder) => {
  // a file where a parent folder must be goes away
  let dir = path.dirname(to);
  const parents = [];
  while (path.resolve(dir) !== path.resolve(jobFolder) && path.dirname(dir) !== dir) {
    parents.unshift(dir);
    dir = path.dirname(dir);
  }
  for (const d of parents) {
    let st = null;
    try {
      st = fs.lstatSync(d);
    } catch {
      // not there yet
    }
    if (st && !st.isDirectory()) fs.rmSync(d, { force: true });
  }
};

function copyEntry(from, to, jobFolder) {
  const st = fs.lstatSync(from);
  removeInWay(to, jobFolder);
  let have = null;
  try {
    have = fs.lstatSync(to);
  } catch {
    // nothing there
  }
  if (st.isDirectory()) {
    if (have && !have.isDirectory()) fs.rmSync(to, { recursive: true, force: true });
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) {
      if (name !== '.git') copyEntry(path.join(from, name), path.join(to, name), jobFolder);
    }
    return;
  }
  if (have) fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(from), to);
    return;
  }
  fs.copyFileSync(from, to);
  if (process.platform !== 'win32') fs.chmodSync(to, st.mode & 0o777);
}

/** Brings the work of the tool's worktree into the job folder and removes every other worktree. */
export async function bringWorktree(run, jobFolder, { taskId = '', noted = {} } = {}) {
  const listed = await run('git', ['worktree', 'list', '--porcelain'], { cwd: jobFolder });
  const found = readWorktrees(listed.stdout, jobFolder, taskId);
  if (found.why) throw new Error(found.why);
  if (!found.worktree) return;
  const { path: wt, head } = found.worktree;
  const status = await run('git', STATUS_ARGS, { cwd: wt });
  if (status.code !== 0) throw new Error(`git status in the worktree failed: ${outputTail(status.stdout + status.stderr, 500)}`);
  const changes = readStatus(status.stdout);
  if (changes.why) throw new Error(changes.why);

  // paths the tool's commits touch
  const diff = await run('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD', head], { cwd: jobFolder });
  const committed = diff.code === 0 ? diff.stdout.split('\0').filter(Boolean) : [];
  const touched = new Set([...committed, ...changes.copies, ...changes.deletes]);

  const mine = readStatus((await run('git', STATUS_ARGS, { cwd: jobFolder })).stdout);
  const mineChanged = new Set([...(mine.copies ?? []), ...(mine.deletes ?? [])]);
  const mineOverruled = [];
  for (const p of mineChanged) {
    const hit = [...touched].some((t) => t === p || t.replace(/\/$/, '') === p.replace(/\/$/, '') || p.endsWith('/') && t.startsWith(p));
    if (!hit) continue;
    if (Object.hasOwn(noted, p) && noted[p] === fingerprint(path.join(jobFolder, p))) mineOverruled.push(p);
    else throw new Error(`the job folder has its own change in ${p}, which the tool changed too`);
  }

  let moved = await run('git', ['merge', '--ff-only', head], { cwd: jobFolder });
  if (moved.code !== 0 && mineOverruled.length) {
    // files the setup left are in the way: the tool's version wins
    for (const p of mineOverruled) {
      await run('git', ['reset', '-q', 'HEAD', '--', p], { cwd: jobFolder });
      const tracked = await run('git', ['cat-file', '-e', `HEAD:${p}`], { cwd: jobFolder });
      if (tracked.code === 0) await run('git', ['checkout', 'HEAD', '--', p], { cwd: jobFolder });
      else fs.rmSync(path.join(jobFolder, p), { recursive: true, force: true });
    }
    moved = await run('git', ['merge', '--ff-only', head], { cwd: jobFolder });
  }
  if (moved.code !== 0) throw new Error(`the tool's commits cannot be moved forward into the job folder: ${outputTail(moved.stdout + moved.stderr, 500)}`);

  // deletes first: a path deleted in the index and made again is both D and ??
  for (const p of changes.deletes) fs.rmSync(path.join(jobFolder, p), { recursive: true, force: true });
  for (const p of changes.copies) copyEntry(path.join(wt, p), path.join(jobFolder, p), jobFolder);

  for (const other of otherWorktreePaths(listed.stdout, jobFolder)) {
    const removed = await run('git', ['worktree', 'remove', '--force', other], { cwd: jobFolder });
    if (removed.code !== 0) throw new Error(`git worktree remove failed: ${outputTail(removed.stdout + removed.stderr, 500)}`);
  }
}

async function main({ request, ask, run }) {
  try {
    await work({ request, ask, run });
  } finally {
    await run('ao', ['stop']).catch(() => {});
  }
}

async function work({ request, ask, run }) {
  // What the setup of the job left in the job folder is not the tool's own change.
  const noted = await noteSetup(run, process.cwd()).catch(() => ({}));
  // `ao serve` starts its server apart and ends by itself once it is ready.
  mustSucceed('ao serve', await run('ao', ['serve', '--json']));

  const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim() || 'main';
  const added = await run('ao', ['project', 'add', '--path', process.cwd(), '--default-branch', branch, '--id', 'job', '--json']);
  mustSucceed('ao project add', added);

  const started = await run('ao', ['task', 'start', '--project', 'job', '--worker', '--json', '--', request]);
  mustSucceed('ao task start', started);
  const id = taskIdFrom(started.stdout);

  let emptyInRow = 0;
  for (;;) {
    const waited = await run('ao', ['task', 'wait', id, '--until', 'done', '--timeout', '24h', '--json']);
    const next = nextStep(waited.code, waited.stdout, waited.stderr);
    if (next.step === 'done') {
      const reply = readJson(waited.stdout)?.reply;
      if (!readsAsQuestion(reply)) return bringWorktree(run, process.cwd(), { taskId: id, noted });
      const answer = await ask(reply.trim());
      const sent = await run('ao', ['send', '--session', id, `--message=${answer}`, '--wait', '--timeout', '24h', '--json']);
      if (sent.code !== 0 && sent.code !== 3) throw new Error(`ao send failed: ${outputTail(sent.stdout + sent.stderr, 500)}`);
      continue;
    }
    if (next.step === 'failed') throw new Error(next.why);
    const shown = await run('ao', ['session', 'answer', id, '--json']);
    mustSucceed('ao session answer', shown);
    let pending = pendingFrom(shown.stdout);
    if (!pending) {
      const text = shown.stdout.trim();
      pending = text ? [{ requestId: '', kind: 'user_input', message: questionFrom(text), summary: '', command: '', decisions: [], properties: {} }] : [];
    }
    const step = nextAction(pending, emptyInRow);
    emptyInRow = step.emptyInRow;
    if (step.action === 'crash') throw new Error(step.why);
    if (step.action === 'again') continue;
    for (const request of pending) {
      const answer = await ask(questionText(request));
      const sent = await run('ao', answerArgs(id, request, answer, pending.length > 1));
      mustSucceed('ao session answer', sent);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDriver(main, { toolFolder: TOOL_FOLDER });
}
