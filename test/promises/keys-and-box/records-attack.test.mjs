// Promises for the encrypted records (runner/seal.mjs) that came out of the attack on them.
// wrong/records.mjs holds the wrong versions each of them was seen to fail on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY_ENV, MIN_SECRET_CHARS, openFile, sealFolder, secretFrom } from '../../../runner/seal.mjs';
import { madeUp } from './made-up.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const work = resolve(here, '..', '..', '.work', `records-attack-${process.pid}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
test.after(() => rmSync(work, { recursive: true, force: true }));

const SECRET = 'a-made-up-secret-for-the-records';

// every file under a folder by its path, with its bytes
function bytesOf(dir) {
  return new Map(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(dir.length), readFileSync(path)];
  }));
}

test('Every file of a sealed folder comes back with its name and its bytes, whatever it is called, holds or weighs and however many there are', { timeout: 60000 }, () => {
  const made = madeUp(4);
  const from = join(work, 'whole', 'in');
  const everyByte = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const special = {
    empty: '',
    'every-byte.bin': everyByte,
    'no-text/cut-sign': Buffer.from([0xe2, 0x82]),
    'no-text/mark-and-lines.txt': '\ufeffone\r\ntwo\n\n',
    '.hidden': 'hidden',
    '.hidden-folder/file': 'in a hidden folder',
    'run-1/.git/HEAD': 'hidden below the first folder',
    'run-1/node_modules/a/index.js': 'a folder others pass over',
    'run-1/run.log': 'a log',
    'a/b/c/d/e/f/g/deep': 'deep',
    'With Capitals/README.MD': 'capitals',
    'ü and spaces/日本 file': 'other letters',
    [`${'long-name-'.repeat(12)}.json`]: '{}',
    'big.log': Buffer.alloc(11 * 1024 * 1024, everyByte),
  };
  // well beyond a first page of a hundred; a thousand files would take three seconds more
  const many = Array.from({ length: 300 }, (_, i) => [`many/${i % 7}/${i}-${made.text(4)}`, `${i}`]);
  const all = [...Object.entries(special), ...many];
  for (const folder of new Set(all.map(([path]) => dirname(join(from, path))))) mkdirSync(folder, { recursive: true });
  for (const [path, data] of all) writeFileSync(join(from, path), data);

  const file = join(work, 'whole', 'sealed.bin');
  const target = join(work, 'whole', 'out');
  assert.equal(sealFolder(from, file, SECRET), all.length, 'the number of files sealed');
  assert.equal(openFile(file, target, SECRET), all.length, 'the number of files opened');
  const before = bytesOf(from);
  const after = bytesOf(target);
  assert.equal(before.size, 314);
  assert.deepEqual([...before.keys()].filter((path) => !after.has(path)), [], 'these files are lost');
  assert.equal(after.size, before.size, 'files nobody sealed came out');
  for (const [path, data] of before) assert.ok(after.get(path).equals(data), `${path} came back with other bytes`);
});

test('The same records sealed again never give the same encrypted bytes, neither in one run nor in the next', { timeout: 20000 }, async () => {
  // whoever holds two files made with one key and one nonce can read what differs between them
  const dir = join(work, 'again');
  mkdirSync(join(dir, 'in'), { recursive: true });
  writeFileSync(join(dir, 'in', 'record.json'), 'x'.repeat(6000));
  // loading the module anew stands for the next run: it remembers nothing of the one before
  const code = new URL('../../../runner/seal.mjs', import.meta.url);
  const sealed = [];
  for (const run of ['first', 'second']) {
    const { sealFolder: sealAgain } = await import(`${code}?${run}`);
    for (const time of [1, 2]) {
      const file = join(dir, `${run}-${time}.bin`);
      sealAgain(join(dir, 'in'), file, SECRET);
      sealed.push({ name: `run ${run}, file ${time}`, bytes: readFileSync(file) });
    }
  }
  let pairs = 0;
  for (const [i, a] of sealed.entries()) {
    for (const b of sealed.slice(i + 1)) {
      const same = a.bytes.filter((byte, at) => byte === b.bytes[at]).length;
      // by chance one byte in 256 is the same; a fixed head adds a few
      assert.ok(same < a.bytes.length / 10, `${a.name} and ${b.name} share ${same} of ${a.bytes.length} bytes`);
      pairs += 1;
    }
  }
  assert.equal(pairs, 6);
});

test('Sealing or opening that cannot read or write a file ends with an error, never with a number of files', { timeout: 20000 }, () => {
  const dir = join(work, 'failing');
  const from = join(dir, 'in');
  mkdirSync(from, { recursive: true });
  for (const name of ['a', 'b', 'c']) writeFileSync(join(from, name), name);
  const file = join(dir, 'sealed.bin');
  assert.equal(sealFolder(from, file, SECRET), 3);
  // a folder that stands where a file must go cannot be written over on any system, not even by root
  mkdirSync(join(dir, 'taken', 'b'), { recursive: true });
  mkdirSync(join(dir, 'taken.bin'));
  const failing = {
    'one of three files cannot be written': () => openFile(file, join(dir, 'taken'), SECRET),
    'the target is a file': () => openFile(file, join(from, 'a'), SECRET),
    'the sealed file is not there': () => openFile(join(dir, 'missing.bin'), join(dir, 'out'), SECRET),
    'the folder to seal is not there': () => sealFolder(join(dir, 'missing'), join(dir, 'new.bin'), SECRET),
    'the sealed file cannot be written': () => sealFolder(from, join(dir, 'taken.bin'), SECRET),
  };
  for (const [what, act] of Object.entries(failing)) assert.throws(act, Error, what);
  assert.ok(!existsSync(join(dir, 'new.bin')), 'a folder that is not there was sealed');
});

test('A records secret that is missing or too short is refused, a longer one is taken whole, and no error shows any of it', { timeout: 20000 }, () => {
  const made = madeUp(5);
  const word = (length) => made.text(length, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  // four signs in a row are never there by chance
  const shows = (error, secret) => Array.from({ length: Math.max(0, secret.length - 3) }, (_, i) => secret.slice(i, i + 4))
    .some((piece) => `${error.message}\n${error.cause?.message}`.includes(piece));
  const refusal = (act, what) => {
    let error;
    assert.throws(act, (e) => { error = e; return e instanceof Error; }, `${what} was not refused`);
    return error;
  };
  assert.equal(MIN_SECRET_CHARS, 20);
  assert.match(refusal(() => secretFrom({}), 'no secret').message, new RegExp(KEY_ENV));
  for (let length = 0; length < 20; length += 1) {
    const secret = word(length);
    const error = refusal(() => secretFrom({ [KEY_ENV]: secret }), `a secret of ${length} characters`);
    assert.match(error.message, new RegExp(KEY_ENV));
    assert.ok(!shows(error, secret), `the error shows the secret of ${length} characters: ${error.message}`);
  }
  for (const length of [20, 21, 32, 33, 64, 65, 200, 5000]) {
    const secret = word(length);
    assert.equal(secretFrom({ [KEY_ENV]: secret }), secret, `a secret of ${length} characters`);
  }
  // the secret that does not open a file is often the right one of another file
  const dir = join(work, 'shown');
  mkdirSync(join(dir, 'in'), { recursive: true });
  writeFileSync(join(dir, 'in', 'a'), '');
  const file = join(dir, 'sealed.bin');
  const target = join(dir, 'out');
  sealFolder(join(dir, 'in'), file, SECRET);
  const other = word(40);
  const error = refusal(() => openFile(file, target, other), 'another secret');
  assert.ok(!shows(error, other), `the error shows the secret: ${error.message}`);
});
