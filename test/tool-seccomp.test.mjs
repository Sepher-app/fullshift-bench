import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jsonPath = path.join(root, 'docker', 'tool-seccomp.json');
const mdPath = path.join(root, 'docker', 'tool-seccomp.md');

const SEVEN = ['clone', 'clone3', 'unshare', 'setns', 'mount', 'umount2', 'pivot_root'];
const WS = String.raw`\s*`;
const names = SEVEN.map((n) => `"${n}"`).join(String.raw`\s*,\s*`);
const block = String.raw`\{\s*"names"\s*:\s*\[\s*${names}\s*\]\s*,\s*"action"\s*:\s*"SCMP_ACT_ALLOW"\s*\}`;

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// The original text: the profile with the one added block cut out.
// The block may sit in the middle (trailing comma) or at the end (leading comma).
function originalCandidates(text) {
  return [
    new RegExp(`${WS}${block}${WS},`),
    new RegExp(`,${WS}${block}`),
  ]
    .map((re) => text.replace(re, ''))
    .filter((t, i) => t !== text);
}

function load() {
  assert.ok(existsSync(jsonPath), 'docker/tool-seccomp.json must exist');
  assert.ok(existsSync(mdPath), 'docker/tool-seccomp.md must exist');
  const text = readFileSync(jsonPath, 'utf8');
  const md = readFileSync(mdPath, 'utf8');
  return { text, md, profile: JSON.parse(text) };
}

test('the tool profile text is Docker\'s original with the one block cut out, matching the sha256 written in tool-seccomp.md', () => {
  const { text, md } = load();
  const hashes = md.match(/\b[0-9a-f]{64}\b/g) ?? [];
  assert.ok(hashes.length > 0, 'tool-seccomp.md must write the sha256 of the original');
  const cands = originalCandidates(text);
  assert.ok(cands.length > 0, 'the added block was not found in the profile');
  assert.ok(
    cands.some((c) => hashes.includes(sha(c))),
    'the profile without the added block must hash to the sha256 in tool-seccomp.md',
  );
});

test('the tool profile is Docker\'s own with only the seven wall calls added', () => {
  const { text, profile } = load();
  const orig = originalCandidates(text).map((c) => JSON.parse(c))[0];
  assert.ok(orig, 'the added block was not found in the profile');
  const { syscalls: origCalls, ...origRest } = orig;
  const { syscalls, ...rest } = profile;
  assert.deepEqual(rest, origRest, 'defaultAction, archMap and other top-level fields are unchanged');
  assert.equal(syscalls.length, origCalls.length + 1, 'exactly one rule is added');
  const added = syscalls.filter(
    (r) => r.names.length === SEVEN.length && SEVEN.every((n) => r.names.includes(n)) && r.action === 'SCMP_ACT_ALLOW',
  );
  assert.equal(added.length, 1);
  assert.deepEqual([...added[0].names].sort(), [...SEVEN].sort());
  assert.equal(added[0].includes, undefined);
  assert.equal(added[0].excludes, undefined);
  assert.deepEqual(syscalls.filter((r) => r !== added[0]), origCalls, 'every original rule is still there, in order');
});

test('the tool profile has no rule that allows the kernel key calls keyctl, add_key and request_key', () => {
  const { profile } = load();
  assert.notEqual(profile.defaultAction, 'SCMP_ACT_ALLOW');
  for (const call of ['keyctl', 'add_key', 'request_key']) {
    const allowed = profile.syscalls.filter((r) => r.action === 'SCMP_ACT_ALLOW' && r.names.includes(call));
    assert.deepEqual(allowed, [], `${call} must stay refused`);
  }
});

test('the source address, the exact tag and the commit are written in tool-seccomp.md, and no file starts with a byte order mark', () => {
  const { md } = load();
  assert.match(md, /github\.com\/moby\/profiles/);
  assert.match(md, /seccomp\/v\d+\.\d+\.\d+/);
  assert.match(md, /\b[0-9a-f]{40}\b/, 'the commit the tag points at');
  for (const p of [jsonPath, mdPath]) {
    const b = readFileSync(p);
    assert.ok(!(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf), `${p} starts with a BOM`);
  }
});
