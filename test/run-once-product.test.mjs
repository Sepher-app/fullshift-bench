import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { runOnce } from '../runner/run-once.mjs';
import { imagesForRun } from '../runner/images.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const API_KEY = 'sk-test-' + 'q'.repeat(24);
const KEY = 'bk_' + randomBytes(32).toString('hex');
const connector = resolve('test', 'stand-ins', 'product-tool.mjs');
const plainConnector = resolve('test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const URL_BASE = 'https://cloud.sepher.app/v1/feed/';
const FILE = 'sepher-linux-x64.tar.gz';
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `product-run-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeJob(dir, request) {
  const folder = join(dir, 'a-job');
  cpSync(resolve('test', 'sample-job'), folder, { recursive: true });
  const file = join(folder, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request }));
  return folder;
}

async function maker() {
  const m = await startFakeModelMaker({
    status: 200,
    json: { type: 'message', model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: 10 } },
  });
  cleanups.push(() => m.close());
  return m;
}

// A tar.gz with one file, written by hand (ustar header).
function archive() {
  const data = Buffer.from('#!/bin/sh\necho sepher\n');
  const header = (name, size, type, mode) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write(mode, 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(type, 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return h;
  };
  return zlib.gzipSync(Buffer.concat([
    header('sepher/bin/sepher', data.length, '0', '0000755\0'), data, Buffer.alloc(512 - data.length), Buffer.alloc(1024),
  ]));
}

// A stand-in for the maker's address. Records every request.
function feed({ fail } = {}) {
  const tgz = archive();
  const sums = `${createHash('sha256').update(tgz).digest('hex')}  ${FILE}\n`;
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    if (fail) throw new Error(fail);
    if (String(url) === `${URL_BASE}SHA256SUMS`) return new Response(sums, { status: 200 });
    if (String(url) === `${URL_BASE}${FILE}`) return new Response(tgz, { status: 200 });
    return new Response('missing', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

function run(extra) {
  const dir = scratch();
  const workDir = join(dir, 'work');
  const outDir = join(dir, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const docker = extra.docker ?? createPretendDocker();
  const options = {
    connector, key: API_KEY, model: 'claude-opus-5-6', outDir, workDir, docker, images, timeLimitMs: 60000,
    productKey: KEY, productFetch: feed(), arch: 'x64',
    ...extra,
  };
  if (!options.job) options.job = makeJob(dir, 'leak');
  return { dir, workDir, outDir, docker, options, promise: () => runOnce(options) };
}

// every file kept by the run, except the copy of the tool's own folder
function keptFiles(outDir) {
  return readdirSync(outDir)
    .filter((n) => !n.endsWith('-folder'))
    .map((n) => join(outDir, n))
    .filter((f) => statSync(f).isFile());
}

const withoutBoxEnv = (calls) => calls.map((c) => (c.fn === 'exec' && JSON.stringify(c.command).includes('tool-box') ? { ...c, env: {} } : c));

test('a tool with a product gets its hosts, a read-only mount and the key in its box step alone, and the key is in nothing kept', { timeout: 90000 }, async () => {
  const m = await maker();
  const r = run({ upstream: m.url });
  const mountSeen = [];
  const real = r.docker.startContainer;
  r.docker.startContainer = async (o) => {
    const mount = (o.mounts ?? []).find((x) => x.target === '/opt/sepher');
    if (mount) mountSeen.push({ source: mount.source, there: existsSync(mount.source) && readdirSync(mount.source).includes('bin') });
    return real(o);
  };
  const result = await r.promise();
  const { calls } = r.docker;

  const starts = calls.filter((c) => c.fn === 'startContainer');
  const gate = starts.find((c) => c.image === images.gate);
  const tool = starts.find((c) => c.image === images.tool);
  assert.match(gate.env.FULLSHIFT_HOSTS, /(^|,)cloud\.sepher\.app(,|$)/);
  assert.deepEqual(result.record.toolHosts, ['cloud.sepher.app']);
  assert.deepEqual(result.record.product, { version: '0.5.3' });

  const mount = tool.mounts.find((x) => x.target === '/opt/sepher');
  assert.ok(mount && mount.readOnly === true, 'the product mount is not read-only');
  assert.ok(resolve(mount.source).startsWith(resolve(r.workDir)), 'the product folder is not inside the run folder');
  assert.equal(mountSeen.length, 1);
  assert.ok(mountSeen[0].there, 'the product was not unpacked when the container started');
  assert.ok(!existsSync(mount.source), 'the product folder is left behind');

  const box = calls.find((c) => c.fn === 'exec' && JSON.stringify(c.command).includes('tool-box'));
  assert.equal(box.env.SEPHER_KEY, KEY);
  assert.ok(!JSON.stringify(tool.env).includes(KEY), 'the key is in the container env');
  assert.ok(!JSON.stringify(withoutBoxEnv(calls)).includes(KEY), 'the key is in a docker call');

  const built = createPretendDocker();
  built.hasImage = async () => false;
  await imagesForRun(connector, { docker: built, root: resolve('.') });
  assert.ok(!JSON.stringify(built.calls).includes(KEY), 'the key is in a build argument');

  assert.ok(!JSON.stringify(result).includes(KEY));
  const files = keptFiles(r.outDir);
  assert.ok(files.some((f) => f.endsWith('.diff')) && files.some((f) => f.endsWith('.output-not-for-publishing.txt')));
  for (const f of files) assert.ok(!readFileSync(f, 'utf8').includes(KEY), `the key is in ${f}`);
  assert.deepEqual(r.docker.leftovers(result.runId), []);
  assert.deepEqual(readdirSync(r.workDir).filter((n) => n.startsWith('fullshift-')), []);
});

test('a missing key and a key of another shape are each refused in one line before anything starts', { timeout: 90000 }, async () => {
  for (const [productKey, pattern] of [[undefined, /SEPHER_KEY/], ['bk_' + 'z'.repeat(64), /SEPHER_KEY/]]) {
    const fetched = feed();
    const r = run({ productKey, productFetch: fetched });
    await assert.rejects(r.promise(), (e) => {
      assert.match(e.message, pattern);
      assert.ok(!e.message.includes('\n'));
      assert.ok(!e.message.includes('zzzz'));
      return true;
    });
    assert.deepEqual(r.docker.calls, []);
    assert.deepEqual(fetched.calls, []);
    assert.deepEqual(readdirSync(r.workDir), []);
  }
});

test('the product folder is gone after a crash and after an abort, and a fetch error never holds the key', { timeout: 90000 }, async () => {
  const m = await maker();
  const folderOf = (docker) => docker.calls.find((c) => c.fn === 'startContainer' && c.image === images.tool).mounts.find((x) => x.target === '/opt/sepher').source;

  const crashed = run({ job: makeJob(scratch(), 'crash'), upstream: m.url });
  const result = await crashed.promise();
  assert.equal(result.ended, 'crashed');
  assert.ok(!existsSync(folderOf(crashed.docker)));
  assert.deepEqual(readdirSync(crashed.workDir).filter((n) => n.startsWith('fullshift-')), []);

  const abort = new AbortController();
  const hanging = run({ job: makeJob(scratch(), 'hang'), upstream: m.url, signal: abort.signal });
  const promise = hanging.promise().catch(() => null);
  for (let i = 0; i < 200 && !hanging.docker.calls.some((c) => c.fn === 'exec' && JSON.stringify(c.command).includes('tool-box')); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  abort.abort();
  await promise;
  assert.ok(!existsSync(folderOf(hanging.docker)));
  assert.deepEqual(readdirSync(hanging.workDir).filter((n) => n.startsWith('fullshift-')), []);

  const broken = run({ upstream: m.url, productFetch: feed({ fail: `connection to the feed with ${KEY} failed` }) });
  await assert.rejects(broken.promise(), (e) => {
    assert.ok(!e.message.includes(KEY), 'the key is in the error');
    assert.match(e.message, /connection to the feed/);
    return true;
  });
  assert.deepEqual(readdirSync(broken.workDir).filter((n) => n.startsWith('fullshift-')), []);
});

test('an error from docker keeps its words but never the key, and a thrown non-error comes out as it went in', { timeout: 90000 }, async () => {
  const m = await maker();
  const withKey = run({ upstream: m.url });
  withKey.docker.createNetwork = async () => { throw new Error(`network failed for ${KEY}`); };
  await assert.rejects(withKey.promise(), (e) => {
    assert.ok(e instanceof Error);
    assert.ok(!e.message.includes(KEY), 'the key is in the error');
    assert.match(e.message, /network failed/);
    return true;
  });
  const plain = run({ upstream: m.url });
  plain.docker.createNetwork = async () => { throw 'plain words'; }; // eslint-disable-line no-throw-literal
  await assert.rejects(plain.promise(), (e) => e === 'plain words');
});

test('the processor Docker names is read as x64, arm64 or nothing', { timeout: 60000 }, async () => {
  const { architecture } = await import('../runner/docker.mjs');
  const bin = join(scratch(), 'bin');
  mkdirSync(bin, { recursive: true });
  const isWin = process.platform === 'win32';
  if (isWin) {
    writeFileSync(join(bin, 'docker.cmd'), '@echo off\r\ntype "%~dp0arch.json"\r\n');
  } else {
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\ncat "$(dirname "$0")/arch.json"\n', { mode: 0o755 });
  }
  const env = { PATH: [bin, process.env.PATH ?? ''].join(isWin ? ';' : ':') };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const table = [['x86_64', 'x64'], ['amd64', 'x64'], ['AMD64', 'x64'], ['aarch64', 'arm64'], ['arm64', 'arm64'], ['riscv64', null], ['', null]];
  for (const [name, want] of table) {
    writeFileSync(join(bin, 'arch.json'), JSON.stringify({ Architecture: name }));
    assert.equal(await architecture({ dockerEnv: env }), want, `for ${JSON.stringify(name)}`);
  }
});

test('a tool without a product gets neither the key nor the hosts of another tool, and its record has no toolHosts', { timeout: 90000 }, async () => {
  const m = await maker();
  const fetched = feed();
  const r = run({ connector: plainConnector, upstream: m.url, productFetch: fetched, job: makeJob(scratch(), 'finish') });
  const result = await r.promise();
  assert.ok(!JSON.stringify(r.docker.calls).includes(KEY));
  const gate = r.docker.calls.find((c) => c.fn === 'startContainer' && c.image === images.gate);
  assert.ok(!gate.env.FULLSHIFT_HOSTS.includes('cloud.sepher.app'));
  assert.ok(!('toolHosts' in result.record));
  assert.ok(!('product' in result.record));
  assert.deepEqual(fetched.calls, []);
  assert.ok(!r.docker.calls.some((c) => c.fn === 'startContainer' && (c.mounts ?? []).some((x) => x.target === '/opt/sepher')));
});
