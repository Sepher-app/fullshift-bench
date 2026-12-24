// The tool image has bubblewrap and socat, and the README says plainly that the box is more open.
// Reads files only: no Docker, no child program, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), 'utf8');
const BOM = '\uFEFF';

test('the base tool image installs bubblewrap and socat in its apt-get line, before the connector packages', () => {
  const lines = read('docker', 'tool.Dockerfile').split(/\r?\n/);
  const aptIndex = lines.findIndex((l) => /apt-get install/.test(l));
  const argIndex = lines.findIndex((l) => /^ARG PACKAGES\b/.test(l));
  assert.notEqual(aptIndex, -1, 'an apt-get install line exists');
  assert.notEqual(argIndex, -1, 'the ARG PACKAGES line exists');
  assert.ok(aptIndex < argIndex, 'the apt-get install line comes before ARG PACKAGES');
  const words = lines[aptIndex].split(/\s+/);
  assert.ok(words.includes('bubblewrap'), 'the apt-get install line names bubblewrap');
  assert.ok(words.includes('socat'), 'the apt-get install line names socat');
});

test('the README section for people at home says the box is more open than Docker\'s own and names the seccomp file', () => {
  const text = read('README.md');
  const start = text.indexOf('## Run it at home');
  const end = text.indexOf('**How it is built.**');
  assert.ok(start !== -1, 'the README has the section Run it at home');
  assert.ok(end > start, 'the section ends before How it is built');
  const section = text.slice(start, end);
  assert.match(section, /docker\/tool-seccomp\.json/, 'the section names docker/tool-seccomp.json');
  assert.match(section, /more open than Docker's own/, 'the section says the box is more open than Docker\'s own');
});

test('the user fullshift has the fixed number 64001 for user and group, never a number a person has', () => {
  const text = read('docker', 'tool.Dockerfile');
  assert.match(text, /groupadd\s+(?:--gid|-g)\s+64001\s+fullshift/);
  assert.match(text, /useradd\b[^\n]*(?:--uid|-u)\s+64001\b[^\n]*(?:--gid|-g)\s+64001\b[^\n]*\bfullshift\b/);
});

test('neither the tool Dockerfile nor the README starts with a byte order mark', () => {
  assert.ok(!read('docker', 'tool.Dockerfile').startsWith(BOM), 'tool.Dockerfile has no BOM');
  assert.ok(!read('README.md').startsWith(BOM), 'README.md has no BOM');
});

test('the tool is installed by a user of its own under /opt, never as root, and its folder is last in PATH', () => {
  const lines = read('docker', 'tool.Dockerfile').split(/\r?\n/);
  const users = lines.map((l, i) => [/^USER\s+(\S+)/.exec(l)?.[1], i]).filter(([u]) => u);
  const userAt = (i) => users.filter(([, at]) => at < i).at(-1)?.[0] ?? 'root';
  for (const word of ['npm install', 'node /fullshift-build/fetch.mjs']) {
    const at = lines.findIndex((l) => l.startsWith('RUN') && l.includes(word));
    assert.notEqual(at, -1, word);
    assert.equal(userAt(at), 'fullshift-build', word);
  }
  assert.ok(lines.some((l) => l.includes('npm install -g --prefix /opt/fullshift-tools ')));
  assert.deepEqual(users.map(([u]) => u), ['fullshift-build', 'fullshift'], 'no step after the tool is installed runs as root');
  assert.match(lines.find((l) => l.startsWith('ENV PATH=')), /:\/opt\/fullshift-tools\/bin$/);
});
