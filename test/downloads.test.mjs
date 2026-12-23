// Connector downloads: checked, part of the image tag, passed to the tool build, and fetched
// with a sha256 check by docker/fetch.mjs. No network, no child program, no Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const images = () => import(pathToFileURL(path.join(repoRoot, 'runner', 'images.mjs')).href);
const fetchMod = () => import(pathToFileURL(path.join(repoRoot, 'docker', 'fetch.mjs')).href);
const text = () => fs.readFileSync(path.join(repoRoot, 'docker', 'tool.Dockerfile'), 'utf8');

const sum = (s) => createHash('sha256').update(s).digest('hex');
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const entry = (over = {}) => ({
  into: '/opt/t3',
  strip: 1,
  x64: { url: 'https://example.com/x64.tar.gz', sha256: A },
  arm64: { url: 'https://example.com/arm64.tar.gz', sha256: B },
  ...over,
});

test('a download that is not allowed is refused with its field named', async () => {
  const { checkDownloads } = await images();
  assert.deepEqual(checkDownloads(undefined), []);
  const bad = [
    ['downloads', 'nope', /downloads/i],
    ['into', entry({ into: '/usr/local' }), /into/],
    ['into', entry({ into: '/opt' }), /into/],
    ['into', entry({ into: '/opt/../etc' }), /into/],
    ['into', entry({ into: 'opt/t3' }), /into/],
    ['strip', entry({ strip: -1 }), /strip/],
    ['strip', entry({ strip: 1.5 }), /strip/],
    ['arm64', entry({ arm64: undefined }), /arm64/],
    ['x64', entry({ x64: undefined }), /x64/],
    ['url', entry({ x64: { url: 'http://example.com/a.tgz', sha256: A } }), /url|https/],
    ['sha256', entry({ x64: { url: 'https://example.com/a.tgz', sha256: 'abc' } }), /sha256/],
  ];
  for (const [name, value, re] of bad) {
    assert.throws(() => checkDownloads(name === 'downloads' ? value : [value]), re, name);
  }
  assert.doesNotThrow(() => checkDownloads([entry(), entry({ into: '/opt/ao', strip: 0 })]));
});

test('the tool image tag follows the downloads and nothing else changes it', async () => {
  const { toolTag, baseTag } = await images();
  const t = text();
  const pk = ['a@1.0.0'];
  assert.equal(toolTag(t, [], []), baseTag(t));
  assert.equal(toolTag(t, pk, []), toolTag(t, pk));
  const one = toolTag(t, pk, [entry()]);
  assert.notEqual(one, toolTag(t, pk));
  assert.equal(one, toolTag(t, pk, [entry()]));
  const reordered = { strip: 1, arm64: { sha256: B, url: 'https://example.com/arm64.tar.gz' }, x64: { sha256: A, url: 'https://example.com/x64.tar.gz' }, into: '/opt/t3' };
  assert.equal(one, toolTag(t, pk, [reordered]));
  assert.notEqual(one, toolTag(t, pk, [entry({ x64: { url: 'https://example.com/x64.tar.gz', sha256: B } })]));
  assert.notEqual(one, toolTag(t, pk, [entry({ strip: 0 })]));
  assert.notEqual(one, toolTag(t, pk, [entry({ into: '/opt/other' })]));
});

test('only the tool image build gets DOWNLOADS', async () => {
  const { imagesForRun } = await images();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  try {
    const file = path.join(dir, 'c.mjs');
    fs.writeFileSync(file, `export default { name: 'x', packages: [], downloads: ${JSON.stringify([entry()])}, start() { return { program: 'x', args: [] }; }, read() { return null; }, answer(t) { return t; } };\n`);
    const built = [];
    const docker = { hasImage: async () => false, buildImage: async (o) => { built.push(o); } };
    const r = await imagesForRun(file, { docker, root: repoRoot });
    assert.notEqual(r.tool, r.base);
    const tool = built.find((b) => b.tag === r.tool);
    assert.ok(tool, 'tool image built');
    assert.deepEqual(JSON.parse(tool.buildArgs.DOWNLOADS), [entry()]);
    for (const b of built.filter((x) => x.tag !== r.tool)) assert.equal(b.buildArgs?.DOWNLOADS, undefined, b.tag);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetch.mjs refuses a wrong sum before unpacking, and unpacks a right one', async () => {
  const { installDownloads } = await fetchMod();
  const bytes = Buffer.from('archive bytes');
  const good = entry({ x64: { url: 'https://example.com/x64.tar.gz', sha256: sum(bytes) }, arm64: { url: 'https://example.com/arm64.tar.gz', sha256: sum(bytes) } });
  const bad = entry({ x64: { url: 'https://example.com/x64.tar.gz', sha256: A }, arm64: { url: 'https://example.com/arm64.tar.gz', sha256: A } });
  const fetched = [];
  const unpacked = [];
  const fetchFn = async (url) => { fetched.push(url); return bytes; };
  const unpack = async (o) => { unpacked.push(o); };

  await assert.rejects(installDownloads([bad], { arch: 'x64', fetch: fetchFn, unpack }), (e) => e.message.includes('x64.tar.gz') && e.message.includes(A) && e.message.includes(sum(bytes)));
  assert.equal(unpacked.length, 0);

  await installDownloads([good], { arch: 'arm64', fetch: fetchFn, unpack });
  assert.equal(fetched.at(-1), 'https://example.com/arm64.tar.gz');
  assert.equal(unpacked.length, 1);
  assert.equal(unpacked[0].into, '/opt/t3');
  assert.equal(unpacked[0].strip, 1);

  await assert.rejects(installDownloads([good], { arch: 'ia32', fetch: fetchFn, unpack }), /ia32/);
});

test('the tool Dockerfile runs fetch.mjs with DOWNLOADS as root', () => {
  const t = text();
  assert.match(t, /ARG DOWNLOADS/);
  assert.match(t, /fetch\.mjs/);
  assert.ok(t.indexOf('fetch.mjs') < t.indexOf('USER fullshift'));
});
