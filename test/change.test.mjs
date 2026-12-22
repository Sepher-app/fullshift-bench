import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeChange } from '../runner/change.mjs';
import { scrubText, isTrace } from '../runner/tool-traces.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `change-${process.pid}`);

before(() => fs.mkdirSync(work, { recursive: true }));
after(() => fs.rmSync(work, { recursive: true, force: true }));

function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
}

function pair(name, start, tool) {
  const s = path.join(work, name, 'start');
  const t = path.join(work, name, 'tool');
  put(s, start);
  put(t, tool);
  return { s, t };
}

test('a changed, an added and a deleted file show in the diff with the right lines', () => {
  const { s, t } = pair(
    'basic',
    { 'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'bye\n' },
    { 'a.txt': 'one\nTWO\nthree\n', 'new.txt': 'hello\n' },
  );
  const diff = makeChange(s, t);
  assert.match(diff, /^--- a\/a\.txt$/m);
  assert.match(diff, /^\+\+\+ b\/a\.txt$/m);
  assert.match(diff, /^@@ /m);
  assert.match(diff, /^-two$/m);
  assert.match(diff, /^\+TWO$/m);
  assert.match(diff, /^\+hello$/m);
  assert.match(diff, /^-bye$/m);
  assert.ok(diff.indexOf('a.txt') < diff.indexOf('gone.txt'));
  assert.ok(diff.indexOf('gone.txt') < diff.indexOf('new.txt'));
  assert.equal(fs.readFileSync(path.join(t, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
});

test('two edits far apart in one file give two separate hunks with 3 lines of context', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
  const edited = lines.slice();
  edited[1] = 'X2';
  edited[17] = 'X18';
  const { s, t } = pair('hunks', { 'f.txt': lines.join('\n') + '\n' }, { 'f.txt': edited.join('\n') + '\n' });
  const diff = makeChange(s, t);
  const heads = diff.split('\n').filter((l) => l.startsWith('@@'));
  assert.deepEqual(heads, ['@@ -1,5 +1,5 @@', '@@ -15,6 +15,6 @@']);
  assert.match(diff, /^ l15$/m);
  assert.doesNotMatch(diff, /^ l14$/m);
});

test('mixed inserts and deletes give a minimal diff', () => {
  const { s, t } = pair(
    'mixed',
    { 'm.txt': 'a\nb\nc\nd\ne\nf\ng\nh\n' },
    { 'm.txt': 'b\nc\nx\nd\nf\ng\ny\nh\nz\n' },
  );
  const diff = makeChange(s, t);
  const body = diff.split('\n').filter((l) => /^[-+][^-+]/.test(l) || /^[-+]$/.test(l));
  assert.deepEqual(body, ['-a', '+x', '-e', '+y', '+z']);
});

test('tool folders and tool signature lines never reach the diff', () => {
  const { s, t } = pair(
    'traces',
    { 'a.txt': 'x\n' },
    {
      'a.txt': 'x\ny\n',
      '.claude/settings.json': '{"secret":"claude"}\n',
      '.sepher/note.md': 'sepher notes\n',
      'b.txt': 'ok\nCo-Authored-By: Claude <noreply@example.com>\nGenerated with OpenCode\nend\n',
    },
  );
  const diff = makeChange(s, t);
  assert.match(diff, /^\+y$/m);
  assert.match(diff, /^\+ok$/m);
  assert.match(diff, /^\+end$/m);
  assert.doesNotMatch(diff, /settings\.json/);
  assert.doesNotMatch(diff, /\.sepher/);
  assert.doesNotMatch(diff, /co-authored/i);
  assert.doesNotMatch(diff, /generated with/i);
  assert.doesNotMatch(diff, /opencode/i);
});

const names = [
  'Claude Code', 'claude-code', 'claude_code', 'ClaudeCode', 'Sepher', 'T3 Code', 't3code',
  'Agent Orchestrator', 'agent-orchestrator', 'OpenCode', 'opencode', 'Cline', 'pi-coding-agent',
];
for (const name of names) {
  test(`the name ${name} in a comment becomes [tool]`, () => {
    const out = scrubText(`// made by ${name} today\n`);
    assert.ok(out.includes('[tool]'), out);
    assert.ok(!out.toLowerCase().includes(name.toLowerCase()), out);
  });
}

test('Pi as a whole word is replaced but Math.PI and math.pi stay', () => {
  assert.ok(scrubText('Pi wrote this').includes('[tool]'));
  assert.equal(scrubText('x = Math.PI * 2; y = math.pi'), 'x = Math.PI * 2; y = math.pi');
});

test('isTrace tells tool folders from ordinary paths', () => {
  assert.equal(isTrace('.claude/settings.json'), true);
  assert.equal(isTrace('.sepher'), true);
  assert.equal(isTrace('opencode.json'), true);
  assert.equal(isTrace('src/main.js'), false);
});
