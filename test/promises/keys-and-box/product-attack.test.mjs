// Promises for the product archive (runner/product.mjs) that came out of the attack on it.
// wrong/product.mjs holds the wrong versions each of them was seen to fail on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fetchProduct, readTar } from '../../../runner/product.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const work = resolve(here, '..', '..', '.work', `product-attack-${process.pid}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
test.after(() => rmSync(work, { recursive: true, force: true }));

const KEY = 'no-real-key-0123456789';
const PRODUCT = { url: 'https://feed.example.test/v1/', x64: 'tool-linux-x64.tar.gz', arm64: 'tool-linux-arm64.tar.gz' };

// one header of a tar file with its data; a field that is too long is a fault of the test, never cut
function block({ name, type = '0', link = '', mode = 0o644, data = '' }) {
  const head = Buffer.alloc(512);
  const put = (text, at, room) => {
    const bytes = Buffer.from(text);
    assert.ok(bytes.length <= room, `too long for its field: ${text}`);
    bytes.copy(head, at);
  };
  const body = Buffer.from(data);
  const octal = (value, room) => value.toString(8).padStart(room - 1, '0');
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(body.length, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  put(' '.repeat(8), 148, 8);
  put(type, 156, 1);
  put(link, 157, 100);
  put('ustar', 257, 6);
  put('00', 263, 2);
  put(`${octal(head.reduce((sum, byte) => sum + byte, 0), 7)}\0 `, 148, 8);
  return Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tar = (blocks) => Buffer.concat([...blocks, Buffer.alloc(1024)]);

/** A pax entry with these fields in this order, or with the type g the one for the whole archive. */
function pax(fields, type = 'x') {
  const lines = Object.entries(fields).map(([field, value]) => {
    const rest = Buffer.byteLength(` ${field}=${value}\n`);
    let length = rest + 1;
    while (String(length).length + rest !== length) length = String(length).length + rest;
    return `${length} ${field}=${value}\n`;
  });
  return block({ name: 'pax', type, data: lines.join('') });
}

/** A maker that gives these files and the right sum of each. It notes what it was asked for. */
function maker(files) {
  const asked = [];
  const sums = Object.entries(files).map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`).join('');
  const answers = { SHA256SUMS: sums, ...files };
  const fetch = async (url) => {
    asked.push(String(url));
    const name = String(url).split('/').at(-1);
    return new Response(answers[name] ?? 'missing', { status: name in answers ? 200 : 404 });
  };
  return { fetch, asked };
}

test('Every file of a right archive arrives with its name, its bytes and its right to run, in whichever usual way the archive was written and however much it holds', { timeout: 60000 }, async () => {
  const everyByte = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const wanted = new Map();
  const blocks = [];
  // what stands before a file says how its name is given; the plain field then holds only a cut one
  const add = (name, data, { before = [], ...rest } = {}) => {
    wanted.set(name, Buffer.from(data));
    blocks.push(...before, block({ name: before.length ? name.slice(0, 20) : name, data, ...rest }));
  };
  const hard = (name, to, { before = [], link = to } = {}) => {
    wanted.set(name, wanted.get(to));
    blocks.push(...before, block({ name, type: '1', link }));
  };

  // git begins an archive with a header for the whole of it
  blocks.push(pax({ comment: '0123456789abcdef0123456789abcdef01234567' }, 'g'));
  blocks.push(block({ name: 'bin/', type: '5', mode: 0o755 }));
  add('bin/tool', '#!/bin/sh\n', { mode: 0o755 });
  // the data of a file fills blocks of 512 bytes: none, one less, just so, one more
  for (const size of [0, 1, 511, 512, 513, 1023, 1024, 1025]) add(`size-${size}`, Buffer.alloc(size, everyByte));
  // longer than the plain field, by both ways of writing it; a plain entry after each keeps its own name
  const deep = (word) => `${`${word}-folder-deep-inside/`.repeat(7)}index.js`;
  add(deep('long'), 'by a long name entry', { before: [block({ name: 'long', type: 'L', data: `${deep('long')}\0` })] });
  add('after-long', 'plain after a long name entry');
  add(deep('pax'), 'by a pax entry', { before: [pax({ mtime: '1700000000.5', path: deep('pax') })] });
  add('after-pax', 'plain after a pax entry');
  // the same for the file a hard link names
  hard('link-long', deep('long'), { before: [block({ name: 'long', type: 'K', data: `${deep('long')}\0` })], link: 'cut' });
  hard('link-after-long', 'size-1');
  hard('link-pax', deep('pax'), { before: [pax({ mtime: '1700000000.5', linkpath: deep('pax') })], link: 'cut' });
  hard('link-after-pax', 'size-513');
  // programs of more than fifty megabytes are usual
  add('bin/big', Buffer.alloc(60 * 1024 * 1024, everyByte), { mode: 0o755 });
  add('last', 'the last file');

  const archive = tar(blocks);
  const folder = join(work, 'whole');
  const file = PRODUCT.x64;
  await fetchProduct({ product: PRODUCT, key: KEY, arch: 'x64', folder, fetch: maker({ [file]: gzipSync(archive, { level: 1 }) }).fetch });
  const came = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1).replaceAll('\\', '/'));
  assert.deepEqual(came.sort(), [...wanted.keys()].sort());
  assert.equal(came.length, 19);
  for (const [name, data] of wanted) assert.ok(readFileSync(join(folder, name)).equals(data), `${name} came with other bytes`);

  // Windows has no right to run, so there only what was read from the archive can tell
  const mayRun = (name) => (readTar(archive).find((entry) => entry.rel === name).mode & 0o111) !== 0;
  for (const name of ['bin/tool', 'bin/big']) {
    assert.ok(mayRun(name), `${name} lost its right to run`);
    if (process.platform !== 'win32') assert.ok(statSync(join(folder, name)).mode & 0o100, `${name} lost its right to run on the disk`);
  }

  // many small files are only read and not written, as writing them takes seconds
  const many = Array.from({ length: 5000 }, (_, i) => `node_modules/${i % 50}/${i}.js`);
  assert.deepEqual(readTar(tar(many.map((name) => block({ name, data: name })))).map((entry) => [entry.rel, String(entry.data)]), many.map((name) => [name, name]));
});

test('Every computer gets the build made for its own processor, and one without a build gets an error and no file', { timeout: 20000 }, async () => {
  const builds = Object.fromEntries(['x64', 'arm64'].map((arch) => [PRODUCT[arch], gzipSync(tar([block({ name: 'tool', data: `made for ${arch}` })]))]));
  for (const arch of ['x64', 'arm64']) {
    const folder = join(work, arch);
    const { fetch, asked } = maker(builds);
    await fetchProduct({ product: PRODUCT, key: KEY, arch, folder, fetch });
    assert.equal(readFileSync(join(folder, 'tool'), 'utf8'), `made for ${arch}`);
    assert.ok(asked.includes(`${PRODUCT.url}${PRODUCT[arch]}`), `${arch} did not ask for its own file`);
  }
  for (const arch of ['ia32', 'arm', 'riscv64', 'X64', '', undefined]) {
    const folder = join(work, `no-build-${arch}`);
    await assert.rejects(fetchProduct({ product: PRODUCT, key: KEY, arch, folder, fetch: maker(builds).fetch }), Error, `${arch} was not refused`);
    assert.ok(!existsSync(folder), `${arch} got files`);
  }
});

test('The key of a product is never sent to an address that is not https', { timeout: 20000 }, async () => {
  const files = { [PRODUCT.x64]: gzipSync(tar([block({ name: 'tool', data: 'the tool' })])) };
  const rest = PRODUCT.url.slice('https'.length);
  for (const url of [`http${rest}`, `HTTP${rest}`, `ftp${rest}`, `httpsx${rest}`, ` http${rest}`, `http${rest}https://`, rest.slice(1)]) {
    const folder = join(work, 'open');
    const { fetch, asked } = maker(files);
    await assert.rejects(fetchProduct({ product: { ...PRODUCT, url }, key: KEY, arch: 'x64', folder, fetch }), Error, `${url} was not refused`);
    assert.deepEqual(asked, [], `${url} was asked, with the key`);
    assert.ok(!existsSync(folder), `${url} gave files`);
  }
  // not refusing everything
  const { fetch, asked } = maker(files);
  await fetchProduct({ product: PRODUCT, key: KEY, arch: 'x64', folder: join(work, 'safe'), fetch });
  assert.equal(asked.length, 2);
});
