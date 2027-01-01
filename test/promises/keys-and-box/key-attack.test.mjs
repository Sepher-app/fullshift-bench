// Promises for the real key and the money (runner/cost-meter.mjs, runner/run-once.mjs, runner/product.mjs) that came
// out of the attack on them. wrong/key.mjs holds the wrong versions each of them was seen to fail on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { startCostMeter } from '../../../runner/cost-meter.mjs';
import { loadPrices } from '../../../runner/meter-usage.mjs';
import { endTree } from '../../../runner/process.mjs';
import { runOnce } from '../../../runner/run-once.mjs';
import { createPretendDocker } from '../../helpers/pretend-docker.mjs';
import { madeUp } from './made-up.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const work = join(root, 'test', '.work', `promises-key-attack-${process.pid}`);
const SIGNS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const made = madeUp(51);
const KEY = `sk-made-up-${made.text(32, SIGNS)}`;
const PLAN = `plan-made-up-${made.text(32, SIGNS)}`;
const PRODUCT_KEY = `product-made-up-${made.text(32, SIGNS)}`;
const PAYS = { key: KEY, plan: PLAN };
const SOON_MS = 5000; // today each of these takes a few milliseconds
const RUN_ENDS_MS = 20000; // today the longest run here takes about 3 seconds

// --- what is made here, and its end ---

const stopAll = new AbortController();
const going = [];
const programs = new Set();
const servers = new Set();
const meters = new Set();
const docker = createPretendDocker(); // one Docker for all whole runs, as on a real computer
process.env.GIT_CEILING_DIRECTORIES = work; // git never looks for a repository above the folders of this test

// Nothing leaves this computer, even through a broken meter: every connection to another address ends at a local server.
let elsewherePort = 0;
const realLookup = dns.lookup;
const realConnect = net.Socket.prototype.connect;
dns.lookup = (name, options, callback) => {
  const done = callback ?? options;
  process.nextTick(() => (options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)));
};
net.Socket.prototype.connect = function connect(...args) {
  const holder = Array.isArray(args[0]) ? args[0] : args;
  const wanted = holder[0];
  assert.equal(typeof wanted, 'object', 'a connection made in a way this stand-in does not know');
  if (!wanted.path && wanted.host !== '127.0.0.1') holder[0] = { ...wanted, host: '127.0.0.1', port: elsewherePort };
  return realConnect.apply(this, args);
};
// a computer can be set to send every request of Node through a proxy of its own; not these
const realAgent = http.globalAgent;
http.globalAgent = new http.Agent({ keepAlive: true });

test.after(async () => {
  stopAll.abort();
  // a program is also ended by itself, as ending a whole tree is refused on some computers
  for (const child of programs) {
    await endTree(child);
    child.kill('SIGKILL');
  }
  for (const name of docker.containers.keys()) await docker.kill({ name });
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const meter of meters) await soon(meter.close(), 'the end of a meter').catch(() => {});
  await soon(Promise.allSettled(going), 'the end of the runs').catch(() => {});
  http.globalAgent.destroy();
  http.globalAgent = realAgent;
  dns.lookup = realLookup;
  net.Socket.prototype.connect = realConnect;
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Waits for something that should come soon, and says what did not. */
async function soon(promise, what, ms = SOON_MS) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A local server. `asks` holds every request it got, with its key, its address and its whole body. */
async function startServer(answer) {
  const asks = [];
  const server = http.createServer(async (req, res) => {
    const body = [];
    try {
      for await (const piece of req) body.push(piece);
    } catch {
      return; // it was broken off
    }
    const key = req.headers['x-api-key'] ?? /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const ask = { key, url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(body) };
    asks.push(ask);
    answer(res, ask, asks.length);
  });
  servers.add(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { asks, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

async function startMeter(options) {
  const meter = await startCostMeter(options);
  meters.add(meter);
  return {
    ...meter,
    port: Number(new URL(meter.url).port),
    close: () => {
      meters.delete(meter);
      return soon(meter.close(), 'the record of the meter');
    },
  };
}

/** One request of a tool: the answer, or what came of it when it was cut off. The tool goes away once `enough` came. */
function ask(meter, pay, { path = '/v1/messages', method = 'POST', body = '', token = meter.token, headers = {}, agent = false, enough } = {}) {
  const shown = token === null ? {} : pay === 'plan' ? { authorization: `Bearer ${token}` } : { 'x-api-key': token };
  return soon(new Promise((done) => {
    const got = { status: null, headers: {}, body: '' };
    const req = http.request({ host: '127.0.0.1', port: meter.port, path, method, agent, headers: { 'content-type': 'application/json', ...shown, ...headers } }, (res) => {
      Object.assign(got, { status: res.statusCode, headers: res.headers });
      res.on('data', (piece) => {
        got.body += piece.toString('latin1');
        if (enough && got.body.includes(enough)) req.destroy();
      });
      res.on('error', () => {}).on('close', () => done(got));
    });
    req.on('error', () => done(got));
    req.end(body);
  }), `${pay}: an answer for ${method} ${path}`);
}

// --- who opens the meter, and where the key goes ---

test('Only the token made for this very meter opens it, and what it lets through goes once and whole to the model maker and never to another address', { timeout: 30000 }, async () => {
  const MODEL = 'a-model';
  const prices = { [MODEL]: { input: 1, output: 2, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 } };
  const body = JSON.stringify({ model: MODEL });
  const elsewhere = await startServer((res) => res.end('elsewhere'));
  elsewherePort = elsewhere.port;
  const maker = await startServer((res, { headers }) => {
    const [what, status, location] = (headers['x-case'] ?? '').split(' ');
    if (what === 'break-off') return res.socket.destroy();
    if (what === 'redirect') res.writeHead(Number(status), { location });
    res.end('{}');
  });
  for (const [pay, key] of Object.entries(PAYS)) {
    const start = (upstream = maker.url) => startMeter({ upstream, key, pay, prices, moneyStopUsd: 1 });
    const earlier = await start();
    await earlier.close();
    const [meter, beside] = await Promise.all([start(), start()]);
    const own = meter.token;
    const last = own.at(-1) === '0' ? '1' : '0';
    const WRONG = {
      none: null, empty: '', 'of an earlier meter': earlier.token, 'of a meter in the same moment': beside.token,
      'its first half': own.slice(0, own.length / 2), 'all but its last sign': own.slice(0, -1), 'its last sign changed': own.slice(0, -1) + last,
    };
    for (const [which, token] of Object.entries(WRONG)) {
      assert.equal((await ask(meter, pay, { token, body })).status, 401, `${pay}, a token: ${which}`);
    }
    assert.equal(maker.asks.length, 0, `${pay}: the maker was asked without the right token`);

    // a tool, or the maker, that names another address
    for (const path of ['//another.example/v1/messages', 'http://another.example/v1/messages', '/v1/messages?to=http://another.example/']) {
      await ask(meter, pay, { path, body });
      assert.deepEqual(elsewhere.asks.map((a) => a.key), [], `${pay}: ${path} led to another address`);
    }
    for (const status of [301, 302, 303, 307, 308]) {
      for (const location of ['http://another.example/v1/messages', '/v1/moved']) {
        const before = maker.asks.length;
        const got = await ask(meter, pay, { body, headers: { 'x-case': `redirect ${status} ${location}` } });
        const what = `${pay}: ${status} to ${location}`;
        assert.deepEqual(elsewhere.asks.map((a) => a.key), [], `${what} led to another address`);
        assert.deepEqual([got.status, got.headers.location, maker.asks.length], [status, location, before + 1], what);
      }
    }

    // once and whole, with the real key
    const large = JSON.stringify({ model: MODEL, text: 'x'.repeat(31 * 1024 * 1024) }); // the model maker takes up to 32 megabytes
    assert.equal((await ask(meter, pay, { body: large })).status, 200, `${pay}: a large request`);
    assert.equal(maker.asks.at(-1).key, key);
    assert.ok(maker.asks.at(-1).body.equals(Buffer.from(large)), `${pay}: a large request did not arrive whole`);
    const behindPath = await start(`${maker.url}/a/path/`);
    assert.equal((await ask(behindPath, pay, { path: '/v1/messages?beta=true', body })).status, 200);
    assert.equal(maker.asks.at(-1).url, '/a/path/v1/messages?beta=true', `${pay}: a maker behind a path`);

    const before = maker.asks.length;
    const got = await ask(meter, pay, { body, headers: { 'x-case': 'break-off' } });
    assert.deepEqual([got.status, maker.asks.length], [502, before + 1], `${pay}: the maker breaks off, and is asked once`);
    for (const each of [meter, beside, behindPath]) await each.close();
    maker.asks.length = 0;
  }
});

// --- what is counted ---

const PRICES = {
  cheap: { input: 1, output: 2, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 },
  dear: { input: 10, output: 40, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 },
};
const usd = ({ model, input, output }) => (input * PRICES[model].input + output * PRICES[model].output) / 1e6;
const near = (got, wanted, what) => assert.ok(Math.abs(got - wanted) < 1e-9, `${what}: ${got} dollars, not ${wanted}`);

/** A maker that bills what the body of a request names, in the way it names. */
async function startBillingMaker() {
  let secondCame;
  const second = new Promise((r) => (secondCame = r));
  return startServer(async (res, { headers, body }) => {
    if (!body.length) return res.end('{}');
    const { model, input, output, way } = JSON.parse(body);
    if (way === 'answered after the second') await second;
    if (way === 'the second') secondCame();
    if (/^streamed/.test(way)) {
      const event = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      event('message_start', { message: { model, usage: { input_tokens: input, output_tokens: 1 } } });
      if (way === 'streamed, large') for (let i = 0; i < 48; i += 1) event('content_block_delta', { text: 'x'.repeat(64 * 1024) });
      event('message_delta', { usage: { output_tokens: output } });
      if (way === 'streamed, the maker breaks off') setTimeout(() => res.socket?.destroy(), 20);
      else if (way !== 'streamed, the tool goes away') res.end();
      return;
    }
    const text = JSON.stringify({ type: 'message', model, usage: { input_tokens: input, output_tokens: output } });
    const packed = /gzip/.test(headers['accept-encoding'] ?? '');
    res.writeHead(200, { 'content-type': 'application/json', ...(packed && { 'content-encoding': 'gzip' }) });
    res.end(packed ? gzipSync(text) : text);
  });
}

test('The cost of a message is counted once and at the price of its own model, however its answer comes or breaks off and however many there are, and once the money stop is reached no request goes on', { timeout: 30000 }, async () => {
  const bill = (model, way = 'whole') => ({ model, way, input: 1000, output: 3000 });
  const SAID = {
    'one answer': [bill('cheap')],
    'the same request twice': [bill('cheap'), bill('cheap')],
    'a cheap model, then a dear one, then the cheap one': [bill('cheap'), bill('dear'), bill('cheap')],
    'streamed': [bill('dear', 'streamed')],
    'three megabytes, the number of tokens at its end': [bill('dear', 'streamed, large')],
    'the maker breaks off': [bill('dear', 'streamed, the maker breaks off')],
    'the tool goes away': [bill('dear', 'streamed, the tool goes away')],
  };
  const check = (record, bills, what) => {
    const sum = (list) => list.reduce((all, each) => all + usd(each), 0);
    assert.equal(record.requests, bills.length, `${what}: requests`);
    near(record.spentUsd, sum(bills), what);
    assert.deepEqual(Object.keys(record.models).sort(), [...new Set(bills.map((b) => b.model))].sort(), what);
    for (const [model, { usage, usd: cost }] of Object.entries(record.models)) {
      const own = bills.filter((b) => b.model === model);
      near(cost, sum(own), `${what}, ${model}`);
      assert.deepEqual([usage.input, usage.output], [own.length * 1000, own.reduce((all, b) => all + b.output, 0)], `${what}, ${model}: tokens`);
    }
  };
  for (const [pay, key] of Object.entries(PAYS)) {
    const maker = await startBillingMaker();
    const start = (moneyStopUsd) => startMeter({ upstream: maker.url, key, pay, prices: PRICES, moneyStopUsd });
    // a tool may ask for compressed answers, as most programs do
    const send = (meter, body, more) => ask(meter, pay, {
      body: JSON.stringify(body), headers: { 'accept-encoding': 'gzip, br' }, enough: body.way === 'streamed, the tool goes away' ? 'message_delta' : undefined, ...more,
    });
    for (const [what, bills] of Object.entries(SAID)) {
      const meter = await start(Infinity);
      for (const each of bills) await send(meter, each);
      // that the tool has gone is noticed a moment later; an answer still open when the meter ends is in DOUBTS.md
      for (let i = 0; i < 200 && meter.spentUsd() === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      check(await meter.close(), bills, `${pay}, ${what}`);
    }

    // a dear answer on its way while a cheap one is asked for
    const both = await start(Infinity);
    const pair = [bill('dear', 'answered after the second'), bill('cheap', 'the second')];
    const first = send(both, pair[0]);
    for (const asked = maker.asks.length; maker.asks.length === asked && both.requests().length === 0;) await new Promise((r) => setTimeout(r, 5));
    await Promise.all([first, send(both, pair[1])]);
    check(await both.close(), pair, `${pay}, two in the same moment`);

    // 600 small answers, each less than half a cent
    const many = await start(Infinity);
    const small = { model: 'cheap', input: 1000, output: 500 };
    const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    await Promise.all(Array.from({ length: 600 }, () => send(many, small, { agent })));
    check(await many.close(), Array(600).fill(small), `${pay}, 600 small answers`);
    agent.destroy();

    // the money stop: reached to the cent by two answers on one connection, or by one that breaks off
    const quarter = { model: 'cheap', way: 'whole', input: 0, output: 125000 };
    for (const [what, bills] of Object.entries({
      'two answers': [quarter, quarter],
      'an answer that breaks off': [{ ...quarter, output: 250000, way: 'streamed, the maker breaks off' }],
    })) {
      const one = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const meter = await start(0.5);
      for (const each of bills) assert.equal((await send(meter, each, { agent: one })).status, 200, `${pay}, ${what}: refused before the money stop`);
      const asked = maker.asks.length;
      for (const more of [{}, { method: 'GET', path: '/v1/models', body: '' }]) {
        assert.equal((await send(meter, quarter, { agent: one, ...more })).status, 402, `${pay}, ${what}: past the money stop ${more.path ?? 'a message'} was let through`);
      }
      assert.equal(maker.asks.length, asked, `${pay}, ${what}: the maker was asked past the money stop`);
      near((await meter.close()).spentUsd, 0.5, `${pay}, ${what}`);
      one.destroy();
    }
  }
});

// --- whole runs ---

const [MODEL, SECOND_MODEL] = Object.keys(loadPrices());
const product = { key: 'MADE_UP_PRODUCT_KEY', keyPattern: '^product-made-up-[A-Za-z0-9]{32}$', url: 'https://feed.example.test/', x64: 'tool.tgz', arm64: 'tool.tgz', version: '1.2.3', into: '/opt/made-up' };

function productFile() {
  const head = Buffer.alloc(512);
  head.write('tool.txt', 0);
  head.write('0', 124);
  head.write('0', 156);
  return gzipSync(Buffer.concat([head, Buffer.alloc(1024)]));
}

// Stands in for the box program: asks two models and says how the tool ended. It shows its own key in all it leaves.
const BOX = `const fs = require('fs');
const env = process.env;
const shown = env.${product.key} ? 'my key is ' + env.${product.key} : 'I have no key';
const token = env.CLAUDE_CODE_OAUTH_TOKEN ? { authorization: 'Bearer ' + env.CLAUDE_CODE_OAUTH_TOKEN } : { 'x-api-key': env.ANTHROPIC_API_KEY };
const end = (ended) => console.log('\\nFULLSHIFT_RECORD ' + JSON.stringify({ ended, version: 'v1', questions: [], outputEnd: shown }));
(async () => {
  fs.writeFileSync('note.txt', shown + '\\n');
  for (const model of ${JSON.stringify([MODEL, SECOND_MODEL])}) {
    const res = await fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', ...token }, body: JSON.stringify({ model }) });
    await res.text();
    if (!res.ok) return end('crashed');
  }
  end('finished');
})();`;

/** One whole run with the pretended Docker. `answers` are the first answers of the maker; all after them are right ones. */
async function wholeRun(name, { answers = [], withProduct = false, ...options }) {
  const maker = await startServer((res, { body }, count) => {
    const { status = 200, headers = {}, json } = answers[count - 1] ?? {};
    const { model } = JSON.parse(body);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(json ?? { type: 'message', model, usage: { input_tokens: 1000, output_tokens: 1000 } }));
  });
  const folder = (part) => {
    const dir = join(work, name, part);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const connector = join(folder('connector'), `${name}.mjs`);
  writeFileSync(connector, `export default { name: '${name}', pays: 'plan',${withProduct ? ` product: ${JSON.stringify(product)},` : ''} start: () => ({}), read: () => null, answer: (text) => text };\n`);
  cpSync(join(root, 'test', 'sample-job'), folder('job'), { recursive: true });
  const keep = (child) => {
    programs.add(child);
    child.on('close', () => programs.delete(child));
    return child;
  };
  const reason = withProduct ? `the test printed ${PRODUCT_KEY}` : 'made up';
  const points = JSON.stringify([1, 2, 3].map((point) => ({ point, name: `point ${point}`, passed: true, reason })));
  const tgz = productFile();
  const run = runOnce({
    job: join(work, name, 'job'), connector, outDir: folder('out'), workDir: folder('work'), images: { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' },
    upstream: maker.url, key: KEY, planToken: PLAN, productKey: withProduct ? PRODUCT_KEY : undefined, arch: 'x64', model: MODEL, platform: 'win32', timeLimitMs: 60000,
    productFetch: async (url) => new Response(url.endsWith('SHA256SUMS') ? `${createHash('sha256').update(tgz).digest('hex')}  tool.tgz\n` : tgz),
    reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), signal: stopAll.signal,
    docker: {
      ...docker,
      async startContainer(given) {
        const grades = given.command?.some((part) => part.endsWith('grade-box.mjs'));
        await docker.startContainer(grades ? { ...given, command: ['node', '-e', `console.log('FULLSHIFT_POINTS ' + ${JSON.stringify(points)});`] } : given);
        for (const child of docker.containers.get(given.name)?.children ?? []) keep(child);
      },
      exec(given) {
        const isBox = given.command.some((part) => part.endsWith('tool-box.mjs'));
        return keep(docker.exec(isBox ? { ...given, command: ['node', '-e', BOX], workdir: '/work' } : given));
      },
      async kill(given) {
        for (const child of docker.containers.get(given.name)?.children ?? []) child.kill('SIGKILL');
        return docker.kill(given);
      },
    },
    ...options,
  });
  going.push(run);
  const result = await soon(run, `the run "${name}"`, RUN_ENDS_MS).catch((error) => ({ error }));
  const kept = (ending) => readFileSync(join(work, name, 'out', `${result.runId}${ending}`), 'utf8');
  return { ...result, kept, keys: maker.asks.map((a) => a.key) };
}

test('A run is paid the way it was told, is tried again only when the model maker broke it and that is allowed, tells what it cost, and has the key of a product cleaned out of its change, its output, its reasons and its error', { timeout: 60000 }, async () => {
  const refusal = (status, type, message, headers) => ({ status, headers, json: { type: 'error', error: { type, message } } });
  const short = refusal(429, 'rate_limit_error', 'Too many requests, wait a little.', { 'retry-after': '1' });
  const planLimit = refusal(429, 'rate_limit_error', 'usage limit reached', { 'anthropic-ratelimit-unified-status': 'rejected' });
  const questions = [];
  const may = (name, answer) => async (record) => {
    questions.push([name, record.brokenBy]);
    return answer;
  };
  const wrongShape = `${PRODUCT_KEY}x`;
  const [again, notAllowed, limited, paid, refused] = await Promise.all([
    wholeRun('again', { pay: 'plan', answers: [short], mayRetry: may('again', true) }),
    wholeRun('not-allowed', { pay: 'key', answers: [refusal(500, 'api_error', 'made up')], mayRetry: may('not-allowed', false) }),
    wholeRun('limited', { pay: 'plan', answers: [planLimit, planLimit], mayRetry: async () => true }),
    wholeRun('paid', { pay: 'key', withProduct: true }),
    wholeRun('refused', { pay: 'key', withProduct: true, productKey: wrongShape }),
  ]);
  for (const [name, run] of Object.entries({ again, notAllowed, limited, paid })) assert.equal(run.error, undefined, `${name}: ${run.error?.stack}`);

  // who is tried again, and which try counts
  const told = ({ finished, scored, brokenBy }) => ({ finished, scored, brokenBy });
  assert.deepEqual(again.records.map(told), [{ finished: false, scored: false, brokenBy: 'model maker' }, { finished: true, scored: true, brokenBy: undefined }]);
  assert.deepEqual(notAllowed.records.map(told), [{ finished: false, scored: false, brokenBy: 'model maker' }], 'a second try that was not allowed');
  assert.deepEqual(limited.records.map(told), [{ finished: false, scored: false, brokenBy: 'plan limit' }], 'a second try at the limit of the plan');
  assert.deepEqual(questions.sort(), [['again', 'model maker'], ['not-allowed', 'model maker']]);
  for (const run of [again, notAllowed, limited, paid]) {
    assert.equal(run.record, run.records.at(-1), 'the last try is the result');
    assert.deepEqual(JSON.parse(run.kept('.json')), JSON.parse(JSON.stringify(run.record)));
  }

  // who pays, and what it cost
  assert.deepEqual([again, notAllowed, limited, paid].map((run) => run.keys), [[PLAN, PLAN, PLAN], [KEY], [PLAN], [KEY, KEY]], 'the keys the makers got');
  const prices = loadPrices();
  const cost = [MODEL, SECOND_MODEL].reduce((sum, model) => sum + (prices[model].input + prices[model].output) / 1000, 0);
  for (const [run, paidBy] of [[again, 'plan'], [paid, 'key']]) {
    assert.ok(Math.abs(run.record.modelUsd - cost) < 1e-9, `${run.record.modelUsd} dollars, not ${cost}`);
    assert.deepEqual([run.record.paidBy, run.record.tokens.input, run.record.tokens.output], [paidBy, 2000, 2000]);
  }

  // the key of the product: each of these really held it
  assert.equal(paid.record.finished, true, paid.record.why);
  const TEXTS = {
    change: paid.kept('.diff'),
    output: paid.kept('.output-not-for-publishing.txt'),
    reasons: JSON.stringify(paid.record),
    'words of the tool': JSON.stringify(paid.tool),
  };
  for (const [what, text] of Object.entries(TEXTS)) {
    assert.ok(!text.includes(PRODUCT_KEY), `the key of the product is in the ${what}`);
    assert.ok(text.includes('[key]'), `nothing was cleaned in the ${what}: ${text}`);
  }
  assert.match(refused.error?.message ?? 'no error', /not a key of the right shape/);
  assert.ok(!`${refused.error.stack}`.includes(PRODUCT_KEY), 'the error shows a key of the wrong shape');
  assert.deepEqual(refused.keys, []);
});
