import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skipDirs = new Set(['.git', 'node_modules', 'fullshift-results', '.work', '.board-scratch']);

function skipped(name) {
  return skipDirs.has(name) || name.startsWith('.board-scratch') || name.startsWith('.env') || name.endsWith('.log');
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipped(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

function head(file, n) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

test('no file of the repository starts with a byte order mark', () => {
  const marked = [];
  for (const file of walk(root)) {
    const first = head(file, 8000);
    if (first.includes(0)) continue;
    if (first[0] === 0xef && first[1] === 0xbb && first[2] === 0xbf) {
      marked.push(relative(root, file).split(sep).join('/'));
    }
  }
  assert.deepEqual(marked, [], `files that start with a byte order mark:\n${marked.join('\n')}`);
});

test('bin/fullshift.mjs starts with exactly the node line and one line feed', () => {
  const bytes = readFileSync(join(root, 'bin', 'fullshift.mjs'));
  const want = Buffer.from('#!/usr/bin/env node\n');
  assert.deepEqual(bytes.subarray(0, want.length), want);
});
