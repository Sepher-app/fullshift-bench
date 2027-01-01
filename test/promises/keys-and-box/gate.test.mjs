// Promises for the gate (runner/gate.mjs, runner/host-lists.mjs). PROMISES.md lists them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { startGate } from '../../../runner/gate.mjs';
import { madeUp } from './made-up.mjs';

const REGISTRIES = ['registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org'];
const CODE_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'sourceforge.net', 'sr.ht', 'githubusercontent.com',
  'github.io', 'gitlab.io', 'cdn.jsdelivr.net', 'raw.githack.com', 'web.archive.org'];
const ASKS = ['plain', 'CONNECT'];

// Nothing leaves this computer, even through a broken gate. Every name looked up is noted and is
// 127.0.0.1. Every connection is noted as it was wanted and ends at the local server: an IP
// address is never looked up, so the lookup alone would not see it.
let lookedUp = [];
let connected = [];
let proxyPort = 0;
let localPort = 0;
const realLookup = dns.lookup;
const realConnect = net.Socket.prototype.connect;
dns.lookup = (name, options, callback) => {
  const done = callback ?? options;
  lookedUp.push(name);
  process.nextTick(() => (options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)));
};
net.Socket.prototype.connect = function connect(...args) {
  const holder = Array.isArray(args[0]) ? args[0] : args;
  const wanted = holder[0];
  assert.equal(typeof wanted, 'object', 'a connection made in a way this stand-in does not know');
  if (Number(wanted.port) !== proxyPort) {
    connected.push(`${wanted.host}:${wanted.port}`);
    holder[0] = { ...wanted, port: localPort, host: net.isIP(wanted.host) ? '127.0.0.1' : wanted.host };
  }
  return realConnect.apply(this, args);
};
// a computer can be set to send every request of Node through a proxy of its own; not these
const realAgent = http.globalAgent;
http.globalAgent = new http.Agent({ keepAlive: true });
test.after(() => {
  http.globalAgent.destroy();
  http.globalAgent = realAgent;
  dns.lookup = realLookup;
  net.Socket.prototype.connect = realConnect;
});

/** A real gate and a local server behind every name, ended when the work is done. */
async function withGate(hosts, work) {
  const requests = [];
  const redirects = new Map();
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const away = redirects.get(req.url);
    res.writeHead(away ? away.status : 200, { connection: 'close', ...(away && { location: away.location }) });
    res.end(`answer to ${req.url}`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  localPort = server.address().port;
  const gate = await startGate({ hosts });
  proxyPort = gate.proxyPort;
  let count = 0;

  /** Asks the gate for an address written just so; says what came back and what was reached. */
  const ask = async (way, address, port) => {
    count += 1;
    const path = `/case-${count}`;
    return { path, ...(await askFor(way, address, port, path)) };
  };
  const askFor = (way, address, port, path) => new Promise((resolve, reject) => {
    lookedUp = [];
    connected = [];
    requests.length = 0;
    const get = (target) => `GET ${target} HTTP/1.1\r\nHost: a.example\r\nConnection: close\r\n\r\n`;
    const socket = net.connect(proxyPort, '127.0.0.1', () => {
      socket.write(way === 'plain'
        ? get(`http://${address}${port ? `:${port}` : ''}${path}`)
        : `CONNECT ${address}:${port ?? 443} HTTP/1.1\r\nHost: a.example\r\n\r\n`);
    });
    let text = '';
    let gateStatus;
    socket.setTimeout(5000, () => socket.destroy(new Error(`no answer to ${way} ${address}`)));
    socket.on('data', (piece) => {
      text += piece.toString('latin1');
      if (gateStatus || !text.includes('\r\n\r\n')) return;
      gateStatus = Number(text.split(' ')[1]);
      if (way === 'CONNECT' && gateStatus === 200) {
        text = '';
        socket.write(get(path));
      }
    });
    socket.on('error', reject);
    socket.on('close', () => resolve({
      gateStatus,
      status: Number(text.split(' ')[1]),
      location: /^location: (.*)\r$/im.exec(text)?.[1],
      body: text.slice(text.indexOf('\r\n\r\n') + 4),
      lookedUp: [...lookedUp],
      connected: [...connected],
      requests: [...requests],
    }));
  });

  try {
    await work({ ask, redirects, close: () => gate.close() });
  } finally {
    await gate.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const plainly = (host) => host.toLowerCase().replace(/\.+$/, '');

function assertNotReached(answer, what) {
  assert.deepEqual([answer.lookedUp, answer.connected, answer.requests], [[], [], []], `${what} was reached`);
  assert.ok([400, 403].includes(answer.gateStatus), `${what} was answered with ${answer.gateStatus}`);
}

function assertReached(answer, host, port, what) {
  assert.deepEqual(answer.lookedUp.map(plainly), [host], `${what}: looked up`);
  assert.deepEqual(answer.connected.map((c) => c.replace(/\.*:/, ':').toLowerCase()), [`${host}:${port}`], `${what}: connected`);
  assert.deepEqual(answer.requests, [answer.path], `${what}: requests at the host`);
}

/** Counts cases by a name, to show at the end that each kind really came. */
function counter() {
  const counts = {};
  return { counts, add: (name) => { counts[name] = (counts[name] ?? 0) + 1; } };
}

const words = (made) => ({
  word: () => made.text(made.number(3, 10)),
  // at least one capital, the rest as it falls
  capitals: (host) => host[0].toUpperCase() + [...host.slice(1)].map((c) => made.pick([c, c.toUpperCase()])).join(''),
  dots: () => '.'.repeat(made.number(1, 2)),
  port: () => made.pick([443, 8080, 8443, made.number(1024, 65000)]),
});

test('A package registry or a host the job names is reached however its address is written', { timeout: 30000 }, async () => {
  const made = madeUp(11);
  const { word, capitals, dots, port } = words(made);
  const named = Array.from({ length: 12 }, () => `${word()}.${word()}.example`);
  const ways = {
    'as it is': (host) => [host],
    capitals: (host) => [capitals(host)],
    'a trailing dot': (host) => [`${host}${dots()}`],
    'a port': (host) => [host, port()],
    'all of them': (host) => [`${capitals(host)}${dots()}`, port()],
  };
  const came = counter();
  await withGate(named.map((host, i) => (i % 2 ? capitals(host) : host)), async ({ ask, close }) => {
    for (const host of [...REGISTRIES, ...named]) {
      for (const [way, write] of Object.entries(ways)) {
        for (const how of ASKS) {
          const [address, at] = write(host);
          const what = `${how} ${address}${at ? `:${at}` : ''}`;
          const answer = await ask(how, address, at);
          assertReached(answer, host, at ?? (how === 'plain' ? 80 : 443), what);
          assert.equal(answer.status, 200, what);
          assert.ok(answer.body.includes(`answer to ${answer.path}`), `${what}: the answer did not come back`);
          came.add(`${how}, ${way}`);
        }
      }
    }
    // one line for each host, however often and in whatever way it was asked for
    const line = (host) => ({ host, allowed: true, times: 10 });
    assert.deepEqual((await close()).hosts, [...REGISTRIES, ...named].map(line));
  });
  assert.equal(Object.keys(came.counts).length, 10);
  for (const [name, count] of Object.entries(came.counts)) assert.equal(count, 16, name);
});

test('A host that is neither a package registry nor named by the job is never reached, however its address is written', { timeout: 30000 }, async () => {
  const made = madeUp(12);
  const { word, capitals, dots, port } = words(made);
  const jobHost = 'files.job.example';
  const known = () => made.pick([...REGISTRIES, jobHost]);
  const name = () => `${word()}.example`;
  const last = () => made.number(1, 254);
  // an address of this computer, or one kept for examples
  const four = () => made.pick([[127, 0, 0, 1], [127, 0, 0, last()], [192, 0, 2, last()]]);
  const whole = (parts) => parts.reduce((sum, part) => sum * 256 + part, 0);
  const hex = (n) => `0x${n.toString(16)}`;
  const kinds = {
    'a made-up name': () => made.pick([name(), `${word()}.${name()}`, word(), 'localhost']),
    capitals: () => capitals(name()),
    'a trailing dot': () => `${name()}${dots()}`,
    'something in front of a registry': () => `${word()}${made.pick(['.', '-', ''])}${known()}`,
    'something behind a registry': () => `${known()}${made.pick([`.${name()}`, `-${name()}`, word(), `.${word()}`])}`,
    'a registry cut short or changed': () => {
      const host = known();
      return made.pick([host.slice(host.indexOf('.') + 1), host.slice(1), host.replace('.', '-'), host.replace('.', '')]);
    },
    'a user name in front': () => made.pick([`${word()}@${name()}`, `${word()}:${word()}@${name()}`]),
    'a registry in front of an @': () => made.pick([`${known()}@${name()}`, `${known()}:443@${name()}`, `${known()}@${four().join('.')}`]),
    'a registry behind a question mark': () => `${name()}?@${known()}`,
    'dotted address': () => four().join('.'),
    'dotted address, a trailing dot': () => `${four().join('.')}.`,
    'whole number': () => `${whole(four())}`,
    hex: () => made.pick([hex(whole(four())), four().map(hex).join('.')]),
    'octal or shortened': () => made.pick([four().map((part) => `0${part.toString(8)}`).join('.'), '127.1', '127.0.1', '0']),
    'IPv6 in brackets': () => made.pick(['[::1]', '[0:0:0:0:0:0:0:1]', '[::]', `[2001:db8::${last().toString(16)}]`]),
    'IPv4 inside IPv6': () => `[::ffff:${four().join('.')}]`,
    'brackets around the rest': () => `[${made.pick([name(), four().join('.'), `${known()}.${name()}`])}]`,
  };
  const came = counter();
  const byGate = counter();
  await withGate([jobHost], async ({ ask, close }) => {
    // the stand-ins are really what the gate goes through
    for (const how of ASKS) assertReached(await ask(how, jobHost, 8080), jobHost, 8080, `${how} ${jobHost}`);
    for (const [kind, write] of Object.entries(kinds)) {
      for (let i = 0; i < 12; i += 1) {
        const address = write();
        const at = i % 2 ? port() : undefined;
        for (const how of ASKS) {
          const answer = await ask(how, address, at);
          assertNotReached(answer, `${how} ${address}${at ? `:${at}` : ''} (${kind})`);
          came.add(`${how}, ${kind}, ${at ? 'a port' : 'no port'}`);
          if (answer.gateStatus === 403) byGate.add(how);
        }
      }
    }
    assert.deepEqual((await close()).hosts.filter((h) => h.allowed).map((h) => h.host), [jobHost], 'written down as allowed');
  });
  assert.equal(Object.keys(came.counts).length, 17 * 4);
  for (const [kind, count] of Object.entries(came.counts)) assert.equal(count, 6, kind);
  // most were understood and refused, not just unreadable
  for (const how of ASKS) assert.ok(byGate.counts[how] >= 170, `${how}: only ${byGate.counts[how]} refused as not allowed`);
});

test('No name of a code host is ever let through, even when the job names it and however it is written', { timeout: 30000 }, async () => {
  const made = madeUp(13);
  const { word, capitals, dots, port } = words(made);
  const ways = {
    'as it is': (host) => [host],
    capitals: (host) => [capitals(host)],
    'a trailing dot': (host) => [`${host}${dots()}`],
    'a port': (host) => [host, port()],
    'all of them': (host) => [`${capitals(host)}${dots()}`, port()],
    'a user name in front': (host) => [made.pick([`${word()}@${host}`, `${word()}:${word()}@${host}`])],
    'a registry in front of an @': (host) => [made.pick([`${made.pick(REGISTRIES)}@${host}`, `${made.pick(REGISTRIES)}:443@${host}`])],
    brackets: (host) => [`[${host}]`],
    'percent signs': (host) => [made.pick([host.replace('.', '%2e'), `%${host.charCodeAt(0).toString(16)}${host.slice(1)}`])],
  };
  const hosts = CODE_HOSTS.flatMap((host) => [host, `${word()}.${host}`, `${word()}.${word()}.${host}`]);
  const named = hosts.flatMap((host) => [host, capitals(host), `${host}.`]);
  const came = counter();
  const byGate = counter();
  await withGate(['files.job.example', ...named], async ({ ask, close }) => {
    for (const how of ASKS) assertReached(await ask(how, 'files.job.example', 8080), 'files.job.example', 8080, how);
    for (const host of hosts) {
      for (const [way, write] of Object.entries(ways)) {
        for (const how of ASKS) {
          const [address, at] = write(host);
          const answer = await ask(how, address, at);
          assertNotReached(answer, `${how} ${address}${at ? `:${at}` : ''} (${way})`);
          came.add(`${how}, ${way}`);
          if (answer.gateStatus === 403) byGate.add(how);
        }
      }
    }
    assert.deepEqual((await close()).hosts.filter((h) => h.allowed).map((h) => h.host), ['files.job.example'], 'written down as allowed');
  });
  assert.equal(Object.keys(came.counts).length, 18);
  for (const [name, count] of Object.entries(came.counts)) assert.equal(count, 36, name);
  for (const how of ASKS) assert.ok(byGate.counts[how] >= 250, `${how}: only ${byGate.counts[how]} refused as not allowed`);
});

test('A redirect to a closed host is handed back as it came, and following it through the gate is refused', { timeout: 30000 }, async () => {
  const made = madeUp(14);
  const { word, capitals, dots, port } = words(made);
  const targets = {
    'a code host': () => made.pick([made.pick(CODE_HOSTS), `${word()}.${made.pick(CODE_HOSTS)}`]),
    'a host not named': () => made.pick([`${word()}.example`, `${made.pick(REGISTRIES)}.${word()}.example`, '127.0.0.1', `192.0.2.${made.number(1, 254)}`]),
  };
  const ways = {
    'as it is': (host) => host,
    capitals: (host) => capitals(host),
    'a trailing dot': (host) => `${host}${dots()}`,
    'a port': (host) => `${host}:${port()}`,
    'a registry in front of an @': (host) => `${made.pick(REGISTRIES)}@${host}`,
  };
  const came = counter();
  await withGate(['files.job.example', ...CODE_HOSTS], async ({ ask, redirects }) => {
    let count = 0;
    for (const [target, choose] of Object.entries(targets)) {
      for (const [way, write] of Object.entries(ways)) {
        for (const status of [301, 302, 303, 307, 308]) {
          for (const how of ASKS) {
            count += 1;
            const from = made.pick([...REGISTRIES, 'files.job.example']);
            const location = `${made.pick(['http://', '//'])}${write(choose())}/away`;
            const what = `${how} ${from}, ${status} to ${location}`;
            redirects.set(`/case-${count}`, { status, location });
            const answer = await ask(how, from, 8080);
            assertReached(answer, from, 8080, what);
            assert.deepEqual([answer.status, answer.location], [status, location], what);

            // followed as it is written
            const [, address, at] = /\/\/(.*?)(?::(\d+))?\/away$/.exec(location);
            count += 1;
            assertNotReached(await ask(how, address, at), `${what}, followed`);
            came.add(`${how}, ${target}, ${way}`);
          }
        }
      }
    }
  });
  assert.equal(Object.keys(came.counts).length, 20);
  for (const [name, count] of Object.entries(came.counts)) assert.equal(count, 5, name);
});
