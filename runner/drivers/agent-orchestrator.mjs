// Driver of Agent Orchestrator, run in the tool's box as /fullshift/driver.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDriver, outputTail } from './shared.mjs';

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

async function main({ request, ask, run }) {
  try {
    await work({ request, ask, run });
  } finally {
    await run('ao', ['stop']).catch(() => {});
  }
}

async function work({ request, ask, run }) {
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
    if (next.step === 'done') return bringWorktree(run, process.cwd());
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
