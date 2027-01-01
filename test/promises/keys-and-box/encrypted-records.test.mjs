// Promises for the encrypted records (runner/seal.mjs). PROMISES.md lists them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFile, seal, sealFolder, unseal } from '../../../runner/seal.mjs';
import { madeUp } from './made-up.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const work = resolve(here, '..', '..', '.work', `encrypted-records-${process.pid}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
test.after(() => rmSync(work, { recursive: true, force: true }));

const SECRET = 'a-made-up-secret-for-the-records';
const REFUSED = /cannot be opened|not an encrypted/;

// the smallest sealed folder there is: one empty file with a name of one letter
function smallSealed(name) {
  const dir = join(work, name);
  mkdirSync(join(dir, 'in'), { recursive: true });
  writeFileSync(join(dir, 'in', 'a'), '');
  const file = join(dir, 'sealed.bin');
  sealFolder(join(dir, 'in'), file, SECRET);
  return { file, bytes: readFileSync(file), target: join(dir, 'out') };
}

test('A sealed file with any byte changed, cut off or added is refused and writes nothing', { timeout: 60000 }, () => {
  const { file, bytes, target } = smallSealed('bytes');
  const made = madeUp(1);
  const refused = (changed, what) => {
    writeFileSync(file, changed);
    assert.throws(() => openFile(file, target, SECRET), REFUSED, what);
    assert.ok(!existsSync(target), `${what}: something was written`);
  };
  let changes = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    const changed = Buffer.from(bytes);
    changed[at] ^= 1 << made.number(0, 7);
    refused(changed, `byte ${at} of ${bytes.length} changed`);
    changes += 1;
  }
  for (let length = 0; length < bytes.length; length += 1) refused(bytes.subarray(0, length), `cut to ${length} bytes`);
  for (const more of [1, 2, 16, 64]) {
    const added = Buffer.from(Array.from({ length: more }, () => made.number(0, 255)));
    refused(Buffer.concat([bytes, added]), `${more} bytes added`);
    refused(Buffer.concat([bytes, Buffer.alloc(more)]), `${more} zero bytes added`);
  }
  // head 8, salt 16, nonce 12, tag 16 and a body: every part was reached
  assert.ok(changes === bytes.length && bytes.length > 52, `the file has no body: ${bytes.length} bytes`);
  writeFileSync(file, bytes);
  assert.equal(openFile(file, target, SECRET), 1, 'the unchanged file must open');
});

test('A sealed file never opens with a records secret other than the one that sealed it', { timeout: 60000 }, () => {
  const { file, target } = smallSealed('secrets');
  const made = madeUp(2);
  const at = () => made.number(0, SECRET.length - 1);
  const put = (i, drop, text) => SECRET.slice(0, i) + text + SECRET.slice(i + drop);
  const kinds = {
    'one letter changed': () => {
      const i = at();
      return put(i, 1, made.pick([...'abcdefghijklmnopqrstuvwxyz'].filter((c) => c !== SECRET[i])));
    },
    capitals: () => {
      let i = at();
      while (!/[a-z]/.test(SECRET[i])) i = at();
      return made.pick([SECRET.toUpperCase(), put(i, 1, SECRET[i].toUpperCase())]);
    },
    'a space added': () => made.pick([` ${SECRET}`, `${SECRET} `, put(at(), 0, ' ')]),
    'cut short': () => made.pick([SECRET.slice(0, at()), SECRET.slice(1 + at()), SECRET.slice(0, -1)]),
    longer: () => SECRET + made.pick([made.text(made.number(1, 60)), SECRET, '\n', '\r\n']),
  };
  const tried = {};
  for (const [kind, make] of Object.entries(kinds)) {
    for (let i = 0; i < 8; i += 1) {
      const other = make();
      assert.notEqual(other, SECRET);
      assert.throws(() => openFile(file, target, other), REFUSED, `${kind}: ${JSON.stringify(other)}`);
      assert.ok(!existsSync(target), `${kind}: something was written`);
      tried[kind] = (tried[kind] ?? 0) + 1;
    }
  }
  assert.deepEqual(Object.values(tried), [8, 8, 8, 8, 8]);
  assert.equal(openFile(file, target, SECRET), 1, 'the right secret must open it');
});

test('The test command of the project runs the promises along with the other tests', { timeout: 10000 }, () => {
  const root = resolve(here, '..', '..', '..');
  const command = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.test;
  const patterns = command.replace(/^node\s+/, '').split(/\s+/).filter((word) => !word.startsWith('-'));
  const run = patterns.flatMap((word) => globSync(word.replaceAll('"', ''), { cwd: root })).map((path) => path.replaceAll('\\', '/'));
  for (const file of ['test/promises/keys-and-box/encrypted-records.test.mjs', 'test/score.test.mjs']) {
    assert.ok(run.includes(file), `npm test does not run ${file}: ${command}`);
  }
});

// every folder and file under a folder, with the content of the files, leaving one subtree out
function listing(dir, without, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (path === without) return [];
    const name = path.slice(base.length);
    return entry.isDirectory() ? [`${name}/`, ...listing(path, without, base)] : [`${name}=${readFileSync(path, 'utf8')}`];
  }).sort();
}

const sealList = (file, paths) => {
  const files = paths.map((path) => ({ path, data: Buffer.from(`content of ${path}`).toString('base64') }));
  writeFileSync(file, seal(Buffer.from(JSON.stringify({ files })), SECRET));
};

test('No path written inside a sealed file ever makes opening it write outside the folder it is opened into', { timeout: 60000 }, () => {
  const made = madeUp(3);
  const file = join(work, 'paths.bin');
  const outer = join(work, 'paths');
  // the target lies eight folders down, so even a broken copy cannot climb out of the outer folder
  const deep = join(outer, '1', '2', '3', '4', '5', '6', '7', '8');
  const target = join(deep, 'target');
  const fresh = () => {
    rmSync(outer, { recursive: true, force: true });
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'kept'), 'kept');
  };
  const word = () => made.text(made.number(1, 6));
  const slash = () => made.pick(['/', '\\']);
  const ups = (count, by) => `..${by}`.repeat(count);
  const drive = parse(outer).root.slice(0, 2); // "C:" on Windows
  const noDrive = [...'QXZJY'].find((letter) => !existsSync(`${letter}:\\`));
  const fullInside = () => join(made.pick([outer, deep]), made.pick([word(), 'kept']));

  // these lead outside on every system, so each of them must be refused
  const leaving = {
    up: () => ups(made.number(1, 8), '/') + made.pick([word(), 'kept']),
    'up after going down': () => {
      const down = made.number(1, 4);
      return `${`${word()}/`.repeat(down)}${ups(down + made.number(1, 8), '/')}${word()}`;
    },
    'sister folder': () => `../target${made.pick(['2', '-old', '.bak', word()])}/${word()}`,
    'full path': () => fullInside(),
  };
  // what these mean depends on the system: they only must not get out
  const odd = {
    'both slashes': () => {
      const by = slash();
      return `${made.pick(['', `${word()}${slash()}`])}${ups(made.number(1, 7), by)}${word()}`;
    },
    'full path, other slashes': () => fullInside().replaceAll('\\', '/'),
    'from the root': () => fullInside().slice(drive.startsWith('/') ? 0 : drive.length).replaceAll('/', slash()),
    'drive letter': () => made.pick([`${drive}${word()}`, `${noDrive}:${word()}`, `${noDrive}:${slash()}${word()}`, `\\\\?\\${fullInside()}`]),
  };
  const nothing = ['', '.', './', '..', '../', '...', `${word()}/..`, 'target/..', '../target', '../target/', target];

  const cases = [
    ...Object.entries(leaving).flatMap(([kind, make]) => Array.from({ length: 8 }, () => ({ kind, path: make(), leaves: true }))),
    ...Object.entries(odd).flatMap(([kind, make]) => Array.from({ length: 4 }, () => ({ kind, path: make() }))),
    ...nothing.map((path) => ({ kind: 'empty or dots', path })),
  ];
  let refused = 0;
  for (const { kind, path, leaves } of cases) {
    const what = `${kind}: ${JSON.stringify(path)}`;
    fresh();
    const before = listing(outer, target);
    sealList(file, [path]);
    let error;
    try {
      openFile(file, target, SECRET);
    } catch (e) {
      error = e;
    }
    assert.deepEqual(listing(outer, target), before, `${what} wrote outside the folder`);
    if (leaves) {
      assert.ok(error, `${what} was not refused`);
      refused += 1;
    }
  }
  assert.equal(refused, 32);

  // not refusing everything: good paths really arrive, where they say
  fresh();
  const good = Array.from({ length: 100 }, (_, i) =>
    `${made.pick(['', 'a/', 'a/b/c/', 'with space/', '.hidden/', 'dots..in/', 'x/../', 'ü/'])}${i}-${word()}${made.pick(['', '.json', '..', ' x'])}x`);
  sealList(file, good);
  assert.equal(openFile(file, target, SECRET), good.length);
  for (const path of good) assert.equal(readFileSync(join(target, path), 'utf8'), `content of ${path}`, path);
});
