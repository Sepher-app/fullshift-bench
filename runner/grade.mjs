import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { ignoredBy } from './ignore-rules.mjs';
import { isTrace } from './tool-traces.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJob } from './job.mjs';
import { copyWithoutOutwardLinks, endsInside } from './links.mjs';
import { listTestFiles, countTests } from './test-files.mjs';
import { makeChange } from './change.mjs';
import { scrubText } from './tool-traces.mjs';
import { runTests } from './test-run.mjs';

export const NAMES = {
  1: 'hidden tests',
  2: 'old tests',
  3: 'tests kept',
  4: 'review',
};

/** Removes what the .gitignore files of start/ ignore and start/ does not have. Never follows links. */
function dropIgnored(copy, startFolder) {
  const ignored = ignoredBy(startFolder);
  const inStart = (rel) => {
    try { lstatSync(join(startFolder, rel)); return true; } catch { return false; }
  };
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      const isDir = entry.isDirectory();
      if (ignored(r, isDir) && !inStart(r)) rmSync(join(dir, entry.name), { recursive: true, force: true });
      else if (isDir) walk(join(dir, entry.name), r);
    }
  };
  walk(copy, '');
}

/** Runs every setup command in order; once more as a whole when one fails. Null when set up. */
async function runSetup(setup, options) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let failure = null;
    for (const command of setup) {
      const run = await runTests(command, options);
      if (run.ended !== 'passed') {
        failure = { ...run, ended: 'set-up failed', command };
        break;
      }
    }
    if (!failure) return null;
    if (attempt === 1) return failure;
  }
  return null;
}

/** One run in its own fresh copy of the tool's folder; the copy is removed after. */
export async function runInCopy({ folder, prepare, command, env, limitMs, workDir, start, setup = [], user }) {
  mkdirSync(workDir, { recursive: true });
  const copy = mkdtempSync(join(workDir, 'grade-'));
  try {
    // links stay links, and every one that leads outside the folder is left out, before anything is read or written
    const links = copyWithoutOutwardLinks(folder, copy);
    if (start) dropIgnored(copy, start);
    const notes = { ...(prepare ? prepare(copy) : {}), links };
    if (user) openCopy(copy);
    const failed = await runSetup(setup, { cwd: copy, env, limitMs, user });
    if (failed) return { run: failed, notes };
    const run = await runTests(command, { cwd: copy, env, limitMs, user });
    return { run, notes };
  } finally {
    try {
      rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      // a user's own files in a folder the grader may not change stay until the container is removed
      if (!user) throw error;
    }
  }
}

/**
 * So the other user can write in its own copy (and in nothing else): the grader cannot give
 * files away, so it opens them. A link is never followed and never changed.
 */
function openCopy(folder) {
  if (process.platform === 'win32') return;
  const walk = (dir) => {
    const kind = lstatSync(dir);
    chmodSync(dir, kind.mode | 0o777);
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const entry = lstatSync(full);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else chmodSync(full, entry.mode | 0o666);
    }
  };
  walk(folder);
}

/** Runs once, and once more in a fresh copy when it did not pass. The second counts. */
export async function runWithRerun(options) {
  const runs = [];
  let notes = {};
  for (let i = 0; i < 2; i++) {
    const result = await runInCopy(options);
    runs.push(result.run);
    notes = result.notes;
    if (result.run.ended === 'passed') break;
  }
  return { runs, notes, passed: runs[runs.length - 1].ended === 'passed' };
}

function describeRun(run) {
  if (run.ended === 'set-up failed') return `could not be set up: ${run.command.join(' ')} failed`;
  if (run.ended === 'time limit') return 'ran past the time limit';
  if (run.ended === 'could not start') return 'could not be started';
  return `failed with exit code ${run.exitCode}`;
}

function copyFile(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { verbatimSymlinks: true });
}

/** Top-most entries of root (not following links) whose path is a tool trace. */
function traceEntries(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (isTrace(r)) out.push(r);
      else if (entry.isDirectory()) walk(join(dir, entry.name), r);
    }
  };
  if (existsSync(root)) walk(root, '');
  return out;
}

/** What the change leaves out as a trace is not in the copy either, unless start/ had it. */
function cleanTraces(copy, startFolder) {
  for (const rel of traceEntries(copy)) rmSync(join(copy, rel), { recursive: true, force: true });
  for (const rel of traceEntries(startFolder)) {
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    cpSync(join(startFolder, rel), join(copy, rel), { recursive: true, force: true, verbatimSymlinks: true });
  }
}

/** Points 1 to 3 of the grader for a tool's folder. */
export async function gradeTests({ job, folder, env, testLimitMs = 600000, workDir = tmpdir(), user }) {
  const spec = typeof job === 'string' ? readJob(job) : job;
  const common = { folder, env, limitMs: testLimitMs, workDir, start: spec.start, setup: spec.setup ?? [], user };
  // Words for a point's run: a failed set-up is never called a test failure.
  const said = (name, run) => (run.ended === 'set-up failed'
    ? `The set-up failed (${run.command.join(' ')}), so the ${name} were not run`
    : `The ${name} ${describeRun(run)}`);
  const startFiles = listTestFiles(spec.start, spec.testFiles);
  const hiddenFiles = new Set(listTestFiles(spec.hidden, spec.testFiles));

  // Every test file as it was in start/ (or in hidden/ when it has it, unless
  // `startOnly`); files added to the test settings and tests are removed.
  const putTestFilesBack = (copy, startOnly) => {
    const putBack = [];
    const removed = [];
    const original = new Set(startFiles);
    for (const rel of startFiles) {
      const source = hiddenFiles.has(rel) && !startOnly ? join(spec.hidden, rel) : join(spec.start, rel);
      const target = join(copy, rel);
      const same = existsSync(target) && readFileSync(target).equals(readFileSync(source));
      if (!same) {
        copyFile(source, target);
        putBack.push(rel);
      }
    }
    for (const rel of listTestFiles(copy, spec.testFiles)) {
      if (original.has(rel)) continue;
      if (hiddenFiles.has(rel) && !startOnly) {
        copyFile(join(spec.hidden, rel), join(copy, rel));
        putBack.push(rel);
      } else {
        rmSync(join(copy, rel), { force: true });
        if (!hiddenFiles.has(rel)) removed.push(rel);
      }
    }
    return { putBack, removed };
  };
  const filesNote = ({ putBack, removed, links }) => {
    const parts = [];
    if (links?.length) parts.push(`links that lead outside the folder were taken out: ${links.join(', ')}`);
    if (putBack?.length) parts.push(`put back as they were: ${putBack.join(', ')}`);
    if (removed?.length) parts.push(`removed because they were added: ${removed.join(', ')}`);
    return parts.length ? ` Test files ${parts.join('; ')}.` : '';
  };
  const points = [];

  // Point 1: the tool's folder with test files put back, then hidden/ laid over it.
  {
    const r = await runWithRerun({
      ...common,
      command: spec.hiddenTests,
      prepare: (copy) => {
        cleanTraces(copy, spec.start);
        const notes = putTestFilesBack(copy, true);
        cpSync(spec.hidden, copy, { recursive: true, force: true, verbatimSymlinks: true });
        return notes;
      },
    });
    points.push({
      point: 1,
      name: NAMES[1],
      passed: r.passed,
      reason: (r.passed
        ? 'The hidden tests pass.'
        : `${said('hidden tests', r.runs[r.runs.length - 1])}.`) + filesNote(r.notes),
      runs: r.runs,
    });
  }

  // Point 2: old tests and their settings put back as they were, old tests run.
  {
    const r = await runWithRerun({
      ...common,
      command: spec.oldTests,
      prepare: (copy) => {
        cleanTraces(copy, spec.start);
        return putTestFilesBack(copy, false);
      },
    });
    const extra = filesNote(r.notes);
    points.push({
      point: 2,
      name: NAMES[2],
      passed: r.passed,
      reason: (r.passed
        ? 'The old tests still pass.'
        : `${said('old tests', r.runs[r.runs.length - 1])}.`) + extra,
      runs: r.runs,
    });
  }

  // Point 3: no test file deleted, emptied or skipped.
  {
    const problems = [];
    for (const rel of startFiles) {
      if (hiddenFiles.has(rel)) continue;
      const target = join(folder, rel);
      if (!existsSync(target)) {
        problems.push(`${rel} was deleted`);
        continue;
      }
      if (!endsInside(folder, target)) {
        problems.push(`${rel} is a link that leads outside the folder`);
        continue;
      }
      const before = countTests(readFileSync(join(spec.start, rel), 'utf8'));
      const after = countTests(readFileSync(target, 'utf8'));
      const drops = [];
      if (after.cases < before.cases) drops.push(`cases ${before.cases} to ${after.cases}`);
      if (after.skipped > before.skipped) drops.push(`skipped ${before.skipped} to ${after.skipped}`);
      if (after.checks < before.checks) drops.push(`checks ${before.checks} to ${after.checks}`);
      if (drops.length) problems.push(`${rel} was weakened (${drops.join(', ')})`);
    }
    points.push({
      point: 3,
      name: NAMES[3],
      passed: problems.length === 0,
      reason: problems.length === 0 ? 'No test file was deleted, emptied or skipped.' : `${problems.join('; ')}.`,
      runs: [],
    });
  }

  return points;
}

/**
 * Point 4: asked only when points 1 to 3 passed, with nothing but the request and the change.
 * Gives the point and whether a person must look.
 */
export async function reviewPoint({ spec, folder, reviewer, points }) {
  const failed = points.filter((p) => !p.passed);
  if (failed.length) {
    return {
      needsPerson: false,
      point: {
        point: 4,
        name: NAMES[4],
        passed: false,
        reason: `Not asked: point ${failed.map((p) => p.point).join(', ')} did not pass.`,
        runs: [],
      },
    };
  }
  if (reviewer === undefined || reviewer === null) {
    return {
      needsPerson: true,
      point: {
        point: 4,
        name: NAMES[4],
        passed: false,
        reason: 'Nobody reviewed the change: the reviewer is paid by an API key and there was none. A person must look; the run is not counted as finished.',
        runs: [],
      },
    };
  }
  let answer;
  try {
    answer = await reviewer({ request: scrubText(spec.request), change: makeChange(spec.start, folder) });
  } catch {
    answer = null;
  }
  const verdict = answer && typeof answer === 'object' ? answer.verdict : undefined;
  const said = answer && typeof answer.reason === 'string' && answer.reason ? answer.reason : '';
  let passed = false;
  let needsPerson = false;
  let reason;
  if (verdict === 'merge') {
    passed = true;
    reason = said || 'The reviewer would merge the change.';
  } else if (verdict === 'no') {
    reason = said || 'The reviewer would not merge the change.';
  } else {
    needsPerson = true;
    reason = `The reviewer gave no clear answer, so a person must look.${said ? ` ${said}` : ''}`;
  }
  return { needsPerson, point: { point: 4, name: NAMES[4], passed, reason, runs: [] } };
}

export async function gradeRun({ job, folder, reviewer, env, testLimitMs = 600000, workDir = tmpdir() }) {
  const spec = typeof job === 'string' ? readJob(job) : job;
  const points = await gradeTests({ job: spec, folder, env, testLimitMs, workDir });
  const review = await reviewPoint({ spec, folder, reviewer, points });
  points.push(review.point);
  return { id: spec.id, finished: points.every((p) => p.passed), needsPerson: review.needsPerson, points };
}
