// Promises for the product archive (runner/product.mjs). PROMISES.md lists them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fetchProduct, readTar } from '../../../runner/product.mjs';
import { madeUp } from './made-up.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const work = resolve(here, '..', '..', '.work', `product-archive-${process.pid}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
test.after(() => rmSync(work, { recursive: true, force: true }));

const FILE = 'tool-linux-x64.tar.gz';
const PRODUCT = { url: 'https://feed.example.test/v1/', x64: FILE, arm64: 'tool-linux-arm64.tar.gz' };
const outer = join(work, 'outer');
// the target lies eight folders down, so even a broken copy cannot climb out of the outer folder
const deep = join(outer, '1', '2', '3', '4', '5', '6', '7', '8');
const target = join(deep, 'target');

const KEPT = 'kept beside the folder';

/** An outer folder with one file beside the target. Made anew only when the case before left something in the target. */
function fresh() {
  if (existsSync(deep) && !existsSync(target)) return;
  rmSync(outer, { recursive: true, force: true });
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'kept'), KEPT);
}

// every folder and file under a folder, with the content of the files, leaving one subtree out
function listing(dir, without, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (path === without) return [];
    const name = path.slice(base.length).replaceAll('\\', '/');
    return entry.isDirectory() ? [`${name}/`, ...listing(path, without, base)] : [`${name}=${readFileSync(path, 'utf8')}`];
  }).sort();
}
const untouched = ['/1/', '/1/2/', '/1/2/3/', '/1/2/3/4/', '/1/2/3/4/5/', '/1/2/3/4/5/6/', '/1/2/3/4/5/6/7/', '/1/2/3/4/5/6/7/8/', `/1/2/3/4/5/6/7/8/kept=${KEPT}`];
const assertNothingOutside = (what) => assert.deepEqual(listing(outer, target), untouched, `${what} wrote outside the folder`);
const isEmpty = () => !existsSync(target) || readdirSync(target).length === 0;

// one header of a tar file with its data; a field that is too long is a fault of the test, never cut
function block({ name = 'short', type = '0', link = '', prefix = '', data = '' }) {
  const head = Buffer.alloc(512);
  const put = (text, at, room) => {
    const bytes = Buffer.from(text);
    assert.ok(bytes.length <= room, `too long for its field: ${text}`);
    bytes.copy(head, at);
  };
  const body = Buffer.from(data);
  const octal = (value, room) => value.toString(8).padStart(room - 1, '0');
  put(name, 0, 100);
  put(octal(0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(body.length, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  put(' '.repeat(8), 148, 8);
  put(type, 156, 1);
  put(link, 157, 100);
  put('ustar', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  put(`${octal(head.reduce((sum, byte) => sum + byte, 0), 7)}\0 `, 148, 8);
  return Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tar = (blocks) => Buffer.concat([...blocks, Buffer.alloc(1024)]);

function pax(field, value) {
  const rest = Buffer.byteLength(` ${field}=${value}\n`);
  let length = rest + 1;
  while (String(length).length + rest !== length) length = String(length).length + rest;
  return block({ name: 'pax', type: 'x', data: `${length} ${field}=${value}\n` });
}

// the four ways an archive can give an entry its name
const NAMED = {
  'plain name': (name, rest) => [block({ ...rest, name })],
  prefix: (name, rest) => {
    const cut = name.lastIndexOf('/');
    return [block({ ...rest, ...(cut > 0 ? { prefix: name.slice(0, cut), name: name.slice(cut + 1) } : { prefix: name, name: 'x' }) })];
  },
  'long name entry': (name, rest) => [block({ name: 'long', type: 'L', data: `${name}\0` }), block(rest)],
  'pax path': (name, rest) => [pax('path', name), block(rest)],
};
// the three ways it can say where a link leads
const LINKED = {
  'plain field': (link, rest) => [block({ ...rest, link })],
  'long link entry': (link, rest) => [block({ name: 'long', type: 'K', data: `${link}\0` }), block(rest)],
  'pax linkpath': (link, rest) => [pax('linkpath', link), block(rest)],
};

const sumOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Unpacks an archive the maker hands out with these sums. Returns the error, or undefined. */
async function unpack(archive, sums = `${sumOf(archive)}  ${FILE}\n`) {
  const answers = { [`${PRODUCT.url}SHA256SUMS`]: sums, [`${PRODUCT.url}${FILE}`]: archive };
  const fetch = async (url) => new Response(answers[url] ?? 'missing', { status: url in answers ? 200 : 404 });
  try {
    await fetchProduct({ product: PRODUCT, key: 'no-real-key-0123456789', arch: 'x64', folder: target, fetch });
  } catch (error) {
    return error;
  }
  return undefined;
}

// what leads out of a folder on some system, as the name of an entry or the end of a link
function waysOut(made) {
  const word = () => made.text(made.number(1, 6));
  const ups = (count, by = '/') => Array(count).fill('..').join(by);
  const full = () => join(made.pick([outer, deep]), made.pick([word(), 'kept'])).replaceAll('\\', '/');
  return {
    word,
    ups,
    full,
    kinds: {
      up: () => `${ups(made.number(1, 8))}/${made.pick([word(), 'kept'])}`,
      'up after going down': () => {
        const down = made.number(1, 4);
        return `${`${word()}/`.repeat(down)}${ups(down + made.number(1, 8))}/${word()}`;
      },
      'sister folder': () => `../target${made.pick(['2', '-old', '.bak'])}/${word()}`,
      'other slashes': () => made.pick([`${ups(made.number(1, 8), '\\')}\\${word()}`, `${word()}\\..\\..\\${word()}`, `\\${word()}`]),
      'full path': full,
      'full path, other slashes': () => full().replaceAll('/', '\\'),
      'full path, no drive': () => full().replace(/^[A-Za-z]:/, ''),
      // on Linux a full path has no drive, so it gets one here
      'drive letter': () => `${made.pick('CDXZcdxz')}:${made.pick(['', '/', '\\'])}${word()}`,
    },
  };
}

test('No name written in an archive is ever a way out of the folder it is unpacked into', { timeout: 60000 }, async () => {
  const made = madeUp(11);
  const { word, kinds } = waysOut(made);
  const seen = {};
  const tried = async (kind, way, name, leaves) => {
    const what = `${kind}, by ${way}: ${JSON.stringify(name)}`;
    fresh();
    const error = await unpack(gzipSync(tar(NAMED[way](name, { type: made.pick('005'), data: '' }))));
    assertNothingOutside(what);
    if (leaves) {
      assert.match(String(error?.message), /^The archive has a path not allowed/, `${what} was not refused`);
      assert.ok(isEmpty(), `${what} left something`);
    }
    seen[`${kind}, by ${way}`] = (seen[`${kind}, by ${way}`] ?? 0) + 1;
  };
  for (const way of Object.keys(NAMED)) {
    for (const [kind, make] of Object.entries(kinds)) {
      for (let i = 0; i < 6; i += 1) {
        const name = make();
        // a full path of this computer may not fit in the short fields
        const room = { 'plain name': 100, prefix: 155 }[way] ?? Infinity;
        const fits = Buffer.byteLength(name) <= room;
        await tried(kind, fits ? way : 'pax path', name, true);
      }
    }
    // what these mean depends on the system and the way: they only must not get out
    const odd = [
      `${word()}\0/../../${word()}`, `\0../${word()}`, `../\0${word()}`, '.. /x', '.. /.. /x', '.../x', '.. ./x', '..', '../', '.', '', './/',
      `${word()}. /${word()}`, `${word()}...`, `${word()}  `, `${word()}/C:/${word()}`, `${word()}:${word()}`,
    ];
    for (const name of odd) await tried('odd name', way, name, false);
  }
  const counted = (kind, way) => seen[`${kind}, by ${way}`] ?? 0;
  for (const kind of Object.keys(kinds)) {
    for (const way of Object.keys(NAMED)) {
      if (kind.startsWith('full path') && ['plain name', 'prefix'].includes(way)) continue; // may be too long for the field
      assert.ok(counted(kind, way) >= 6, `${kind}, by ${way} did not come`);
    }
  }

  // not refusing everything: good names really arrive, whichever way they are given
  fresh();
  const good = Object.keys(NAMED).flatMap((way) => Array.from({ length: 25 }, (_, i) => ({
    way, name: `${made.pick(['a/', 'a/b/c/', './d/', 'with space/', '.hidden/', 'dots..in/', '..e/', 'ü/'])}${way.replace(' ', '-')}-${i}-${word()}${made.pick(['', '.json', '..x'])}`,
  })));
  assert.equal(await unpack(gzipSync(tar(good.flatMap(({ way, name }) => NAMED[way](name, { data: `content of ${name}` }))))), undefined);
  for (const { way, name } of good) assert.equal(readFileSync(join(target, name), 'utf8'), `content of ${name}`, `${way}: ${name}`);
});

test('An archive that is not the very one named in SHA256SUMS is never unpacked', { timeout: 60000 }, async () => {
  const made = madeUp(12);
  const archive = gzipSync(tar([block({ name: 'bin', type: '5' }), block({ name: 'bin/tool', data: 'the tool' }), block({ name: 'README', data: made.text(700) })]));
  const sum = sumOf(archive);
  let refusals = 0;
  const refused = async (bytes, sums, what) => {
    fresh();
    const error = await unpack(bytes, sums);
    assert.match(String(error?.message), /SHA256SUMS/, `${what} was not refused for its checksum`);
    assert.ok(isEmpty(), `${what} unpacked something`);
    assertNothingOutside(what);
    refusals += 1;
  };

  // changed bytes; some of them, such as the date in the head, leave an archive that would unpack
  let wouldUnpack = 0;
  const places = new Set([...Array(10).keys(), ...Array.from({ length: 80 }, () => made.number(10, archive.length - 1)), archive.length - 1]);
  for (const at of places) {
    const changed = Buffer.from(archive);
    changed[at] ^= 1 << made.number(0, 7);
    try {
      if (readTar(gunzipSync(changed)).length === 3) wouldUnpack += 1;
    } catch {
      // broken for the unpacker too
    }
    await refused(changed, `${sum}  ${FILE}\n`, `byte ${at} changed`);
  }
  assert.ok(wouldUnpack >= 4, `only ${wouldUnpack} changed archives could have been unpacked`);
  await refused(Buffer.concat([archive, Buffer.alloc(1)]), `${sum}  ${FILE}\n`, 'one zero byte added');
  await refused(archive.subarray(0, -1), `${sum}  ${FILE}\n`, 'one byte cut off');

  for (let at = 0; at < 64; at += 1) {
    const digit = made.pick([...'0123456789abcdef'].filter((other) => other !== sum[at]));
    await refused(archive, `${sum.slice(0, at)}${digit}${sum.slice(at + 1)}  ${FILE}\n`, `digit ${at} of the sum changed`);
  }
  const others = [`${FILE}.sig`, `x${FILE}`, `old/${FILE}`, `../${FILE}`, FILE.toUpperCase(), FILE.replace('x64', 'arm64'), FILE.slice(0, -1), `${FILE} ${FILE}`];
  for (const other of others) await refused(archive, `${sum}  ${other}\n`, `the line of ${other}`);
  const noLine = ['', '\n', sum, `${sum}\n`, FILE, `${sum.slice(1)}  ${FILE}\n`, `${sum}0  ${FILE}\n`, `# ${sum}  ${FILE}\n`, `${sum}${FILE}\n`];
  for (const sums of noLine) await refused(archive, sums, `no line for it in ${JSON.stringify(sums)}`);
  assert.equal(refusals, places.size + 2 + 64 + others.length + noLine.length);

  // not refusing everything: the right archive arrives, in each form the line may have
  for (const line of [`${sum}  ${FILE}`, `${sum.toUpperCase()} *${FILE}\r\n`, `${'0'.repeat(64)}  ${FILE}.sig\n${sum}  ${FILE}\n${'1'.repeat(64)}  x${FILE}\n`]) {
    fresh();
    assert.equal(await unpack(archive, line), undefined, line);
    assert.equal(readFileSync(join(target, 'bin', 'tool'), 'utf8'), 'the tool');
  }
});

test('An archive that is refused leaves nothing behind, wherever in it the bad entry stands', { timeout: 60000 }, async () => {
  const made = madeUp(13);
  const { word, ups, kinds } = waysOut(made);
  const around = [
    block({ name: 'one', data: 'first' }), block({ name: 'sub', type: '5' }), block({ name: 'sub/two', data: 'second' }), block({ name: 'three', data: 'third' }),
  ];
  const named = (name, rest) => NAMED[made.pick(['long name entry', 'pax path'])](name, rest);
  // why: what the refusal says. It is checked so that an archive is refused for what it is,
  // not because this computer forbids soft links or has no file at that place.
  const cases = [];
  const OUT = /^The archive has a (path not allowed|link that leaves the folder)/;
  const THROUGH = /^The archive writes through a link/;
  const add = (kind, blocks, why) => cases.push({ kind, blocks, why });

  for (const kind of Object.keys(kinds)) for (let i = 0; i < 3; i += 1) add(`name: ${kind}`, named(kinds[kind](), { data: 'bad' }), OUT);
  add('name: a zero byte', NAMED['pax path'](`${word()}\0${word()}`, { data: 'bad' }), OUT);
  for (const [way, link] of Object.entries(LINKED)) {
    const soft = (to, name = 'soft') => link(to, { name, type: '2' });
    const hard = (to) => link(to, { name: 'hard', type: '1' });
    const fits = (to) => way !== 'plain field' || Buffer.byteLength(to) <= 100;
    for (const [kind, make] of Object.entries(kinds)) {
      for (let i = 0; i < 2; i += 1) {
        const to = [make(), make()];
        if (fits(to[0])) add(`soft link, ${kind}, by ${way}`, soft(to[0]), OUT);
        if (fits(to[1])) add(`hard link, ${kind}, by ${way}`, hard(to[1]), OUT);
      }
    }
    // a soft link counts from the folder it stands in: one step further up than that is outside
    for (let depth = 0; depth < 4; depth += 1) {
      const name = `${'d/'.repeat(depth)}soft`;
      add(`soft link, just above the folder, by ${way}`, soft(ups(depth + 1), name), OUT);
      add(`soft link, just above the folder, by ${way}`, soft(`${ups(depth + 1)}/kept`, name), OUT);
    }
    add(`soft link to nothing, by ${way}`, soft(''), OUT);
    add(`hard link to nothing, by ${way}`, hard(''), OUT);
    // this file is really there, so a copy of it would arrive
    add(`hard link to a file beside the folder, by ${way}`, hard('../kept'), OUT);
    add(`hard link to a missing file, by ${way}`, hard(`sub/${word()}-missing`), /^The archive has a link to a missing file/);
  }
  for (const [way, name] of Object.entries(NAMED)) {
    const after = (path, rest = {}) => [block({ name: 'd/soft', type: '2', link: 'inner' }), ...name(path, { data: 'bad', ...rest })];
    add(`through an earlier link, by ${way}`, after('d/soft/x'), THROUGH);
    add(`through an earlier link, by ${way}`, after('./d//soft/deep/er/x'), THROUGH);
    add(`through an earlier link, by ${way}`, after('d/soft/new', { type: '5', data: '' }), THROUGH);
    add(`over an earlier link, by ${way}`, after('d/soft'), THROUGH);
    add(`over an earlier link, by ${way}`, after('d/soft', { type: '1', link: 'one', data: '' }), THROUGH);
  }
  for (const type of '3467SV') add('a kind not allowed', [block({ name: 'odd', type })], /^The archive holds an entry of a kind not allowed/);
  // only the writing finds these, and each system says it in its own words
  add('a file where a folder must be', [block({ name: 'one/x', data: 'bad' })], /./);
  add('a file where a folder must be', [block({ name: 'sub', data: 'bad' })], /./);

  const came = {};
  for (const { kind, blocks, why } of cases) {
    // the first, the last, and one place between; a few kinds at every place
    const last = around.length;
    const places = kind.startsWith('a file where') || kind.endsWith('by pax linkpath') ? [...Array(last + 1).keys()] : [0, made.number(1, last - 1), last];
    for (const place of places) {
      const what = `${kind}, at place ${place}: ${JSON.stringify(blocks.map((b) => b.toString('latin1').replace(/\0+/g, ' ').slice(0, 300)))}`;
      fresh();
      const error = await unpack(gzipSync(tar([...around.slice(0, place), ...blocks, ...around.slice(place)])));
      assert.ok(error, `${what} was not refused`);
      assert.match(error.message, why, what);
      assert.ok(isEmpty(), `${what} left something`);
      assertNothingOutside(what);
      came[kind] = (came[kind] ?? 0) + 1;
    }
  }
  for (const way of Object.keys(LINKED)) {
    for (const kind of Object.keys(kinds)) {
      if (way === 'plain field' && kind.startsWith('full path')) continue; // may be too long for the field
      for (const link of ['soft', 'hard']) assert.ok(came[`${link} link, ${kind}, by ${way}`] >= 6, `${link} link, ${kind}, by ${way} did not come`);
    }
  }
  assert.ok(cases.length > 150, `only ${cases.length} bad archives`);

  // not refusing everything: links that stay inside are let through, and a hard link gives its file
  for (const [way, link] of Object.entries(LINKED)) {
    const inside = [['soft', 'one'], ['d/soft', '../one'], ['d/e/soft', '../..'], ['d/soft', './x/../y'], ['soft', '..x']];
    for (const [name, to] of inside) {
      assert.deepEqual(readTar(tar(link(to, { name, type: '2' }))), [{ type: 'symlink', rel: name, link: to }], `${to}, by ${way}`);
    }
    fresh();
    assert.equal(await unpack(gzipSync(tar([...around, ...link('./sub/two', { name: 'hard', type: '1' })]))), undefined, way);
    assert.equal(readFileSync(join(target, 'hard'), 'utf8'), 'second', way);
  }
});
