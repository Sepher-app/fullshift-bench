import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isCodeHost, isPlainHostName } from './host-lists.mjs';
import { linksLeadingOutside } from './links.mjs';

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function commandList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmptyString);
}

/** Reads job.json in a job folder and refuses a missing or wrong field by its name. */
export function readJob(jobFolder) {
  const folder = resolve(jobFolder);
  let job;
  try {
    job = JSON.parse(readFileSync(join(folder, 'job.json'), 'utf8'));
  } catch {
    throw new Error(`job.json is missing or cannot be read in ${jobFolder}`);
  }
  if (job === null || typeof job !== 'object' || Array.isArray(job)) {
    throw new Error('job.json must hold one object');
  }
  for (const field of ['id', 'kind', 'request']) {
    if (!nonEmptyString(job[field])) throw new Error(`job.json field "${field}" must be a non-empty string`);
  }
  if (!['S', 'M', 'L'].includes(job.size)) throw new Error('job.json field "size" must be S, M or L');
  for (const field of ['oldTests', 'hiddenTests']) {
    if (!commandList(job[field])) {
      throw new Error(`job.json field "${field}" must be a non-empty list of strings: the program first, then its arguments`);
    }
  }
  if (!commandList(job.testFiles)) {
    throw new Error('job.json field "testFiles" must be a non-empty list of non-empty strings');
  }
  for (const pattern of job.testFiles) {
    const parts = pattern.split(/[\\/]/);
    if (/^([\\/]|[A-Za-z]:)/.test(pattern) || parts.includes('..')) {
      throw new Error(`job.json field "testFiles" has a pattern that is absolute or holds "..": ${pattern}`);
    }
  }
  const setup = job.setup === undefined ? [] : job.setup;
  if (!Array.isArray(setup) || !setup.every(commandList)) {
    throw new Error('job.json field "setup" must be a list of commands, each a non-empty list of non-empty strings: the program first, then its arguments (an empty list is allowed)');
  }
  const hosts = job.hosts === undefined ? [] : job.hosts;
  if (!Array.isArray(hosts) || !hosts.every(isPlainHostName)) {
    throw new Error('job.json field "hosts" must be a list of host names, each without a scheme, path, port or wildcard');
  }
  for (const host of hosts) {
    if (isCodeHost(host)) {
      throw new Error(`job.json field "hosts" names ${host}, a code host: the finished change can be read there, so it is never let through`);
    }
  }
  const start = join(folder, 'start');
  const hidden = join(folder, 'hidden');
  if (!isDir(start)) throw new Error('the job has no start folder (start/)');
  if (!isDir(hidden)) throw new Error('the job has no hidden folder (hidden/)');
  const outward = linksLeadingOutside(start);
  if (outward.length) {
    throw new Error(`the start folder has links that lead outside it: ${outward.join(', ')}`);
  }
  return {
    id: job.id,
    kind: job.kind,
    size: job.size,
    request: job.request,
    oldTests: job.oldTests,
    hiddenTests: job.hiddenTests,
    testFiles: job.testFiles,
    setup,
    hosts,
    folder,
    start,
    hidden,
  };
}

