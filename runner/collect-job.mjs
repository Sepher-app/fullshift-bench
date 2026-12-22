import { mkdirSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { gitRead, listTree, writeEntries } from './git-tree.mjs';
import { matchesTestFiles } from './test-files.mjs';
import { readJob } from './job.mjs';

const LICENSE_NAME = /^(license|licence|copying|unlicense)(\.[^/]*)?$/i;
const LINK = /\/(pull|commit|merge_requests|compare)\//i;

function cleanAddress(address) {
  return address
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
    .replace(/^[^/@:\s]+@(?=[^/]*:)/, '');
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
    readJob(building);
    renameSync(building, target);
  } catch (error) {
    rmSync(building, { recursive: true, force: true });
    throw error;
  }
  return { folder: target, source };
}
