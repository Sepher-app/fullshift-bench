import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Loaded inside each test so a missing module fails each test, not the whole file.
const images = () => import('../runner/images.mjs');
const productMod = () => import('../runner/product.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `product-${process.pid}`);
const isWin = process.platform === 'win32';
after(() => fs.rmSync(work, { recursive: true, force: true }));

const KEY = 'bk_' + randomBytes(32).toString('hex');
const URL_BASE = 'https://feed.example.test/v1/feed/';
const FILE = 'tool-linux-x64.tar.gz';
const PRODUCT = {
  key: 'TOOL_KEY', keyPattern: '^bk_[0-9a-f]{64}$', url: URL_BASE,
  x64: FILE, arm64: 'tool-linux-arm64.tar.gz', version: '1.2.3', into: '/opt/tool',
};

let n = 0;
const freshFolder = () => path.join(work, `case${n++}`, 'out');

// A small tar writer: entries are { name, type, data, link, mode }.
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
    if (e.link) h.write(e.link, 157, 100);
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

// A stand-in for the maker's address. Records every request.
function maker({ archive, sums, status = {}, location } = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const u = String(url);
    if (status[u] !== undefined) {
      const headers = location ? { location } : {};
      return new Response(status[u] === 302 ? null : 'nope', { status: status[u], headers });
    }
    if (u === `${URL_BASE}SHA256SUMS`) return new Response(sums ?? `${sha(archive)}  ${FILE}\n`, { status: 200 });
    if (u === `${URL_BASE}${FILE}`) return new Response(archive, { status: 200 });
    return new Response('missing', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

async function run(archive, extra = {}) {
  const { fetchProduct } = await productMod();
  const folder = freshFolder();
  const f = extra.fetch ?? maker({ archive, sums: extra.sums });
  const p = fetchProduct({ product: PRODUCT, key: KEY, arch: 'x64', folder, fetch: f });
  return { p, folder, f };
}

// The real archive shape: everything sits in one top folder named like the end of `into`.
const inTool = (entries) => entries.map((e) => (e.name.startsWith('/') ? e : {
  ...e, name: `tool/${e.name}`, ...(e.type === '1' ? { link: `tool/${e.link}` } : {}),
}));

const good = () => tar(inTool([
  { name: 'bin/', type: '5', mode: 0o755 },
  { name: 'bin/tool', data: '#!/bin/sh\necho hi\n', mode: 0o755 },
  { name: 'README', data: 'hello' },
]));

const goodConnector = { hosts: ['feed.example.test'], product: PRODUCT };

test('checkHosts and checkProduct refuse each bad field by name and a code host', async () => {
  const { checkHosts, checkProduct } = await images();
  assert.deepEqual(checkHosts(undefined), []);
  assert.deepEqual(checkHosts(['Feed.Example.Test']), ['feed.example.test']);
  assert.equal(checkProduct(undefined), null);
  assert.deepEqual(checkProduct(PRODUCT), PRODUCT);
  for (const bad of ['github.com', 'https://x.test', 'a b', 5, '']) {
    assert.throws(() => checkHosts([bad]), undefined, `host ${String(bad)}`);
  }
  assert.throws(() => checkHosts('feed.example.test'));
  const cases = {
    key: ['lower', '', 5, '1X'],
    keyPattern: ['bk_.*', '^abc', 'abc$', 5],
    url: ['http://feed.example.test/', 'https://feed.example.test/v1', 'ftp://x/', 5],
    x64: ['a/b.tgz', '..', '../x.tgz', '', 5],
    arm64: ['a/b.tgz', '..', '../x.tgz', '', 5],
    version: ['1.2', 'latest', '1.2.3.4', 5],
    into: ['/etc/tool', '/opt/../x', 'opt/tool', '/opt', 5],
  };
  for (const [field, values] of Object.entries(cases)) {
    for (const v of values) {
      assert.throws(() => checkProduct({ ...PRODUCT, [field]: v }), new RegExp(field), `${field}=${String(v)}`);
    }
  }
  assert.throws(() => checkProduct('x'));
});

test('the key goes only as the Bearer header to the product address', async () => {
  const { p, folder, f } = await run(good());
  await p;
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map((c) => c.url).sort(), [`${URL_BASE}${FILE}`, `${URL_BASE}SHA256SUMS`].sort());
  for (const c of f.calls) {
    assert.equal(c.opts.redirect, 'manual');
    assert.ok(!c.url.includes(KEY));
    const h = new Headers(c.opts.headers);
    assert.equal(h.get('authorization'), `Bearer ${KEY}`);
    assert.deepEqual([...h.keys()].filter((k) => k !== 'authorization'), []);
  }
  assert.equal(fs.readFileSync(path.join(folder, 'README'), 'utf8'), 'hello');
  assert.equal(fs.readFileSync(path.join(folder, 'bin', 'tool'), 'utf8'), '#!/bin/sh\necho hi\n');
  if (!isWin) assert.ok(fs.statSync(path.join(folder, 'bin', 'tool')).mode & 0o100);
});

test('a redirect to another host is refused and never followed', async () => {
  const other = [];
  const f = maker({ archive: good(), status: { [`${URL_BASE}SHA256SUMS`]: 302 }, location: 'https://evil.example.test/x' });
  const wrapped = async (u, o) => { if (String(u).startsWith('https://evil')) other.push(u); return f(u, o); };
  const { p } = await run(null, { fetch: wrapped });
  await assert.rejects(p, (e) => /302/.test(e.message) && !e.message.includes(KEY));
  assert.deepEqual(other, []);
  assert.ok(f.calls.every((c) => c.url.startsWith(URL_BASE)));
});

test('a wrong sha256 and a file missing from SHA256SUMS are refused', async () => {
  for (const sums of [`${'0'.repeat(64)}  ${FILE}\n`, `${sha(Buffer.from('x'))}  other.tar.gz\n`]) {
    const { p, folder } = await run(good(), { sums });
    await assert.rejects(p);
    assert.ok(!fs.existsSync(folder) || fs.readdirSync(folder).length === 0);
  }
});

test('archives that reach outside their folder are refused and leave nothing', async () => {
  const bad = {
    'dotdot': [{ name: '../x', data: 'x' }],
    'absolute': [{ name: '/abs', data: 'x' }],
    'symlink out': [{ name: 'l', type: '2', link: '../../etc' }],
    'hard link out': [{ name: 'h', type: '1', link: '../../etc/passwd' }],
    'device': [{ name: 'd', type: '3' }],
    'fifo': [{ name: 'f', type: '6' }],
  };
  for (const [label, entries] of Object.entries(bad)) {
    const { p, folder } = await run(tar([...inTool([{ name: 'first', data: 'ok' }]), ...inTool(entries)]));
    await assert.rejects(p, undefined, label);
    assert.ok(!fs.existsSync(folder) || fs.readdirSync(folder).length === 0, `${label} left files`);
    assert.ok(!fs.existsSync(path.join(path.dirname(folder), 'x')), label);
  }
});

function paxRecord(k, v) {
  const body = ` ${k}=${v}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return `${len}${body}`;
}

test('a long name given in a pax header is used for the file that follows', async () => {
  const archive = tar([
    { name: 'PaxHeader', type: 'x', data: paxRecord('path', 'tool/deep/er/real-name') },
    { name: 'short', data: 'hi' },
  ]);
  const { p, folder } = await run(archive);
  await p;
  assert.equal(fs.readFileSync(path.join(folder, 'deep', 'er', 'real-name'), 'utf8'), 'hi');
  assert.ok(!fs.existsSync(path.join(folder, 'short')));
});

test('a folder entry whose parent has no entry of its own is made, and a repeated one is fine', async () => {
  const { p, folder } = await run(tar(inTool([
    { name: 'a/b/', type: '5', mode: 0o755 },
    { name: 'a/b/', type: '5', mode: 0o755 },
    { name: 'a/b/f', data: 'x' },
  ])));
  await p;
  assert.equal(fs.readFileSync(path.join(folder, 'a', 'b', 'f'), 'utf8'), 'x');
});

test('an archive cut short in the middle of a file is refused', async () => {
  const whole = zlib.gunzipSync(tar([{ name: 'tool/big', data: 'x'.repeat(2000) }]));
  const { p, folder } = await run(zlib.gzipSync(whole.subarray(0, 512 + 100)));
  await assert.rejects(p, /cut short/);
  assert.ok(!fs.existsSync(folder) || fs.readdirSync(folder).length === 0);
});

test('an error from the maker never shows the key', async () => {
  const f = async () => new Response(`denied for ${KEY}`, { status: 403, statusText: `bad ${KEY}` });
  const { p } = await run(null, { fetch: f });
  await assert.rejects(p, (e) => /403/.test(e.message) && !String(e.message).includes(KEY));
  const g = async () => { throw new Error(`connect failed with ${KEY}`); };
  const { p: p2 } = await run(null, { fetch: g });
  await assert.rejects(p2, (e) => !String(e.message).includes(KEY));
});

test('productKeyProblem: no key, a key of another shape, a good key', async () => {
  const { productKeyProblem } = await productMod();
  assert.equal(productKeyProblem(PRODUCT, KEY), null);
  const none = productKeyProblem(PRODUCT, undefined);
  assert.match(none, /TOOL_KEY/);
  assert.equal(productKeyProblem(PRODUCT, ''), none);
  const wrong = 'sk-' + 'a'.repeat(40);
  const line = productKeyProblem(PRODUCT, wrong);
  assert.match(line, /TOOL_KEY/);
  assert.ok(!line.includes(wrong));
  assert.ok(!line.includes('\n'));
});

test('productOf gives the checked product or null', async () => {
  const { productOf } = await productMod();
  assert.equal(productOf({ default: { name: 'x' } }), null);
  assert.deepEqual(productOf({ default: goodConnector }), PRODUCT);
});

test('imagesForRun refuses a connector with a code host before any build', async () => {
  const { imagesForRun } = await images();
  const dir = path.join(work, `conn${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'c.mjs');
  fs.writeFileSync(file, `export default { name: 'x', hosts: ['github.com'], start() {}, read() {}, answer() {} };\n`);
  const calls = [];
  const docker = {
    hasImage: async () => { calls.push('has'); return true; },
    buildImage: async () => { calls.push('build'); },
  };
  await assert.rejects(imagesForRun(file, { docker, root: path.join(here, '..') }), /github/i);
  assert.deepEqual(calls, []);
});
