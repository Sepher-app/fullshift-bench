import { mkdirSync, mkdtempSync, writeFileSync, renameSync, rmSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gradeTests, runInCopy, runWithRerun } from './grade.mjs';
import { basename, dirname, join, resolve } from 'node:path';
import { gitRead, listTree, writeEntries, listSubmodules, findLfsPointers } from './git-tree.mjs';
import { matchesTestFiles } from './test-files.mjs';
import { readJob } from './job.mjs';

const LICENSE_NAME = /^(license|licence|copying|unlicense)(\.[^/]*)?$/i;
const LINK = /\/(pull|commit|merge_requests|compare)\//i;

function cleanAddress(address) {
  return address
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
    .replace(/^[^/@:\s]+@(?=[^/]*:)/, '');
}

/** host/owner/repo of an address, lower case, or null. */
function addressKey(address) {
  if (!address) return null;
  const key = address
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^([^/:]+):(?!\d+\/)/, '$1/')
    .replace(/\.git\/?$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  return key.includes('/') ? key : null;
}

/** Why a request gives the answer away, or null. Code blocks and colours do not count. */
function requestGivesAway(request, address) {
  const text = String(request).replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  if (LINK.test(text)) return 'The request holds a link to the change; it must not give the answer away.';
  if (/(?<![\w&])#\d+(?!\w)/.test(text) || /[\w.-]+\/[\w.-]+#\d+(?!\w)/.test(text)) {
    return 'The request names the change by its number; it must not give the answer away.';
  }
  const key = addressKey(address);
  if (key && String(request).toLowerCase().includes(key)) {
    return 'The request holds a link into the project\'s own address; it must not give the answer away.';
  }
  return null;
}

function pairs(raw) {
  const parts = raw.toString('utf8').split('\0').filter((p) => p !== '');
  const rows = [];
  for (let i = 0; i + 2 <= parts.length; i += 2) rows.push([parts[i], parts[i + 1]]);
  return rows;
}

async function resolveCommit(clone, commit, env) {
  try {
    const out = await gitRead(clone, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], env);
    return out.toString('utf8').trim();
  } catch {
    throw new Error(`The commit ${commit} is not in the clone.`);
  }
}

async function isAncestor(clone, a, b, env) {
  try {
    await gitRead(clone, ['merge-base', '--is-ancestor', a, b], env);
    return true;
  } catch {
    return false;
  }
}

const setUpFailed = (runs) => runs.some((r) => r.ended === 'set-up failed');

/** Old tests pass at the start, hidden tests fail there (twice), the real change passes points 1 to 3 (twice). */
async function proveJob({ spec, env, testLimitMs, workDir, clone, afterEntries, gitEnv }) {
  const common = { folder: spec.start, start: spec.start, env, limitMs: testLimitMs, workDir, setup: spec.setup };

  const old = await runWithRerun({ ...common, command: spec.oldTests });
  if (setUpFailed(old.runs)) throw new Error('The set-up failed at the start, so the job cannot be proven.');
  if (old.passed && old.runs.length > 1) throw new Error('The job is unsteady: the old tests failed and then passed at the start.');
  if (!old.passed) throw new Error('The old tests fail at the start, so the job is not usable.');

  const hiddenRuns = [];
  for (let i = 0; i < 2; i++) {
    const { run } = await runInCopy({
      ...common,
      command: spec.hiddenTests,
      prepare: (copy) => {
        cpSync(spec.hidden, copy, { recursive: true, force: true });
        return {};
      },
    });
    hiddenRuns.push(run);
  }
  if (setUpFailed(hiddenRuns)) throw new Error('The set-up failed at the start, so the job cannot be proven.');
  const hiddenPassed = hiddenRuns.map((r) => r.ended === 'passed');
  if (hiddenPassed[0] !== hiddenPassed[1]) throw new Error('The job is unsteady: the hidden tests passed on one try at the start and failed on the other.');
  if (hiddenPassed[0]) throw new Error('The hidden tests already pass at the start, so they do not test the change.');

  mkdirSync(workDir, { recursive: true });
  const real = mkdtempSync(join(workDir, 'after-'));
  try {
    await writeEntries(clone, afterEntries, real, gitEnv);
    const results = [];
    for (let i = 0; i < 2; i++) {
      results.push(await gradeTests({ job: spec, folder: real, env, testLimitMs, workDir }));
    }
    for (const points of results) {
      if (setUpFailed(points.flatMap((p) => p.runs))) throw new Error('The set-up failed with the real change, so the job cannot be proven.');
    }
    for (const points of results) {
      const retried = points.filter((p) => p.passed && p.runs.length > 1).map((p) => p.name);
      if (retried.length) throw new Error(`The job is unsteady: with the real change the ${retried.join(' and ')} failed and then passed.`);
    }
    const [a, b] = results.map((points) => points.map((p) => p.passed));
    if (a.some((v, i) => v !== b[i])) throw new Error('The job is unsteady: the real change gave different results on two tries.');
    const bad = results[0].find((p) => !p.passed);
    if (bad) throw new Error(`The real change does not pass point ${bad.point} (${bad.name}): ${bad.reason}`);
  } finally {
    rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Turns one merged change in a clone into a job folder. Never writes in the clone. */
export async function collectJob(o) {
  const env = o.env ?? { PATH: process.env.PATH ?? '' };
  const clone = resolve(o.clone);
  const target = resolve(o.target);
  if (existsSync(target)) throw new Error(`The target folder already exists: ${o.target}`);
  const before = await resolveCommit(clone, o.before, env);
  const after = await resolveCommit(clone, o.after, env);
  if (before === after) throw new Error('The before and after commits are the same commit; they must differ.');
  if (!(await isAncestor(clone, before, after, env))) {
    throw new Error('The after commit must follow the before commit: before has to be an ancestor of after, and a different commit.');
  }
  const lowered = String(o.request).toLowerCase();
  for (const id of [before, after]) {
    if (lowered.includes(id.slice(0, 7))) throw new Error('The request holds a commit id; it must not give the answer away.');
  }
  if (LINK.test(o.request)) throw new Error('The request holds a link to the change; it must not give the answer away.');

  const changes = pairs(await gitRead(clone, ['diff', '--name-status', '-z', '--no-renames', before, after], env));
  const isTest = (p) => matchesTestFiles(p, o.testFiles);
  if (!changes.some(([, p]) => isTest(p))) throw new Error('The change touches no test file.');
  const deleted = changes.find(([s, p]) => s === 'D' && isTest(p));
  if (deleted) throw new Error(`The change deletes a test file: ${deleted[1]}`);
  if (changes.every(([, p]) => isTest(p))) throw new Error('The change has only test files, no change to the project itself.');

  const startEntries = await listTree(clone, before, env);
  const license = startEntries.map((e) => e.path).find((p) => !p.includes('/') && LICENSE_NAME.test(p));
  if (!license) throw new Error('The project has no licence file at its root.');

  const numstat = (await gitRead(clone, ['diff', '--numstat', '-z', '--no-renames', before, after], env)).toString('utf8');
  let files = 0;
  let lines = 0;
  for (const record of numstat.split('\0')) {
    if (!record) continue;
    const [added, removed, ...rest] = record.split('\t');
    if (isTest(rest.join('\t'))) continue;
    files += 1;
    lines += (Number(added) || 0) + (Number(removed) || 0);
  }
  const mergedAt = (await gitRead(clone, ['show', '-s', '--format=%cI', after], env)).toString('utf8').trim();
  let address = null;
  try {
    address = cleanAddress((await gitRead(clone, ['config', '--get', 'remote.origin.url'], env)).toString('utf8').trim());
  } catch {
    address = null;
  }
  const givesAway = requestGivesAway(o.request, address);
  if (givesAway) throw new Error(givesAway);
  for (const [name, commit] of [['before', before], ['after', after]]) {
    const submodules = await listSubmodules(clone, commit, env);
    if (submodules.length) throw new Error(`The ${name} commit holds a submodule (${submodules[0]}), which start/ would not have.`);
  }
  for (const [name, entries] of [['before', startEntries], ['after', await listTree(clone, after, env)]]) {
    const pointers = await findLfsPointers(clone, entries, env);
    if (pointers.length) throw new Error(`The ${name} commit holds a file that is only a Git LFS pointer (${pointers[0]}), so its real content is not in start/.`);
  }
  const source = { address, before, after, mergedAt, license, files, lines };

  const changed = new Set(changes.filter(([s, p]) => s !== 'D' && isTest(p)).map(([, p]) => p));
  const afterEntries = (await listTree(clone, after, env)).filter((e) => changed.has(e.path));

  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const building = join(parent, `.${basename(target)}-building-${process.pid}-${Date.now()}`);
  try {
    await writeEntries(clone, startEntries, join(building, 'start'), env);
    await writeEntries(clone, afterEntries, join(building, 'hidden'), env);
    const job = {
      id: o.id,
      kind: o.kind,
      size: o.size,
      request: o.request,
      oldTests: o.oldTests,
      hiddenTests: o.hiddenTests,
      testFiles: o.testFiles,
      setup: o.setup ?? [],
    };
    writeFileSync(join(building, 'job.json'), `${JSON.stringify(job, null, 2)}\n`);
    writeFileSync(join(building, 'source.json'), `${JSON.stringify(source, null, 2)}\n`);
    const spec = readJob(building);
    await proveJob({
      spec,
      env,
      testLimitMs: o.testLimitMs ?? 600000,
      workDir: o.workDir ?? tmpdir(),
      clone,
      afterEntries: await listTree(clone, after, env),
      gitEnv: env,
    });
    renameSync(building, target);
  } catch (error) {
    rmSync(building, { recursive: true, force: true });
    throw error;
  }
  return { folder: target, source };
}
