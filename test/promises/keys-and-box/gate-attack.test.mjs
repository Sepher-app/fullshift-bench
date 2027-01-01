// Promises for the gate (runner/gate.mjs, runner/host-lists.mjs) that came out of the attack on it.
// wrong/gate.mjs holds the wrong versions each of them was seen to fail on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGate } from '../../../runner/gate.mjs';
import { isPlainHostName } from '../../../runner/host-lists.mjs';
import { loadPrices } from '../../../runner/meter-usage.mjs';
import { endTree, startProgram } from '../../../runner/process.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KEY = 'no-real-key-0123456789';
const SOON_MS = 3000; // today each of these takes a few milliseconds, the money stop up to 200
const DOWN = 'down.job.example'; // no computer has this name
const [MODEL] = Object.keys(loadPrices());

// Nothing leaves this computer, even through a broken gate: every connection to another address is
// noted and ends at the local server behind every name.
let hostPort = 0;
let connected = [];
const realLookup = dns.lookup;
const realConnect = net.Socket.prototype.connect;
dns.lookup = (name, options, callback) => {
  const done = callback ?? options;
  process.nextTick(() => {
    if (name === DOWN) done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' }));
    else if (options?.all) done(null, [{ address: '127.0.0.1', family: 4 }]);
    else done(null, '127.0.0.1', 4);
  });
};
net.Socket.prototype.connect = function connect(...args) {
  const holder = Array.isArray(args[0]) ? args[0] : args;
  const wanted = holder[0];
  assert.equal(typeof wanted, 'object', 'a connection made in a way this stand-in does not know');
  if (wanted.host !== '127.0.0.1') {
    connected.push(wanted.host);
    holder[0] = { ...wanted, port: hostPort, host: net.isIP(wanted.host) ? '127.0.0.1' : wanted.host };
  }
  return realConnect.apply(this, args);
};
// the same for the gate as a program: every name is this computer
const LOCAL_ONLY = `data:text/javascript,${encodeURIComponent(`import dns from 'node:dns';
import net from 'node:net';
dns.lookup = (name, options, callback) => {
  const done = callback ?? options;
  process.nextTick(() => (options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)));
};
const { connect } = net.Socket.prototype;
net.Socket.prototype.connect = function (...args) {
  const holder = Array.isArray(args[0]) ? args[0] : args;
  if (holder[0].host !== '127.0.0.1') holder[0] = { ...holder[0], host: 'localhost', port: Number(process.env.MADE_UP_HOST_PORT) };
  return connect.apply(this, args);
};`)}`;
// a computer can be set to send every request of Node through a proxy of its own; not these
const realAgent = http.globalAgent;
http.globalAgent = new http.Agent({ keepAlive: true });
test.after(() => {
  http.globalAgent.destroy();
  http.globalAgent = realAgent;
  dns.lookup = realLookup;
  net.Socket.prototype.connect = realConnect;
});

/** Waits for something that should come soon, and says what did not. */
async function soon(promise, what) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: not within ${SOON_MS} ms`)), SOON_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The server behind every host and behind the address of the model maker. By the header x-case it repeats what it
 * was sent, never answers, answers in two pieces, or answers at a price. `arrived` gives the next request to a path.
 */
async function startServer() {
  const waiting = new Map();
  const arrived = (path) => new Promise((done) => waiting.set(path, done));
  const server = http.createServer(async (req, res) => {
    const gone = once(res, 'close');
    const body = [];
    try {
      for await (const piece of req) body.push(piece);
    } catch {
      return; // it was broken off
    }
    const which = req.headers['x-case'];
    if (which === 'pieces') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: the first piece\n\n');
    } else if (which === 'price') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: MODEL, usage: { input_tokens: 0, output_tokens: 1e9 } }));
    } else if (which !== 'silent') {
      const whole = Buffer.concat(body);
      res.writeHead(200, { 'x-asked': `${req.method} ${req.url}`, 'content-length': whole.length });
      res.end(whole);
    }
    waiting.get(req.url)?.({ res, gone });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    arrived,
    port: server.address().port,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

/** One request of a tool. `first` is the first piece of the answer, `whole` all of it. */
function send({ port, path, method = 'GET', headers = {}, body, agent = false }) {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent });
  const answer = new Promise((done, reject) => req.on('response', done).on('error', reject));
  const first = answer.then((res) => once(res, 'data')).then(([piece]) => piece.toString());
  const whole = answer.then(async (res) => {
    const pieces = [];
    for await (const piece of res) pieces.push(piece);
    return { status: res.statusCode, asked: res.headers['x-asked'], body: Buffer.concat(pieces), sameConnection: req.reusedSocket };
  });
  for (const promise of [first, whole]) promise.catch(() => {}); // not every case waits for both
  req.end(body);
  return { first, whole, leave: () => req.destroy() };
}

/** Asks for a tunnel and sends `text` in the same moment; gives all that came back once the connection is closed. */
function tunnel(port, host, text = '', to = 443) {
  const socket = net.connect({ port, host: '127.0.0.1' });
  const pieces = [];
  let opened;
  const open = new Promise((done) => (opened = done));
  socket.on('data', (piece) => {
    pieces.push(piece);
    if (Buffer.concat(pieces).includes('\r\n\r\n')) opened();
  });
  socket.on('error', () => {});
  const all = new Promise((done) => socket.on('close', () => done(Buffer.concat(pieces))));
  socket.write(Buffer.concat([Buffer.from(`CONNECT ${host}:${to} HTTP/1.1\r\nHost: a.example\r\n\r\n`), Buffer.from(text)]));
  return { open, all, leave: () => socket.destroy() };
}

/** The gate as a program, ended when the work is done. `said` gives the line with an event once it came. */
async function withProgram(env, work) {
  const child = startProgram(process.execPath, ['--import', LOCAL_ONLY, join(root, 'runner', 'gate.mjs')], {
    cwd: root, env: { ...process.env, NODE_USE_ENV_PROXY: '0', FULLSHIFT_LISTEN: '127.0.0.1', ...env },
  });
  const ended = once(child, 'close');
  const events = [];
  let output = '';
  let look = () => {};
  child.stdout.on('data', (piece) => {
    output += piece;
    const lines = output.split('\n');
    output = lines.pop();
    for (const line of lines) events.push(JSON.parse(line));
    look();
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.stdin.end();
  const said = (name) => new Promise((done) => {
    look = () => {
      const event = events.find((e) => e.event === name);
      if (event) done(event);
    };
    look();
  });
  try {
    await work({ ready: await soon(said('ready'), 'the gate started as a program'), events, said });
  } finally {
    await endTree(child);
    child.kill('SIGKILL'); // where the system refuses to end a whole tree
    await ended;
  }
}

test('A request to an open host and its answer arrive whole, a host that cannot be reached is told as an error, and no earlier request on a connection opens a closed host', { timeout: 30000 }, async () => {
  const label = 'a'.repeat(60);
  const hosts = [
    'files.job.example', 'Files.Capital.Example', 'localhost', 'x', '3.job.example', 'with-hyphen--two.example',
    `${label}.example`, `${label}.${label}.${label}.${label}.example`, // 251 letters, and 253 are allowed
    'notgithub.com', 'docs-sr.ht', 'github.com.job.example', // like a code host, and none
  ];
  for (const host of hosts) assert.ok(isPlainHostName(host), `a job may not name ${host}`);
  const body = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7 + (i >> 8)) % 256)); // every byte, and several pieces
  const path = '/a/package?write=true&of=%2Fscope&of=two';
  const server = await startServer();
  hostPort = server.port;
  const gate = await startGate({ hosts: [...hosts, DOWN] });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const left = [];
  const ask = (host, more) => {
    const sent = send({ port: gate.proxyPort, path: `http://${host}${path}`, ...more });
    left.push(sent);
    return soon(sent.whole, `an answer for ${host}`);
  };
  const askTunnel = (host, text) => {
    const sent = tunnel(gate.proxyPort, host, text);
    left.push(sent);
    return soon(sent.all, `the end of the tunnel to ${host}`);
  };
  try {
    for (const host of hosts) {
      for (const method of ['POST', 'PUT']) {
        const got = await ask(host, { method, body });
        assert.deepEqual([got.status, got.asked], [200, `${method} ${path}`], host);
        assert.ok(got.body.equals(body), `${method} ${host}: ${got.body.length} of ${body.length} bytes came back`);
      }
      // the tool may send its first bytes together with its CONNECT
      const first = Buffer.concat([Buffer.from(`POST ${path} HTTP/1.1\r\nHost: a.example\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`), body]);
      const got = await askTunnel(host, first);
      assert.match(got.subarray(0, 300).toString('latin1'), /^HTTP\/1\.1 200 [^\r]*\r\n\r\nHTTP\/1\.1 200 /, `CONNECT ${host}`);
      assert.ok(got.subarray(-body.length).equals(body), `CONNECT ${host}: the bytes did not come back`);
    }

    const down = await ask(DOWN);
    assert.ok(down.status >= 500, `a host that cannot be reached was answered with ${down.status}`);
    assert.doesNotMatch((await askTunnel(DOWN)).toString('latin1'), /^HTTP\/1\.1 200/, 'a tunnel to a host that cannot be reached');

    // one connection, kept open, with an open and a closed host in turn
    connected = [];
    const kept = [];
    for (const host of ['files.job.example', 'closed.example', 'github.com', 'files.job.example', 'closed.example']) {
      const { status, sameConnection } = await ask(host, { agent });
      kept.push([host, status, sameConnection]);
    }
    assert.deepEqual(kept, [
      ['files.job.example', 200, false], ['closed.example', 403, true], ['github.com', 403, true],
      ['files.job.example', 200, true], ['closed.example', 403, true],
    ]);
    assert.deepEqual(connected.filter((host) => host !== 'files.job.example'), [], 'a closed host was reached');

    // the program gets its hosts as one text
    await withProgram({ FULLSHIFT_KEY: '', FULLSHIFT_HOSTS: 'one.example,two.example, three.example', MADE_UP_HOST_PORT: String(server.port) }, async ({ ready }) => {
      for (const [host, status] of [['one.example', 200], ['two.example', 200], ['three.example', 200], ['four.example', 403]]) {
        assert.equal((await ask(host, { port: ready.proxyPort })).status, status, `${host}, asked of the program`);
      }
    });
  } finally {
    for (const sent of left) sent.leave();
    agent.destroy();
    await gate.close();
    await server.close();
  }
});

test('An answer of the model maker reaches the tool piece by piece, a tool that goes away ends its request there, and the money stop is said while the tool still runs', { timeout: 30000 }, async () => {
  const server = await startServer();
  const upstream = `http://127.0.0.1:${server.port}`;
  const gate = await startGate({ upstream, key: KEY, prices: loadPrices(), moneyStopUsd: 1 });
  const left = [];
  const ask = (which, path, at = { port: gate.meterPort, token: gate.token }) => {
    const sent = send({ port: at.port, path, method: 'POST', headers: { 'x-api-key': at.token, 'x-case': which }, body: JSON.stringify({ model: MODEL }) });
    left.push(sent);
    return sent;
  };
  try {
    const whole = server.arrived('/v1/messages?whole');
    const tool = ask('pieces', '/v1/messages?whole');
    const { res } = await soon(whole, 'the request at the maker');
    // the maker sends the rest only once the tool has the first piece
    assert.equal(await soon(tool.first, 'the first piece of the answer'), 'data: the first piece\n\n');
    res.end('data: the last piece\n\n');
    assert.equal((await soon(tool.whole, 'the rest of the answer')).body.toString(), 'data: the first piece\n\ndata: the last piece\n\n');

    for (const which of ['silent', 'pieces']) {
      const path = `/v1/messages?left-${which}`;
      const arrived = server.arrived(path);
      const leaving = ask(which, path);
      const { gone } = await soon(arrived, 'the request at the maker');
      if (which === 'pieces') await soon(leaving.first, 'the first piece of the answer');
      leaving.leave();
      await soon(gone, `the end of the request at the maker (${which}) after the tool went away`);
    }

    await withProgram({ FULLSHIFT_UPSTREAM: upstream, FULLSHIFT_KEY: KEY, FULLSHIFT_MONEY_STOP_USD: '1' }, async ({ ready, events, said }) => {
      const at = { port: ready.meterPort, token: ready.token };
      const arrived = server.arrived('/v1/messages?still-running');
      ask('silent', '/v1/messages?still-running', at);
      await soon(arrived, 'the request at the maker');
      assert.deepEqual(events.map((e) => e.event), ['ready'], 'said before any money was spent');
      assert.equal((await soon(ask('price', '/v1/messages', at).whole, 'the answer that costs')).status, 200);
      await soon(said('money stop'), 'the money stop');
    });
  } finally {
    for (const sent of left) sent.leave();
    await gate.close();
    await server.close();
  }
});

test('The gate ends at once and its record holds every host that was reached, also while tunnels are open and a host and the model maker never answer', { timeout: 30000 }, async () => {
  const hosts = Array.from({ length: 300 }, (_, i) => `host-${i}.example`);
  const server = await startServer();
  hostPort = server.port;
  const gate = await startGate({ upstream: `http://127.0.0.1:${server.port}`, key: KEY, prices: loadPrices(), moneyStopUsd: 1, hosts });
  const left = [];
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (const host of hosts) {
      assert.equal((await soon(send({ port: gate.proxyPort, path: `http://${host}/`, agent }).whole, host)).status, 200, host);
    }
    for (const host of hosts.slice(0, 2)) {
      const opened = tunnel(gate.proxyPort, host);
      left.push(opened);
      await soon(opened.open, `a tunnel to ${host}`);
    }
    for (const [path, sent] of [
      ['/host', { port: gate.proxyPort, path: `http://${hosts[2]}/host`, headers: { 'x-case': 'silent' } }],
      ['/v1/messages', { port: gate.meterPort, path: '/v1/messages', method: 'POST', headers: { 'x-case': 'silent', 'x-api-key': gate.token }, body: JSON.stringify({ model: MODEL }) }],
    ]) {
      const arrived = server.arrived(path);
      left.push(send(sent));
      await soon(arrived, `the request to ${path}`);
    }
    const record = await soon(gate.close(), 'the end of the gate');
    assert.deepEqual(record.hosts, hosts.map((host, i) => ({ host, allowed: true, times: i < 3 ? 2 : 1 })));
    assert.equal(record.meter.requests, 1, 'the request to the maker in the record');
  } finally {
    for (const sent of left) sent.leave();
    agent.destroy();
    await server.close();
    await gate.close();
  }
});
