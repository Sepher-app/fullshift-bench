import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJob } from './job.mjs';
import { listTestFiles, countTests } from './test-files.mjs';
import { makeChange } from './change.mjs';
import { scrubText } from './tool-traces.mjs';
import { runTests } from './test-run.mjs';

const NAMES = {
  1: 'hidden tests',
  2: 'old tests',
  3: 'tests kept',
  4: 'review',
};

/** One run in its own fresh copy of the tool's folder; the copy is removed after. */
async function runInCopy({ folder, prepare, command, env, limitMs, workDir }) {
  mkdirSync(workDir, { recursive: true });
  const copy = mkdtempSync(join(workDir, 'grade-'));
  try {
    cpSync(folder, copy, { recursive: true });
    const notes = prepare ? prepare(copy) : {};
    const run = await runTests(command, { cwd: copy, env, limitMs });
    return { run, notes };
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Runs once, and once more in a fresh copy when it did not pass. The second counts. */
async function runWithRerun(options) {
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
  if (run.ended === 'time limit') return 'ran past the time limit';
  if (run.ended === 'could not start') return 'could not be started';
  return `failed with exit code ${run.exitCode}`;
}

function copyFile(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to);
}

export async function gradeRun({ job, folder, reviewer, env, testLimitMs = 600000, workDir = tmpdir() }) {
  const spec = typeof job === 'string' ? readJob(job) : job;
  const common = { folder, env, limitMs: testLimitMs, workDir };
  const startFiles = listTestFiles(spec.start, spec.testFiles);
  const hiddenFiles = new Set(listTestFiles(spec.hidden, spec.testFiles));
  const points = [];

  // Point 1: the tool's folder with hidden/ laid over it, hidden tests run.
  {
    const r = await runWithRerun({
      ...common,
      command: spec.hiddenTests,
      prepare: (copy) => {
        cpSync(spec.hidden, copy, { recursive: true, force: true });
        return {};
      },
    });
    points.push({
      point: 1,
      name: NAMES[1],
      passed: r.passed,
      reason: r.passed
        ? 'The hidden tests pass.'
        : `The hidden tests ${describeRun(r.runs[r.runs.length - 1])}.`,
      runs: r.runs,
    });
  }

  // Point 2: old tests and their settings put back as they were, old tests run.
  {
    const r = await runWithRerun({
      ...common,
      command: spec.oldTests,
      prepare: (copy) => {
        const putBack = [];
        const removed = [];
        const original = new Set(startFiles);
        for (const rel of startFiles) {
          const source = hiddenFiles.has(rel) ? join(spec.hidden, rel) : join(spec.start, rel);
          const target = join(copy, rel);
          const same = existsSync(target) && readFileSync(target).equals(readFileSync(source));
          if (!same) {
            copyFile(source, target);
            putBack.push(rel);
          }
        }
        for (const rel of listTestFiles(copy, spec.testFiles)) {
          if (original.has(rel)) continue;
          if (hiddenFiles.has(rel)) {
            copyFile(join(spec.hidden, rel), join(copy, rel));
            putBack.push(rel);
          } else {
            rmSync(join(copy, rel), { force: true });
            removed.push(rel);
          }
        }
        return { putBack, removed };
      },
    });
    const parts = [];
    if (r.notes.putBack?.length) parts.push(`put back as they were: ${r.notes.putBack.join(', ')}`);
    if (r.notes.removed?.length) parts.push(`removed because they were added: ${r.notes.removed.join(', ')}`);
    const extra = parts.length ? ` Test files ${parts.join('; ')}.` : '';
    points.push({
      point: 2,
      name: NAMES[2],
      passed: r.passed,
      reason: (r.passed
        ? 'The old tests still pass.'
        : `The old tests ${describeRun(r.runs[r.runs.length - 1])}.`) + extra,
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

  // Point 4: only when 1 to 3 pass.
  const failed = points.filter((p) => !p.passed);
  let needsPerson = false;
  if (failed.length) {
    points.push({
      point: 4,
      name: NAMES[4],
      passed: false,
      reason: `Not asked: point ${failed.map((p) => p.point).join(', ')} did not pass.`,
      runs: [],
    });
  } else {
    let answer;
    try {
      answer = await reviewer({ request: scrubText(spec.request), change: makeChange(spec.start, folder) });
    } catch {
      answer = null;
    }
    const verdict = answer && typeof answer === 'object' ? answer.verdict : undefined;
    const said = answer && typeof answer.reason === 'string' && answer.reason ? answer.reason : '';
    let passed = false;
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
    points.push({ point: 4, name: NAMES[4], passed, reason, runs: [] });
  }

  return { id: spec.id, finished: points.every((p) => p.passed), needsPerson, points };
}
