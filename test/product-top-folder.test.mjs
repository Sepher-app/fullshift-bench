import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const productMod = () => import('../runner/product.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `product-top-${process.pid}`);
after(() => fs.rmSync(work, { recursive: true, force: true }));

const KEY = 'bk_' + randomBytes(32).toString('hex');
const URL_BASE = 'https://feed.example.test/v1/feed/';
const FILE = 'sepher-linux-x64.tar.gz';
const PRODUCT = {
  key: 'SEPHER_KEY', keyPattern: '^bk_[0-9a-f]{64}$', url: URL_BASE,
  x64: FILE, arm64: 'sepher-linux-arm64.tar.gz', version: '0.5.3', into: '/opt/sepher',
};

let n = 0;
const freshFolder = () => path.join(work, `case${n++}`, 'out');
const isEmpty = (folder) => !fs.existsSync(folder) || fs.readdirSync(folder).length === 0;

function tar(entries) {
  const blocks = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100);
    h.write((e.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(e.type ?? '0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function maker(archive) {
  return async (url) => {
    const u = String(url);
    if (u === `${URL_BASE}SHA256SUMS`) return new Response(`${sha(archive)}  ${FILE}\n`, { status: 200 });
    if (u === `${URL_BASE}${FILE}`) return new Response(archive, { status: 200 });
    return new Response('missing', { status: 404 });
  };
}

async function run(archive) {
  const { fetchProduct } = await productMod();
  const folder = freshFolder();
  const p = fetchProduct({ product: PRODUCT, key: KEY, arch: 'x64', folder, fetch: maker(archive) });
  return { p, folder };
}

test('product-top-folder.test.mjs: the one top folder is taken off, so the program lands at bin/sepher', async () => {
  const { p, folder } = await run(tar([
    { name: 'sepher/', type: '5', mode: 0o755 },
    { name: 'sepher/bin/', type: '5', mode: 0o755 },
    { name: 'sepher/bin/sepher', data: '#!/bin/sh\n', mode: 0o755 },
    { name: 'sepher/lib/x.js', data: 'x' },
  ]));
  await p;
  assert.equal(fs.readFileSync(path.join(folder, 'bin', 'sepher'), 'utf8'), '#!/bin/sh\n');
  assert.equal(fs.readFileSync(path.join(folder, 'lib', 'x.js'), 'utf8'), 'x');
  assert.ok(!fs.existsSync(path.join(folder, 'sepher')));
});

test('product-top-folder.test.mjs: archives without exactly the one top folder are refused and leave nothing', async () => {
  const shapes = {
    'no top folder': [{ name: 'bin/sepher', data: 'x' }],
    'another name': [{ name: 'other/bin/sepher', data: 'x' }],
    'a second top folder': [{ name: 'sepher/bin/sepher', data: 'x' }, { name: 'extra/f', data: 'x' }],
    'a file at the top': [{ name: 'sepher/bin/sepher', data: 'x' }, { name: 'README', data: 'x' }],
  };
  for (const [label, entries] of Object.entries(shapes)) {
    const { p, folder } = await run(tar(entries));
    await assert.rejects(p, (e) => !String(e.message).includes(KEY) && !e.message.includes('\n'), label);
    assert.ok(isEmpty(folder), `${label} left files`);
  }
});

test('product-top-folder.test.mjs: a fetch that hangs ends by limitMs with one plain line and no key', async () => {
  const { fetchProduct } = await productMod();
  const folder = freshFolder();
  const hang = (url, opts = {}) => new Promise((resolve, reject) => {
    const s = opts.signal;
    if (!s) return;
    const fail = () => reject(s.reason ?? new Error(`aborted with ${KEY}`));
    if (s.aborted) fail(); else s.addEventListener('abort', fail, { once: true });
  });
  const started = Date.now();
  await assert.rejects(
    fetchProduct({ product: PRODUCT, key: KEY, arch: 'x64', folder, fetch: hang, limitMs: 50 }),
    (e) => /took longer than 10 minutes/.test(e.message) && !e.message.includes(KEY) && !e.message.includes('\n'),
  );
  assert.ok(Date.now() - started < 10000);
  assert.ok(isEmpty(folder));
});
