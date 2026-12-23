import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startGate } from '../runner/gate.mjs';
import { readJob } from '../runner/job.mjs';
import { isCodeHost, REGISTRY_HOSTS } from '../runner/host-lists.mjs';
import { startProgram, endTree } from '../runner/process.mjs';
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs';

const KEY = 'test-key-' + 'k'.repeat(12);
const prices = {
  'model-a': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
};
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

// An address may come back as "host:port" or as a URL; both are read the same way.
function parts(address) {
  const url = new URL(String(address).includes('://') ? address : `http://${address}`);
  return { host: url.hostname, port: Number(url.port) };
}

async function localHost() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.end('from the allowed host');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  return { port: server.address().port, seen };
}

async function setup(extra = {}) {
  const maker = await startFakeModelMaker();
  const gate = await startGate({ upstream: maker.url, key: KEY, prices, moneyStopUsd: 5, hosts: ['127.0.0.1'], ...extra });
  const gateClosed = { done: false };
  cleanups.push(async () => { if (!gateClosed.done) await gate.close(); }, () => maker.close());
  return { maker, gate, gateClosed };
}

// A plain HTTP request sent through the proxy in its absolute-URL form.
function viaProxy(gate, target) {
  const p = parts(gate.proxyAddress);
  return new Promise((resolveReq, reject) => {
    const req = http.request({ host: p.host, port: p.port, method: 'GET', path: target, headers: { host: new URL(target).host } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// An https-style CONNECT; answers the status line the proxy gives.
function connectVia(gate, host, port) {
  const p = parts(gate.proxyAddress);
  return new Promise((resolveReq, reject) => {
    const socket = net.connect(p.port, p.host, () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });
    let head = '';
    socket.on('data', (c) => {
      head += c.toString('utf8');
      if (head.includes('\r\n\r\n') || head.includes('\r\n')) {
        resolveReq({ status: Number(head.split(' ')[1]), socket, head });
      }
    });
    socket.on('error', reject);
    cleanups.push(() => socket.destroy());
  });
}

test('a listed host is reached through the proxy, by CONNECT and by plain HTTP, and each ask is recorded once per time', async () => {
  const allowed = await localHost();
  const { gate, gateClosed } = await setup();
  const plain = await viaProxy(gate, `http://127.0.0.1:${allowed.port}/hello`);
  assert.equal(plain.status, 200);
  assert.equal(plain.body, 'from the allowed host');
  const tunnel = await connectVia(gate, '127.0.0.1', allowed.port);
  assert.equal(tunnel.status, 200);
  tunnel.socket.write(`GET /through HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(allowed.seen.includes('/through'));
  gateClosed.done = true;
  const record = await gate.close();
  const entries = record.hosts.filter((h) => h.host === '127.0.0.1');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].allowed, true);
  assert.equal(entries[0].times, 2);
  assert.ok(REGISTRY_HOSTS.includes('pypi.org') && REGISTRY_HOSTS.includes('registry.npmjs.org'));
});

test('an unlisted host and a code host, even when listed, are refused with 403 and recorded', async () => {
  const { gate, gateClosed } = await setup({ hosts: ['127.0.0.1', 'github.com'] });
  const other = await viaProxy(gate, 'http://not-listed.example/x');
  assert.equal(other.status, 403);
  const code = await connectVia(gate, 'github.com', 443);
  assert.equal(code.status, 403);
  const raw = await connectVia(gate, 'raw.githubusercontent.com', 443);
  assert.equal(raw.status, 403);
  gateClosed.done = true;
  const record = await gate.close();
  for (const host of ['not-listed.example', 'github.com', 'raw.githubusercontent.com']) {
    const entry = record.hosts.find((h) => h.host === host);
    assert.ok(entry, `${host} is recorded`);
    assert.equal(entry.allowed, false);
    assert.equal(entry.times, 1);
  }
  assert.equal(isCodeHost('Objects.GitHubUserContent.com.'), true);
  assert.equal(isCodeHost('RAW.githubusercontent.com.'), true);
  assert.equal(isCodeHost('gitlab.com'), true);
  assert.equal(isCodeHost('registry.npmjs.org'), false);
});

test('a request through the gate meter address reaches the model maker with the real key, and the record holds no key', async () => {
  const { maker, gate, gateClosed } = await setup();
  maker.reply({ status: 200, json: { type: 'message', model: 'model-a', usage: { input_tokens: 1000, output_tokens: 200 } } });
  const m = parts(gate.meterAddress);
  const res = await fetch(`http://${m.host}:${m.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': gate.token },
    body: JSON.stringify({ model: 'model-a' }),
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(maker.received[0].headers['x-api-key'], KEY);
  assert.ok(gate.spentUsd() > 0);
  gateClosed.done = true;
  const record = await gate.close();
  assert.ok(record.meter);
  assert.ok(!JSON.stringify(record).includes(KEY));
  assert.ok(!JSON.stringify({ meterAddress: gate.meterAddress, proxyAddress: gate.proxyAddress }).includes(KEY));
});

const goodJob = {
  id: 'sample-1',
  kind: 'bug',
  size: 'S',
  request: 'Fix the thing.',
  oldTests: ['node', '--test', 'a'],
  hiddenTests: ['node', '--test', 'b'],
  testFiles: ['test/**'],
};

function jobWith(name, extra) {
  const folder = join('test', '.work', `gate-hosts-${name}-${process.pid}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(folder, 'start'), { recursive: true });
  mkdirSync(join(folder, 'hidden'), { recursive: true });
  writeFileSync(join(folder, 'job.json'), JSON.stringify({ ...goodJob, ...extra }));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('readJob reads hosts, a missing hosts as an empty list, and refuses code hosts and wrong values by the field name', () => {
  assert.deepEqual(readJob(jobWith('none', {})).hosts, []);
  assert.deepEqual(readJob(jobWith('ok', { hosts: ['example.org'] })).hosts, ['example.org']);
  assert.throws(() => readJob(jobWith('gh', { hosts: ['github.com'] })), /hosts[\s\S]*github\.com|github\.com[\s\S]*hosts/);
  assert.throws(() => readJob(jobWith('raw', { hosts: ['raw.githubusercontent.com'] })), /raw\.githubusercontent\.com/);
  assert.throws(() => readJob(jobWith('url', { hosts: ['https://example.org/x'] })), /hosts/);
  assert.throws(() => readJob(jobWith('list', { hosts: 'example.org' })), /hosts/);
});

test('the gate program prints its ready line and writes its record at SIGTERM', async (t) => {
  if (process.platform === 'win32') {
    // Skipped: a program cannot be sent SIGTERM on Windows; the ready line is still checked below.
  }
  const maker = await startFakeModelMaker();
  cleanups.push(() => maker.close());
  const dir = resolve('test', '.work', `gate-program-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const recordFile = join(dir, 'record.json');
  const child = startProgram(process.execPath, [resolve('runner', 'gate.mjs')], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      FULLSHIFT_UPSTREAM: maker.url,
      FULLSHIFT_KEY: KEY,
      FULLSHIFT_MONEY_STOP_USD: '5',
      FULLSHIFT_HOSTS: '127.0.0.1',
      FULLSHIFT_LISTEN: '127.0.0.1',
      FULLSHIFT_RECORD: recordFile,
    },
  });
  cleanups.push(() => endTree(child));
  let out = '';
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  const ready = await new Promise((r, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready line; stderr: ${err}`)), 10000);
    child.stdout.on('data', (c) => {
      out += c.toString('utf8');
      for (const line of out.split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.event === 'ready') { clearTimeout(timer); r(event); }
        } catch { /* partial line */ }
      }
    });
    child.on('exit', () => reject(new Error(`gate ended early; stderr: ${err}`)));
  });
  assert.ok(Number.isInteger(ready.meterPort) && Number.isInteger(ready.proxyPort));
  assert.ok(typeof ready.token === 'string' && ready.token !== KEY);
  assert.ok(!out.includes(KEY));
  if (process.platform === 'win32') {
    t.diagnostic('SIGTERM cannot be sent to a program on Windows; the record at a signal is checked on other systems');
    return;
  }
  const code = await new Promise((r) => { child.on('exit', (c) => r(c)); child.kill('SIGTERM'); });
  assert.equal(code, 0);
  assert.ok(existsSync(recordFile));
  const text = readFileSync(recordFile, 'utf8');
  assert.ok(!text.includes(KEY));
  assert.ok(Array.isArray(JSON.parse(text).hosts));
});

test('the gate program sets its signal handlers before it says it is ready', () => {
  const source = readFileSync(resolve('runner', 'gate.mjs'), 'utf8');
  const handler = source.indexOf("process.on('SIGTERM'");
  const ready = source.indexOf("event: 'ready'");
  assert.ok(handler > 0 && ready > 0, 'both lines are in the source');
  assert.ok(handler < ready, 'the SIGTERM handler comes before the ready line');
});
