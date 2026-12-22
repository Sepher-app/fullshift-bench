import { mkdirSync, writeFileSync, symlinkSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startProgram, endTree } from './process.mjs';

/** Runs one read-only git command in the clone and returns its stdout as a Buffer. */
export async function gitRead(clone, args, env, input) {
  const child = startProgram('git', args, { cwd: clone, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });
  const out = [];
  const err = [];
  child.stdout.on('data', (d) => out.push(d));
  child.stderr.on('data', (d) => err.push(d));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const code = await new Promise((done) => {
    child.on('error', () => done(-1));
    child.on('close', done);
  });
  await endTree(child);
  if (code !== 0) {
    const reason = Buffer.concat(err).toString('utf8').trim();
    throw new Error(`git ${args[0]} failed: ${reason}`);
  }
  return Buffer.concat(out);
}

/** The files of a commit: [{ mode, sha, path }], without submodules. */
export async function listTree(clone, commit, env) {
  const raw = (await gitRead(clone, ['ls-tree', '-r', '-z', commit], env)).toString('utf8');
  const entries = [];
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, sha] = record.slice(0, tab).split(' ');
    if (type !== 'blob') continue;
    entries.push({ mode, sha, path: record.slice(tab + 1) });
  }
  return entries;
}

/** The paths of the submodules a commit holds. */
export async function listSubmodules(clone, commit, env) {
  const raw = (await gitRead(clone, ['ls-tree', '-r', '-z', commit], env)).toString('utf8');
  const paths = [];
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (record.slice(0, tab).split(' ')[1] === 'commit') paths.push(record.slice(tab + 1));
  }
  return paths;
}

const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n(?:[^\n]*\n)*?oid sha256:[0-9a-f]{64}/;

/** The paths of files (from listTree) whose whole content is a Git LFS pointer. */
export async function findLfsPointers(clone, entries, env) {
  const files = entries.filter((e) => e.mode !== '120000');
  if (files.length === 0) return [];
  const sizes = (await gitRead(clone, ['cat-file', '--batch-check'], env, files.map((e) => `${e.sha}\n`).join(''))).toString('utf8').split('\n');
  const small = files.filter((e, i) => Number(sizes[i].split(' ')[2]) <= 1024);
  if (small.length === 0) return [];
  const raw = await gitRead(clone, ['cat-file', '--batch'], env, small.map((e) => `${e.sha}\n`).join(''));
  const found = [];
  let at = 0;
  for (const entry of small) {
    const eol = raw.indexOf(0x0a, at);
    const size = Number(raw.subarray(at, eol).toString('utf8').split(' ')[2]);
    const content = raw.subarray(eol + 1, eol + 1 + size).toString('utf8');
    at = eol + 1 + size + 1;
    if (LFS_POINTER.test(content)) found.push(entry.path);
  }
  return found;
}

/** Writes the given entries (from listTree) into a folder, keeping executable bits and symbolic links. */
export async function writeEntries(clone, entries, folder, env) {
  mkdirSync(folder, { recursive: true });
  if (entries.length === 0) return;
  const raw = await gitRead(clone, ['cat-file', '--batch'], env, entries.map((e) => `${e.sha}\n`).join(''));
  let at = 0;
  for (const entry of entries) {
    const eol = raw.indexOf(0x0a, at);
    const [, type, size] = raw.subarray(at, eol).toString('utf8').split(' ');
    if (type !== 'blob') throw new Error(`git did not give the file ${entry.path}`);
    const start = eol + 1;
    const content = raw.subarray(start, start + Number(size));
    at = start + Number(size) + 1;
    const file = join(folder, ...entry.path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    if (entry.mode === '120000') {
      try {
        symlinkSync(content.toString('utf8'), file);
      } catch {
        writeFileSync(file, content);
      }
    } else {
      writeFileSync(file, content);
      if (entry.mode === '100755') chmodSync(file, 0o755);
    }
  }
}
