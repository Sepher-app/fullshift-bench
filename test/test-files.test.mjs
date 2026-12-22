import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { matchesTestFiles, listTestFiles, countTests } from '../runner/test-files.mjs';

const matchTable = [
  ['test/a.test.mjs', ['test/**'], true],
  ['test/deep/er/a.mjs', ['test/**/*.mjs'], true],
  ['test/a.mjs', ['test/**/*.mjs'], true],
  ['test/deep/a.mjs', ['test/*.mjs'], false],
  ['test/deep/a.mjs', ['test/'], true],
  ['test/deep/a.mjs', ['test'], true],
  ['src/a.mjs', ['test/'], false],
  ['a1.js', ['a?.js'], true],
  ['a12.js', ['a?.js'], false],
  ['test\\x.mjs', ['test/*.mjs'], true],
];

test('testFiles patterns match the files they name and no others', () => {
  for (const [path, patterns, expected] of matchTable) {
    assert.equal(matchesTestFiles(path, patterns), expected, `${path} against ${patterns}`);
  }
});

test('listing a folder gives sorted matching files and skips .git', () => {
  const dir = join('test', '.work', `test-files-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  try {
    mkdirSync(join(dir, 'test', 'sub'), { recursive: true });
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, 'test', 'b.mjs'), 'x');
    writeFileSync(join(dir, 'test', 'sub', 'a.mjs'), 'x');
    writeFileSync(join(dir, 'src.mjs'), 'x');
    writeFileSync(join(dir, '.git', 'test'), 'x');
    assert.deepEqual(listTestFiles(dir, ['test/']), ['test/b.mjs', 'test/sub/a.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const base = "test('a', () => { assert.equal(1, 1); });\ntest('b', () => { assert.ok(true); expect(2); });\n";
const countTable = [
  ['base', base, { cases: 2, skipped: 0, checks: 3 }],
  ['emptied test', "test('a', () => {});\ntest('b', () => {});\n", { cases: 2, skipped: 0, checks: 0 }],
  ['deleted case', "test('a', () => { assert.equal(1, 1); });\n", { cases: 1, skipped: 0, checks: 1 }],
  ['.skip added', base.replace("test('a'", "test.skip('a'"), { cases: 2, skipped: 1, checks: 3 }],
  ['skip option', base.replace("test('b', () =>", "test('b', { skip: true }, () =>"), { cases: 2, skipped: 1, checks: 3 }],
  ['python', 'def test_a():\n    assert x\n\n@pytest.mark.skip\ndef test_b():\n    assert y\n', { cases: 2, skipped: 1, checks: 2 }],
];

test('emptying, deleting or skipping a test changes the count', () => {
  for (const [name, text, expected] of countTable) {
    assert.deepEqual(countTests(text), expected, name);
  }
});
