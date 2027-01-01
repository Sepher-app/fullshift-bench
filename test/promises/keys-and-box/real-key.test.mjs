// Promises for the real key (runner/cost-meter.mjs, runner/gate.mjs, runner/run-once.mjs,
// runner/product.mjs). PROMISES.md lists them. Every key here is made up on the spot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import zlib from 'node:zlib';
import { startCostMeter } from '../../../runner/cost-meter.mjs';
import { createArgs, exec, startContainer } from '../../../runner/docker.mjs';
import { endTree, startProgram } from '../../../runner/process.mjs';
import { fetchProduct } from '../../../runner/product.mjs';
import { runOnce } from '../../../runner/run-once.mjs';
import { createPretendDocker } from '../../helpers/pretend-docker.mjs';
import { madeUp } from './made-up.mjs';

const isWin = process.platform === 'win32';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SIGNS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_';
const RANDOM_PART = 32;
const PART = 12; // so many signs of a key in a row count as a part of it
const keys = madeUp(31);
const KEY = `sk-made-up-${keys.text(RANDOM_PART, SIGNS)}`;
const PLAN = `plan-made-up-${keys.text(RANDOM_PART, SIGNS)}`;
const PRODUCT_KEY = `product-made-up-${keys.text(RANDOM_PART, SIGNS)}`;
const ALL_KEYS = { 'the key of the model maker': KEY, 'the plan token': PLAN, 'the key of the product': PRODUCT_KEY };
const PAYS = { key: KEY, plan: PLAN };
const MODEL = 'claude-opus-5-6';
const prices = { [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 } };

// --- what is made here, and its end ---

const work = join(root, 'test', '.work', `promises-real-key-${process.pid}`);
const folder = (...parts) => {
  const dir = join(work, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const stopAll = new AbortController();
const going = [];
const programs = new Set();
const servers = new Set();
const meters = new Set();
const taken = {};
test.before(() => {
  // the computer that runs the tests may hold real keys of its own
  for (const name of Object.keys(process.env)) {
    if (!/KEY|TOKEN|SECRET|PASSWORD|^ANTHROPIC|^CLAUDE|^FULLSHIFT/i.test(name)) continue;
    taken[name] = process.env[name];
    delete process.env[name];
  }
});
test.after(async () => {
  stopAll.abort();
  await Promise.allSettled(going);
  for (const child of programs) {
    await endTree(child);
    child.kill('SIGKILL');
  }
  for (const meter of meters) await meter.close();
  for (const server of servers) await closed(server);
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  Object.assign(process.env, taken);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const closed = (server) => new Promise((done) => {
  servers.delete(server);
  server.close(done);
  server.closeAllConnections();
});
async function listening(server) {
  servers.add(server);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${server.address().port}`;
}

// --- looking for a key ---

const percent = (text) => [...Buffer.from(text)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('');
const escaped = (text) => [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');

/** The signs of a key in base64 that stay the same whatever stands around it, for each of the three offsets. */
const inBase64 = (key) => [0, 1, 2].map((offset) => {
  const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(key)]);
  return bytes.toString('base64').slice(Math.ceil((offset * 8) / 6), Math.floor((bytes.length * 8) / 6));
});

/** The forms in which this key stands in a text or in bytes; an empty list when it does not. */
function formsOf(key, given) {
  const text = Buffer.isBuffer(given) ? given.toString('latin1') : String(given);
  const small = text.toLowerCase();
  const has = (where) => where.toLowerCase().includes(key.toLowerCase());
  const start = key.length - RANDOM_PART; // the words in front of a key are no secret
  const parts = Array.from({ length: RANDOM_PART - PART + 1 }, (_, i) => key.slice(start + i, start + i + PART));
  const standard = text.replaceAll('-', '+').replaceAll('_', '/');
  const found = {
    whole: has(text),
    part: parts.some((part) => text.includes(part)),
    base64: inBase64(key).some((signs) => standard.includes(signs)),
    hex: small.includes(Buffer.from(key).toString('hex')),
    percent: has(text.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))) && !has(text),
    json: has(text.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))) && !has(text),
  };
  return Object.keys(found).filter((form) => found[form]);
}

function noKey(given, what) {
  for (const [name, key] of Object.entries(ALL_KEYS)) assert.deepEqual(formsOf(key, given), [], `${what}: ${name} is there`);
}

/** The search itself must find every form, or a promise built on it says nothing. */
function searchWorks() {
  const made = madeUp(32);
  for (const key of Object.values(ALL_KEYS)) {
    for (let i = 0; i < 30; i += 1) {
      const [before, after] = [made.text(made.number(0, 9)), made.text(made.number(0, 9))];
      const around = Buffer.from(`${before}${key}${after}`);
      const at = made.number(key.length - RANDOM_PART, key.length - PART);
      const forms = {
        whole: [around.toString(), around, around.toString().toUpperCase()],
        part: [`${before}${key.slice(at, at + PART)}${after}`],
        base64: [around.toString('base64'), around.toString('base64url')],
        hex: [around.toString('hex'), around.toString('hex').toUpperCase()],
        percent: [percent(around.toString()), percent(key).toUpperCase(), key.replace('-', '%2D')],
        json: [escaped(around.toString()), key.replace('-', '\\u002d')],
      };
      for (const [form, texts] of Object.entries(forms)) {
        for (const text of texts) assert.ok(formsOf(key, text).includes(form), `the search misses the form ${form}: ${text}`);
      }
      assert.deepEqual(formsOf(key, `${before} ${made.text(200, SIGNS)} ${key.slice(0, key.length - RANDOM_PART)} ${after}`), []);
    }
  }
}

// --- a maker and a tool ---

/** A model maker that answers each request by the case named in its header, with the key as it came. */
async function startMaker() {
  const cases = new Map();
  const maker = { got: [], cases };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const got = req.headers['x-api-key'] ?? /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      maker.got.push(got);
      cases.get(req.headers['x-case'] ?? 'any')(res, got, req);
    });
  });
  maker.url = await listening(server);
  maker.close = () => closed(server);
  return maker;
}

let asked = 0;
/** A meter in front of a maker, and a tool that asks it. `finish` closes it and looks at all it wrote down. */
async function startMeter(maker, pay, more = {}) {
  const logFile = join(folder('logs'), `${asked += 1}.log`);
  const meter = await startCostMeter({ upstream: maker.url, key: PAYS[pay], pay, prices, moneyStopUsd: Infinity, logFile, ...more });
  meters.add(meter);
  let count = 0;
  return {
    meter,
    key: PAYS[pay],
    /** One request. `answer` is what the maker does; the tool goes away after the promise `giveUp`, or once `enough` of the body came. */
    ask(answer, { path = '/v1/messages', method = 'POST', body = JSON.stringify({ model: MODEL }), token = meter.token, headers = {}, giveUp, enough } = {}) {
      count += 1;
      const name = String(asked += 1);
      maker.cases?.set(name, answer);
      return toolAsks(meter.url + path, {
        method, body, giveUp, enough,
        headers: { 'content-type': 'application/json', 'x-case': name, ...(token && (pay === 'plan' ? { authorization: `Bearer ${token}` } : { 'x-api-key': token })), ...headers },
      });
    },
    async finish({ requestsToo = true } = {}) {
      const lines = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
      for (let i = 0; i < 300 && lines().length < count; i += 1) await wait(10);
      assert.equal(lines().length, count, 'every request is in the log');
      noKey(lines().join('\n'), 'the log file');
      if (requestsToo) noKey(JSON.stringify(meter.requests()), 'the list of requests');
      const record = await meter.close();
      meters.delete(meter);
      assert.equal(record.requests, count);
      noKey(JSON.stringify(record), 'the record');
      return record;
    },
  };
}

/** All that reaches a tool: the first line, the headers, the body as it came and what came after it. Never throws. */
function toolAsks(url, { method, body, headers, giveUp, enough }) {
  return new Promise((done) => {
    const got = { status: null, line: '', headers: {}, rawHeaders: [], body: Buffer.alloc(0), trailers: [], whole: false };
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      Object.assign(got, { status: res.statusCode, line: res.statusMessage, headers: res.headers, rawHeaders: res.rawHeaders });
      res.on('data', (d) => {
        got.body = Buffer.concat([got.body, d]);
        if (enough?.(got.body.toString())) req.destroy();
      });
      res.on('error', () => {});
      res.on('close', () => done(Object.assign(got, { whole: res.complete, trailers: res.rawTrailers })));
    });
    req.on('error', () => done(got));
    giveUp?.then(() => req.destroy());
    req.end(body);
  });
}

function toolGotNoKey(got, what) {
  noKey(got.body, `${what}: the body`);
  noKey([got.line, ...got.rawHeaders, ...got.trailers].join('\n'), `${what}: the first line and the headers`);
}

const hidden = (text, key) => text.split(key).join('[key]');

// three ways to write an answer with a word of the maker's choice in it
const KINDS = {
  json: ['application/json', (word) => JSON.stringify({ type: 'error', error: { type: 'some_error', message: `bad key ${word}, sorry` } })],
  text: ['text/plain; charset=utf-8', (word) => `Nö: ${word} — not today`],
  stream: ['text/event-stream', (word) => `event: error\ndata: {"type":"error","text":"${word}"}\n\nevent: end\ndata: {}\n\n`],
};

/** Writes the parts one by one. Node joins what is written in one go, so each waits its turn and stays a chunk of its own. */
async function writeParts(res, parts) {
  for (const part of parts) {
    res.write(part);
    await new Promise((r) => setImmediate(r));
  }
}
async function sendParts(res, status, headers, parts) {
  res.writeHead(status, headers);
  await writeParts(res, parts);
  res.end();
}

/** Ends the connection in the middle of an answer, once all that was written is on its way. */
const breakOff = (res) => setTimeout(() => res.socket?.end(), 20);

const refusing = (made) => {
  for (;;) {
    const status = made.number(300, 599);
    if (status !== 304) return status; // an answer 304 has no body
  }
};

// --- the meter ---

test('A maker that refuses never gets the key to the tool by writing it whole into the body, even when it is cut anywhere between the parts', { timeout: 30000 }, async () => {
  searchWorks();
  const made = madeUp(33);
  const maker = await startMaker();
  const came = { json: 0, text: 0, stream: 0, 'in one part': 0, 'in two parts': 0, 'in many parts': 0 };
  const classes = { 3: 0, 4: 0, 5: 0 };
  for (const pay of Object.keys(PAYS)) {
    const tool = await startMeter(maker, pay);
    for (const [kind, [type, write]] of Object.entries(KINDS)) {
      // 0: the key in one part; then cut after each of its signs; then into parts of one to five signs
      for (let cut = 0; cut <= tool.key.length + 4; cut += 1) {
        const status = refusing(made);
        let sent;
        const got = await tool.ask((res, key) => {
          sent = write(key);
          const at = sent.indexOf(key);
          const parts = [];
          if (cut === 0) parts.push(sent);
          else if (cut < key.length) parts.push(sent.slice(0, at + cut), sent.slice(at + cut));
          else for (let i = 0; i < sent.length;) parts.push(sent.slice(i, (i += made.number(1, 5))));
          came[parts.length > 2 ? 'in many parts' : parts.length === 2 ? 'in two parts' : 'in one part'] += 1;
          sendParts(res, status, { 'content-type': type }, parts);
        });
        const what = `${pay}, ${kind}, status ${status}, cut ${cut}`;
        assert.ok(sent?.includes(tool.key), `${what}: the maker sent the key back`);
        toolGotNoKey(got, what);
        assert.deepEqual([got.status, got.body.toString()], [status, hidden(sent, tool.key)], what);
        came[kind] += 1;
        classes[Math.trunc(status / 100)] += 1;
      }
    }
    await tool.finish();
  }
  const signs = KEY.length + PLAN.length;
  assert.deepEqual(came, { json: signs + 10, text: signs + 10, stream: signs + 10, 'in one part': 6, 'in two parts': 3 * (signs - 2), 'in many parts': 30 });
  for (const [first, count] of Object.entries(classes)) assert.ok(count >= 50, `only ${count} answers ${first}xx`);
  assert.deepEqual(new Set(maker.got), new Set([KEY, PLAN]), 'the maker got the real keys');
  await maker.close();
});

/** Headers that hold the key whole, each in its own way. */
const HEADERS = {
  'the key alone': (key) => ['x-echo', key],
  'the key in a sentence': (key) => ['www-authenticate', `Bearer realm="a", error="${key} is not known"`],
  'the key twice': (key) => ['x-echo', `${key}${key}`],
  'a list of cookies': (key) => ['set-cookie', ['a=1', `b=${key}; Path=/`, `${key}=c`]],
  'the same header twice': (key) => ['x-echo', [`one ${key}`, `two ${key}`]],
  'an address': (key) => ['location', `https://a.example/?key=${key}`],
  'the type of the body': (key) => ['content-type', `text/plain; key=${key}`],
  'the headers of a plan': (key) => ['anthropic-ratelimit-unified-status', `rejected ${key}`],
};

/** Every header above, with each of these statuses, on a key and on a plan. */
async function headersArriveClean(pickStatus) {
  const maker = await startMaker();
  const came = {};
  for (const pay of Object.keys(PAYS)) {
    const tool = await startMeter(maker, pay);
    for (const [kind, write] of Object.entries(HEADERS)) {
      for (let i = 0; i < 12; i += 1) {
        const status = pickStatus();
        let sent = null;
        const got = await tool.ask((res, key) => {
          sent = write(key);
          came[kind] = (came[kind] ?? 0) + 1;
          // the first line of an answer and what may follow its body can hold a word of the maker too
          res.statusMessage = `No ${key}`;
          res.writeHead(status, { [sent[0]]: sent[1] });
          res.write('a body');
          res.addTrailers({ 'x-after': key });
          res.end();
        });
        const what = `${pay}, ${kind}, status ${status}`;
        assert.ok(String(sent?.[1]).includes(tool.key), `${what}: the maker sent the key back`);
        toolGotNoKey(got, what);
        const [name, value] = sent;
        const want = Array.isArray(value) && name !== 'set-cookie' ? value.join(', ') : value;
        assert.deepEqual([got.status, got.headers[name]], [status, Array.isArray(want) ? want.map((v) => hidden(v, tool.key)) : hidden(want, tool.key)], what);
      }
    }
    await tool.finish();
  }
  assert.deepEqual(came, Object.fromEntries(Object.keys(HEADERS).map((kind) => [kind, 24])));
  assert.deepEqual(new Set(maker.got), new Set([KEY, PLAN]), 'the maker got the real keys');
  await maker.close();
}

test('A maker that refuses never gets the key to the tool by writing it whole into the value of a header', { timeout: 30000 }, async () => {
  const made = madeUp(34);
  await headersArriveClean(() => refusing(made));
});

test('A successful answer with the whole key in the value of a header reaches the tool without it', { timeout: 30000 }, async () => {
  const made = madeUp(35);
  await headersArriveClean(() => made.pick([200, 201, 202, 203, 206]));
});

const PACKERS = {
  gzip: [zlib.gzipSync, zlib.createGunzip],
  deflate: [zlib.deflateSync, zlib.createInflate],
  'deflate, raw': [zlib.deflateRawSync, zlib.createInflateRaw],
  br: [zlib.brotliCompressSync, zlib.createBrotliDecompress],
};

/** As much as can be unpacked, also from bytes that are broken further on. */
const unpacked = (bytes, [, open]) => new Promise((done) => {
  const out = [];
  const stream = open();
  stream.on('data', (d) => out.push(d));
  stream.on('error', () => done(Buffer.concat(out)));
  stream.on('end', () => done(Buffer.concat(out)));
  stream.end(bytes);
});

test('A maker that refuses with a compressed answer never gets the key to the tool', { timeout: 30000 }, async () => {
  const made = madeUp(36);
  const maker = await startMaker();
  const came = {};
  for (const pay of Object.keys(PAYS)) {
    const tool = await startMeter(maker, pay);
    for (const [name, packer] of Object.entries(PACKERS)) {
      for (let i = 0; i < 15; i += 1) {
        const status = refusing(made);
        let sent;
        const got = await tool.ask((res, key) => {
          sent = packer[0](`${made.text(made.number(20, 60))} ${key} ${made.text(made.number(0, 400), 'abc ')}`);
          sendParts(res, status, { 'content-type': 'text/plain', 'content-encoding': name.split(',')[0] }, [sent]);
        });
        const what = `${pay}, ${name}, status ${status}`;
        assert.ok((await unpacked(sent, packer)).includes(tool.key), `${what}: the maker sent the key back`);
        assert.equal(got.status, status, what);
        toolGotNoKey(got, what);
        for (const [other, each] of Object.entries(PACKERS)) noKey(await unpacked(got.body, each), `${what}: unpacked as ${other}`);
        came[name] = (came[name] ?? 0) + 1;
      }
    }
    await tool.finish();
  }
  assert.deepEqual(came, { gzip: 30, deflate: 30, 'deflate, raw': 30, br: 30 });
  await maker.close();
});

test('A successful answer with the key whole in one part of its body reaches the tool without it', { timeout: 30000 }, async () => {
  const made = madeUp(37);
  const maker = await startMaker();
  const came = { json: 0, text: 0, stream: 0, 'more than once in a part': 0, 'in more than one part': 0, 'a body of a known length': 0 };
  for (const pay of Object.keys(PAYS)) {
    const tool = await startMeter(maker, pay);
    for (const [kind, [type, write]] of Object.entries(KINDS)) {
      for (let i = 0; i < 40; i += 1) {
        const status = made.pick([200, 201, 202, 203, 206]);
        let parts;
        const got = await tool.ask((res, key) => {
          const words = Array.from({ length: made.number(1, 6) }, () => made.pick([made.text(8), 'é ∞', key, `${key}${key}`, `${key} ${made.text(4)} ${key}`]));
          words[made.number(0, words.length - 1)] = key;
          parts = words.map((word) => write(word));
          const withKey = parts.filter((part) => part.includes(key));
          if (withKey.length > 1) came['in more than one part'] += 1;
          if (withKey.some((part) => part.split(key).length > 2)) came['more than once in a part'] += 1;
          if (parts.length > 1) return sendParts(res, status, { 'content-type': type }, parts);
          came['a body of a known length'] += 1;
          res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(parts[0]) });
          res.end(parts[0]);
        });
        const what = `${pay}, ${kind}, case ${i}`;
        assert.ok(parts?.join('').includes(tool.key), `${what}: the maker sent the key back`);
        toolGotNoKey(got, what);
        assert.deepEqual([got.status, got.body.toString()], [status, hidden(parts.join(''), tool.key)], what);
        came[kind] += 1;
      }
    }
    await tool.finish();
  }
  for (const kind of Object.keys(KINDS)) assert.equal(came[kind], 80, kind);
  for (const [what, count] of Object.entries(came)) assert.ok(count >= 20, `only ${count}: ${what}`);
  assert.deepEqual(new Set(maker.got), new Set([KEY, PLAN]), 'the maker got the real keys');
  await maker.close();
});

test('A maker that hangs, breaks off or cannot be reached before its answer, or in the middle of a refusal, never gets the key to the tool, the requests, the record or the log', { timeout: 30000 }, async () => {
  const made = madeUp(38);
  const maker = await startMaker();
  const came = {};
  // what the maker has sent when it stops; null: nothing at all
  const BEFORE = {
    nothing: () => null,
    'no answer in HTTP': (key) => ({ raw: `${key} ${key}\r\n\r\n` }),
    'the headers of a refusal': (key) => ({ parts: [], headers: { 'x-echo': key } }),
    'a refusal with the whole key': (key) => ({ parts: [`{"error":"${key}`] }),
    'a refusal up to the middle of the key': (key) => ({ parts: [`{"error":"${key.slice(0, made.number(PART + 14, key.length - 1))}`] }),
    'a refusal with the key in two parts': (key) => ({ parts: [`{"error":"${key.slice(0, 20)}`, key.slice(20)] }),
  };
  for (const pay of Object.keys(PAYS)) {
    const tool = await startMeter(maker, pay);
    const all = [];
    for (const [before, write] of Object.entries(BEFORE)) {
      for (const end of ['hangs', 'breaks off', 'is cut hard']) {
        for (let i = 0; i < 4; i += 1) {
          const status = refusing(made);
          let stopped;
          const giveUp = new Promise((r) => (stopped = r));
          const what = `${pay}: ${before}, then it ${end}, status ${status}`;
          all.push(tool.ask((res, key) => {
            assert.equal(key, tool.key, what);
            const sent = write(key);
            if (sent?.raw) res.socket.write(sent.raw);
            else if (sent) {
              res.writeHead(status, { 'content-type': 'application/json', 'content-length': 5000, ...sent.headers });
              res.flushHeaders();
              writeParts(res, sent.parts);
            }
            came[`${before}, ${end}`] = (came[`${before}, ${end}`] ?? 0) + 1;
            if (end === 'hangs') setTimeout(stopped, 60);
            else if (end === 'breaks off') breakOff(res);
            else setTimeout(() => res.socket.destroy(), 20);
          }, { giveUp }).then((got) => {
            toolGotNoKey(got, what);
            // a broken refusal is not handed on at all; without one the meter says so itself
            if (got.status === null) return;
            assert.equal(got.status, 502, what);
            assert.equal(JSON.parse(got.body).error.message, 'The model maker could not be reached.', what);
          }));
        }
      }
    }
    await Promise.all(all);
    const record = await tool.finish();
    // four of the six ways had begun a refusal, twelve times each; the others gave no answer at all, and in four of those the tool went first
    assert.equal(record.cutOff, 48, pay);
    assert.ok([20, 21, 22, 23, 24].includes(record.makerFailures.noConnection), `${pay}: ${record.makerFailures.noConnection} without an answer`);

    // an address where nobody listens
    const gone = await startMaker();
    await gone.close();
    const alone = await startMeter(gone, pay);
    const got = await alone.ask();
    toolGotNoKey(got, `${pay}: nobody listens`);
    assert.equal(got.status, 502);
    assert.equal((await alone.finish()).makerFailures.noConnection, 1);
  }
  assert.equal(Object.keys(came).length, 18);
  for (const [what, count] of Object.entries(came)) assert.equal(count, 8, what);
  await maker.close();
});

test('A successful answer that hangs or breaks off after a part with the whole key reaches the tool, the requests, the record and the log without it', { timeout: 30000 }, async () => {
  const made = madeUp(39);
  const maker = await startMaker();
  const came = { hangs: 0, 'breaks off': 0 };
  for (const pay of Object.keys(PAYS)) {
    const tool = await startMeter(maker, pay);
    const all = [];
    for (const [kind, [type, write]] of Object.entries(KINDS)) {
      for (const end of Object.keys(came)) {
        for (let i = 0; i < 5; i += 1) {
          let parts;
          const what = `${pay}, ${kind}, case ${i}: it ${end}`;
          all.push(tool.ask((res, key) => {
            parts = [write(made.text(6)), write(key)];
            res.writeHead(200, { 'content-type': type, 'x-echo': key });
            writeParts(res, parts);
            if (end === 'breaks off') breakOff(res);
          }, { enough: (text) => end === 'hangs' && text.length >= hidden(parts.join(''), tool.key).length }).then((got) => {
            toolGotNoKey(got, what);
            assert.equal(got.body.toString(), hidden(parts.join(''), tool.key), `${what}: the parts before the end did come`);
            assert.equal(got.whole, false, what);
            came[end] += 1;
          }));
        }
      }
    }
    await Promise.all(all);
    assert.equal((await tool.finish()).cutOff, 30, `${pay}: answers cut off`);
  }
  assert.deepEqual(came, { hangs: 30, 'breaks off': 30 });
  await maker.close();
});

test('Whatever a tool sends with the whole key in it, no answer, no record and no log file shows the key', { timeout: 30000 }, async () => {
  const made = madeUp(40);
  const maker = await startMaker();
  // the maker repeats all it was sent
  const repeat = (res, key, req) => {
    const text = `${req.url} ${JSON.stringify(req.headers)}`;
    res.writeHead(made.pick([200, 404]), { 'content-type': 'text/plain', 'x-echo': req.url });
    res.end(text);
  };
  const model = (text) => `{"model":${text}}`;
  const WAYS = {
    'as a wrong token': [401, (key) => ({ token: key })],
    'as a wrong token, in the other header': [401, (key) => ({ token: null, headers: { 'x-api-key': key, authorization: `Bearer ${key}` } })],
    'as a wrong token and in the address': [401, (key) => ({ token: key, path: `/v1/${key}` })],
    'as the name of the model': [400, (key) => ({ body: model(JSON.stringify(key)) })],
    'inside the name of the model': [400, (key) => ({ body: model(JSON.stringify(`${made.text(5)}"${key}\n${key}${made.text(5)}`)) })],
    'as the name of the model, written with escapes': [400, (key) => ({ body: model(`"${escaped(key)}"`) })],
    'in the address': [null, (key) => ({ path: `/v1/${made.text(4)}/${key}/${key}`, method: 'GET', body: '' })],
    'behind the address': [null, (key) => ({ path: `/v1/messages?key=${key}` })],
    'in a header and in the body': [null, (key) => ({ headers: { 'x-sent': key }, body: JSON.stringify({ model: MODEL, system: key }) })],
  };
  const came = {};
  for (const pay of Object.keys(PAYS)) {
    for (const [moneyStopUsd, past] of [[Infinity, false], [0, true]]) {
      const tool = await startMeter(maker, pay, { moneyStopUsd });
      for (const [way, [status, write]] of Object.entries(WAYS)) {
        for (let i = 0; i < 6; i += 1) {
          const got = await tool.ask(repeat, write(tool.key));
          const what = `${pay}, ${way}${past ? ', past the money stop' : ''}`;
          toolGotNoKey(got, what);
          if (past) assert.equal(got.status, status === 401 ? 401 : 402, what);
          else if (status) assert.equal(got.status, status, what);
          else assert.ok(got.body.toString().includes('[key]'), `${what}: the maker repeated it`);
          came[way] = (came[way] ?? 0) + 1;
        }
      }
      // the list of requests gives an address as it came: see DOUBTS.md
      await tool.finish({ requestsToo: false });
    }
  }
  assert.deepEqual(came, Object.fromEntries(Object.keys(WAYS).map((way) => [way, 24])));
  await maker.close();
});

// --- the gate as a program ---

/** Starts the gate and gives what it printed. `use` gets its first line, if one comes. */
async function gateProgram(env, use) {
  // no name is ever looked up on the network, as one of the addresses below is the key itself
  const noNames = join(folder('gate'), 'no-names.mjs');
  writeFileSync(noNames, `import dns from 'node:dns';
import { isIP } from 'node:net';
const { lookup } = dns;
dns.lookup = (name, options, done) => (isIP(name) ? lookup(name, options, done) : (done ?? options)(Object.assign(new Error('getaddrinfo ENOTFOUND ' + name), { code: 'ENOTFOUND', hostname: name })));\n`);
  const child = startProgram(process.execPath, ['--import', pathToFileURL(noNames).href, join(root, 'runner', 'gate.mjs')], {
    cwd: work, env: { ...process.env, FULLSHIFT_LISTEN: '127.0.0.1', FULLSHIFT_MONEY_STOP_USD: '5', ...env },
  });
  programs.add(child);
  let output = '';
  const ended = new Promise((done) => child.on('close', done));
  const ready = new Promise((done) => {
    child.stdout.on('data', (d) => {
      output += d;
      if (output.includes('\n')) done(output.split('\n')[0]);
    });
    ended.then(() => done(null));
  });
  child.stderr.on('data', (d) => (output += d));
  child.stdin.on('error', () => {});
  child.stdin.end();
  const line = await ready;
  if (line !== null) {
    await use?.(JSON.parse(line));
    // one that falls over has time to say so; the others are asked to end, and then ended
    await Promise.race([ended, wait(200)]);
    child.kill('SIGTERM');
    await Promise.race([ended, wait(3000)]);
    await endTree(child);
  }
  const code = await ended;
  programs.delete(child);
  return { started: line !== null, code, output };
}

test('The gate started as a program never prints the key, whether it runs, cannot start or falls over', { timeout: 30000 }, async () => {
  const maker = await startMaker();
  maker.cases.set('any', (res, key) => sendParts(res, 401, { 'x-echo': key }, [`no such key: ${key}`]));
  const WAYS = {
    'it runs, and the maker repeats the key': { starts: true, env: () => ({ FULLSHIFT_UPSTREAM: maker.url }) },
    'nobody listens at the maker': { starts: true, env: () => ({ FULLSHIFT_UPSTREAM: 'http://127.0.0.1:9' }) },
    'a maker of a kind it does not know': { starts: true, env: () => ({ FULLSHIFT_UPSTREAM: 'ftp://127.0.0.1/' }) },
    'a key with a line break at its end': { starts: true, env: (key) => ({ FULLSHIFT_UPSTREAM: maker.url, FULLSHIFT_KEY: `${key}\n` }) },
    'no address of a maker': { starts: false, env: () => ({ FULLSHIFT_UPSTREAM: 'not an address' }) },
    'the key inside a bad address of a maker': { starts: false, env: (key) => ({ FULLSHIFT_UPSTREAM: `http://${key}:port/` }) },
    'an address it cannot listen on': { starts: false, env: () => ({ FULLSHIFT_UPSTREAM: maker.url, FULLSHIFT_LISTEN: '192.0.2.1' }) },
    'the key where it should listen': { starts: false, hides: true, env: (key) => ({ FULLSHIFT_UPSTREAM: maker.url, FULLSHIFT_LISTEN: key }) },
  };
  let asks = 0;
  const one = async (pay, way, { starts, hides, env }) => {
    const what = `${pay}: ${way}`;
    const key = PAYS[pay];
    const ran = await gateProgram({ FULLSHIFT_KEY: key, FULLSHIFT_PAY: pay, ...env(key) }, async (ready) => {
      assert.equal(ready.event, 'ready', what);
      const headers = pay === 'plan' ? { authorization: `Bearer ${ready.token}` } : { 'x-api-key': ready.token };
      toolGotNoKey(await toolAsks(`http://127.0.0.1:${ready.meterPort}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: MODEL }), headers }), what);
      asks += 1;
    });
    noKey(ran.output, what);
    assert.equal(ran.started, starts, `${what}: ${ran.output}`);
    if (!starts) assert.match(ran.output, /^gate failed: /, what);
    if (!starts) assert.equal(ran.code, 1, what);
    // here the key really was in the text of the error
    if (hides) assert.ok(ran.output.includes('[key]'), `${what}: ${ran.output}`);
  };
  const all = Object.keys(PAYS).flatMap((pay) => Object.entries(WAYS).map(([way, how]) => one(pay, way, how)));
  going.push(...all);
  await Promise.all(all);
  assert.equal(asks, 8);
  assert.deepEqual(maker.got.sort(), [KEY, PLAN].sort(), 'the maker got the real keys');
  await maker.close();
});

// --- the maker of a product ---

const product = { key: 'MADE_UP_PRODUCT_KEY', keyPattern: '^product-made-up-[A-Za-z0-9_-]{32}$', url: 'https://feed.example.test/', x64: 'tool.tgz', arm64: 'tool.tgz', version: '1.2.3', into: '/opt/made-up' };

function archive(...entries) {
  const blocks = entries.map(({ name, type = '0', link = '', data = '' }) => {
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write(Buffer.byteLength(data).toString(8), 124);
    head.write(type, 156);
    head.write(link, 157);
    return Buffer.concat([head, Buffer.from(data), Buffer.alloc((512 - (Buffer.byteLength(data) % 512)) % 512)]);
  });
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const sumsOf = (bytes) => `${createHash('sha256').update(bytes).digest('hex')}  tool.tgz\n`;

/** A maker of a product: `answers` names what it does for each of its two files. Real requests to a local server. */
async function startFeed(answers, giveUp) {
  const asks = [];
  const server = http.createServer((req, res) => {
    const file = req.url.slice(1);
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    asks.push({ file, key });
    const answer = answers[file] ?? answers.other;
    if (typeof answer === 'function') return answer(res, key, giveUp);
    res.end(answer);
  });
  const url = await listening(server);
  // the address of a product must be https: only its first part is changed on the way
  const ask = (address, options) => fetch(address.replace(product.url, `${url}/`), options);
  return { asks, url, fetch: ask, close: () => closed(server) };
}

test('A maker of a product that refuses, breaks off, redirects or repeats the whole key never gets it into the error, and no file is left', { timeout: 30000 }, async () => {
  const made = madeUp(41);
  const good = archive({ name: 'tool.txt', data: 'made up' });
  const refuse = (status) => (res, key) => {
    res.statusMessage = `No ${key}`;
    res.writeHead(status, { 'x-echo': key, ...(status < 400 && { location: `https://a.example/${key}` }) });
    res.end(`no such key: ${key}`);
  };
  // the ways a maker fails at either file
  const FAILS = {
    'refuses with 401': refuse(401),
    'refuses with 403': refuse(403),
    'refuses with 500': refuse(500),
    'refuses with any status': (res, key) => refuse(refusing(made))(res, key),
    redirects: (res, key) => refuse(made.pick([301, 302, 303, 307, 308]))(res, key),
    'breaks off before its answer': (res) => res.socket.destroy(),
    'breaks off after the headers': (res, key) => { res.writeHead(200, { 'x-echo': key, 'content-length': 900 }); res.flushHeaders(); breakOff(res); },
    'breaks off in the body': (res, key) => { res.writeHead(200, { 'content-length': 900 }); res.write(key); breakOff(res); },
    'gives no answer in HTTP': (res, key) => res.socket.end(`${key}\r\n\r\n`),
    hangs: (res, key, giveUp) => { res.writeHead(200, { 'content-length': 900 }); res.write(key); setTimeout(giveUp, 50); },
    'sends the key in place of the file': (res, key) => res.end(key),
  };
  // the ways an archive with the right checksum repeats the key
  const ARCHIVES = {
    'the key in a path that leads out': (key) => archive({ name: `../${key}` }),
    'the key in a name of a kind not allowed': (key) => archive({ name: key, type: '6' }),
    'the key in the name of a link that leads out': (key) => archive({ name: 'a', data: key }, { name: key, type: '2', link: '/elsewhere' }),
    'the key in the name of a link to nothing': (key) => archive({ name: 'a', data: key }, { name: key, type: '1', link: 'missing' }),
    'the key in place of an archive': (key) => Buffer.from(key),
    'the key in an archive cut short': (key) => zlib.gzipSync(zlib.gunzipSync(archive({ name: key, data: key.repeat(9) })).subarray(0, 700)),
  };
  const cases = [];
  for (const [how, fail] of Object.entries(FAILS)) {
    cases.push([`the list of checksums: ${how}`, { SHA256SUMS: fail }, 1]);
    cases.push([`the archive: ${how}`, { SHA256SUMS: sumsOf(good), 'tool.tgz': fail }, 2]);
  }
  for (const [how, write] of Object.entries(ARCHIVES)) {
    cases.push([how, { SHA256SUMS: (res, key) => res.end(sumsOf(write(key))), 'tool.tgz': (res, key) => res.end(write(key)) }, 2]);
  }
  let hiddenInText = 0;
  const dir = folder('products');
  const one = async ([what, answers, requests], i) => {
    // the person stops a run whose maker hangs
    const stop = new AbortController();
    const feed = await startFeed(answers, () => stop.abort());
    const into = join(dir, String(i), 'product');
    const error = await fetchProduct({ product, key: PRODUCT_KEY, arch: 'x64', folder: into, fetch: feed.fetch, signal: stop.signal }).then(() => null, (e) => e);
    assert.ok(error instanceof Error, `${what}: it was not refused`);
    noKey(`${error.message}\n${error.stack}\n${inspect(error, { depth: 9, showHidden: true })}`, `${what}: the error`);
    if (error.message.includes('[key]')) hiddenInText += 1;
    assert.equal(existsSync(into), false, `${what}: the folder is left`);
    assert.deepEqual(feed.asks.map((a) => a.key), Array(requests).fill(PRODUCT_KEY), `${what}: the maker got the key each time`);
    await feed.close();
  };
  await Promise.all(cases.map(one));
  assert.equal(cases.length, 28);
  assert.equal(hiddenInText, 4, 'errors in which the key really was');

  // an error of the request itself, with the key in all it holds
  const texts = [`connect with ${PRODUCT_KEY} failed`, `${PRODUCT_KEY}${PRODUCT_KEY}`];
  for (const text of texts) {
    for (const thrown of [new Error(text, { cause: new Error(text) }), Object.assign(new TypeError(text), { headers: text }), text]) {
      const into = join(dir, 'thrown');
      await assert.rejects(fetchProduct({ product, key: PRODUCT_KEY, arch: 'x64', folder: into, fetch: async () => { throw thrown; } }), (e) => {
        noKey(`${e.stack}\n${inspect(e, { depth: 9, showHidden: true })}`, 'an error of the request');
        return e.message.includes('[key]') && !existsSync(into);
      });
    }
  }
});

test('The key of a product is never sent on to another address, and no redirect is followed', { timeout: 30000 }, async () => {
  const good = archive({ name: 'tool.txt', data: 'made up' });
  const other = await startFeed({ other: good });
  let came = 0;
  for (const status of [300, 301, 302, 303, 307, 308]) {
    for (const file of ['SHA256SUMS', 'tool.tgz']) {
      for (const where of ['another address', 'another path of the same address']) {
        const feed = await startFeed({
          SHA256SUMS: sumsOf(good),
          [file]: (res, key) => {
            came += 1;
            res.writeHead(status, { location: `${where === 'another address' ? other.url : ''}/moved?key=${key}` });
            res.end();
          },
          other: good,
        });
        const what = `${status} for ${file} to ${where}`;
        await assert.rejects(fetchProduct({ product, key: PRODUCT_KEY, arch: 'x64', folder: join(folder('redirects'), 'product'), fetch: feed.fetch }), new RegExp(`answered ${status} for`), what);
        assert.deepEqual(feed.asks.map((a) => a.file), file === 'SHA256SUMS' ? [file] : ['SHA256SUMS', file], what);
        assert.deepEqual(other.asks, [], what);
        await feed.close();
      }
    }
  }
  assert.equal(came, 24);
  await other.close();
});

// --- whole runs ---

/** A connector whose tool asks the maker once, keeps and prints all that came back, and then finishes or gives up. */
function makeConnector(name, withProduct) {
  const dir = folder('connectors');
  const tool = join(dir, 'tool.mjs');
  writeFileSync(tool, `import fs from 'node:fs';
import http from 'node:http';
let request = '';
for await (const d of process.stdin) request += d;
const { ${product.key}: own, ...env } = process.env; // its own key is the one thing it may have
const token = env.CLAUDE_CODE_OAUTH_TOKEN ? { authorization: 'Bearer ' + env.CLAUDE_CODE_OAUTH_TOKEN } : { 'x-api-key': env.ANTHROPIC_API_KEY };
const came = await new Promise((done) => {
  let text = '';
  const req = http.request(env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', headers: token }, (res) => {
    text += res.statusCode + ' ' + res.statusMessage + '\\n' + res.rawHeaders.join('\\n') + '\\n';
    res.on('data', (d) => (text += d)).on('error', () => {}).on('close', () => done(text));
  });
  req.on('error', () => done(text));
  req.end(JSON.stringify({ model: '${MODEL}' }));
});
fs.writeFileSync('came.txt', came);
fs.writeFileSync('env.json', JSON.stringify({ env, hasOwn: Boolean(own) }));
console.log(came);
if (request.trim() !== 'finish') process.exit(1);
fs.appendFileSync('sample-sum.mjs', '\\nexport function twice(n) { return n * 2; }\\n// ' + came.replace(/\\s+/g, ' ') + '\\n');
console.log('DONE');\n`);
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, `export default {
  name: ${JSON.stringify(name)}, pays: 'plan',${withProduct ? ` product: ${JSON.stringify(product)},` : ''}
  start: ({ request }) => ({ program: process.execPath, args: [${JSON.stringify(tool)}], input: request, closeInput: true }),
  read: (line) => (line.trim() === 'DONE' ? { finished: true } : null),
  answer: (text) => text,
  version: { program: process.execPath, args: ['-e', "console.log('v1')"], read: (text) => text.trim() },
};\n`);
  return file;
}

async function wholeRun(name, { answer, request, withProduct = false, productAnswers, ...options }) {
  const maker = await startMaker();
  let sent = 0;
  maker.cases.set('any', (res, key) => {
    sent += 1;
    answer(res, key);
  });
  const job = join(folder('runs', name), 'a-job');
  cpSync(join(root, 'test', 'sample-job'), job, { recursive: true });
  const jobFile = join(job, 'job.json');
  writeFileSync(jobFile, JSON.stringify({ ...JSON.parse(readFileSync(jobFile, 'utf8')), request }));
  const docker = createPretendDocker();
  const calls = [];
  for (const fn of ['createNetwork', 'startContainer', 'handFolder', 'exec', 'execToEnd', 'followLogs', 'stop', 'kill', 'addressOf', 'waitExit', 'removeRun']) {
    const real = docker[fn];
    docker[fn] = (given) => {
      calls.push({ fn, given });
      return real(given);
    };
  }
  // the first program of a container only waits: it is ended here by itself too, as ending a whole tree is refused on some computers
  const waiting = [];
  const { startContainer: start, kill } = docker;
  docker.startContainer = async (given) => {
    await start(given);
    for (const child of docker.containers.get(given.name)?.children ?? []) {
      waiting.push([given.name, child]);
      programs.add(child);
      child.on('close', () => programs.delete(child));
    }
  };
  docker.kill = async (given) => {
    for (const [container, child] of waiting) if (container === given.name) child.kill('SIGKILL');
    return kill(given);
  };
  const tgz = archive({ name: 'tool.txt', data: 'made up' });
  const feed = await startFeed(productAnswers ?? { SHA256SUMS: sumsOf(tgz), 'tool.tgz': tgz });
  const outDir = folder('runs', name, 'out');
  const workDir = folder('runs', name, 'work');
  let result = null;
  let error = null;
  try {
    result = await runOnce({
      job, connector: makeConnector(name, withProduct), docker, outDir, workDir, upstream: maker.url, model: MODEL, arch: 'x64',
      images: { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' }, key: KEY, planToken: PLAN, productKey: PRODUCT_KEY, productFetch: feed.fetch,
      timeLimitMs: 60000, mayRetry: async () => false, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), signal: stopAll.signal, ...options,
    });
  } catch (e) {
    error = e;
  }
  await maker.close();
  await feed.close();
  return { name, calls, result, error, outDir, workDir, sent, got: maker.got, feedAsks: feed.asks };
}

const filesIn = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = join(dir, entry.name);
  return entry.isDirectory() ? filesIn(full) : [full];
});

/** The stand-in `docker` in front of the PATH, and the command lines it was given. */
function dockerProgram() {
  const dir = folder('docker');
  const standIn = pathToFileURL(join(root, 'test', 'stand-ins', 'docker-cli.mjs')).href;
  const code = `process.env.FAKE_DOCKER_DIR = ${JSON.stringify(dir)};\nawait import(${JSON.stringify(standIn)});\n`;
  if (isWin) {
    writeFileSync(join(dir, 'start.mjs'), code);
    writeFileSync(join(dir, 'docker.cmd'), `@"${process.execPath}" "%~dp0start.mjs" %*\r\n`);
  } else {
    writeFileSync(join(dir, 'docker'), `#!/usr/bin/env node\n${code}`);
    chmodSync(join(dir, 'docker'), 0o755);
  }
  const env = { PATH: [dir, dirname(process.execPath)].join(delimiter), ...(isWin && { SystemRoot: process.env.SystemRoot }) };
  return { env, log: () => readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv) };
}

let runs;
// they take seconds, so they go on while the other promises are tried
test.before(() => {
  const refusal = (status, words) => (res, key) => sendParts(res, status, { 'x-echo': key, 'set-cookie': [`a=${key}`] }, [`${words} ${key.slice(0, 20)}`, `${key.slice(20)} ${key}`]);
  runs = [
    wholeRun('refused', { pay: 'key', request: 'finish', platform: 'linux', answer: refusal(401, 'no such key') }),
    wholeRun('plan-limit', { pay: 'plan', request: 'give up', platform: 'win32', withProduct: true, answer: refusal(429, 'usage limit reached for') }),
    wholeRun('broken-off', {
      pay: 'key', request: 'give up', platform: 'win32', withProduct: true,
      answer: (res, key) => { res.writeHead(200, { 'content-type': 'text/plain', 'x-echo': key }); res.write(`it is ${key}`); breakOff(res); },
    }),
    wholeRun('twice', { pay: 'plan', request: 'give up', platform: 'win32', mayRetry: async () => true, answer: refusal(500, 'broken with') }),
    // the maker of the product refuses, so the run ends with an error
    wholeRun('no-product', {
      pay: 'key', request: 'give up', platform: 'win32', withProduct: true, answer: () => {},
      productAnswers: { SHA256SUMS: (res, key) => res.end(sumsOf(archive({ name: `../${key}` }))), 'tool.tgz': (res, key) => res.end(archive({ name: `../${key}` })) },
    }),
  ];
  going.push(...runs);
  for (const run of runs) run.catch(() => {}); // it is told where the runs are looked at
});

test('In a whole run with a maker that refuses or breaks off, only the gate gets the real key and only the step of the tool gets the key of its product, and no command line, result, error or kept file shows one', { timeout: 60000 }, async () => {
  const [refused, limited, broken, twice, noProduct] = await Promise.all(runs);

  // the runs went as they were meant to
  for (const run of [refused, limited, broken, twice]) assert.equal(run.error, null, `${run.name}: ${run.error?.stack}`);
  assert.deepEqual([refused.result.record.finished, refused.result.record.why], [true, null]);
  assert.equal(limited.result.record.brokenBy, 'plan limit');
  assert.deepEqual([broken.result.ended, broken.result.gate.meter.cutOff], ['crashed', 1]);
  assert.deepEqual(twice.result.records.map((r) => r.brokenBy), ['model maker', undefined]);
  assert.match(noProduct.error.message, /path not allowed: \.\.\/\[key\]/);
  assert.deepEqual([refused, limited, broken, twice, noProduct].map((run) => [run.sent, ...new Set(run.got)]), [[1, KEY], [1, PLAN], [1, KEY], [2, PLAN], [0]], 'the makers got the real keys and sent them back');
  assert.deepEqual([limited, broken, noProduct].map((run) => run.feedAsks.map((a) => a.key)), Array(3).fill([PRODUCT_KEY, PRODUCT_KEY]));

  const docker = dockerProgram();
  const given = { gate: 0, 'step of a tool with a product': 0 };
  let kept = 0;
  for (const run of await Promise.all(runs)) {
    for (const call of run.calls) {
      const what = `${run.name}: ${call.fn} ${call.given.name ?? ''}`;
      const { env = {}, ...rest } = call.given;
      const left = { ...env };
      if (call.fn === 'startContainer') {
        noKey(createArgs(call.given).join('\n'), `${what}: the command line`);
        if (/^fullshift-[0-9a-f]+-gate$/.test(call.given.name)) {
          assert.equal(left.FULLSHIFT_KEY, run === refused || run === broken ? KEY : PLAN, what);
          delete left.FULLSHIFT_KEY;
          given.gate += 1;
          if (run === refused || run === limited) await startContainer({ ...call.given, dockerEnv: docker.env });
        }
      }
      if (call.fn === 'exec' && call.given.command.some((c) => String(c).endsWith('tool-box.mjs')) && product.key in left) {
        assert.equal(left[product.key], PRODUCT_KEY, what);
        delete left[product.key];
        given['step of a tool with a product'] += 1;
        // the PATH inside the container would hide the stand-in docker
        const { PATH: inside, ...vars } = env;
        assert.ok(inside, what);
        const child = exec({ ...call.given, env: vars, dockerEnv: docker.env });
        programs.add(child);
        child.stdin.end();
        child.stdout.resume();
        child.stderr.resume();
        await new Promise((done) => child.on('close', done));
        programs.delete(child);
      }
      noKey(JSON.stringify({ rest, left }), `${what}: an option`);
    }
    if (run.result) noKey(JSON.stringify(run.result), `${run.name}: the result`);
    if (run.error) noKey(`${run.error.stack}\n${inspect(run.error, { depth: 9 })}`, `${run.name}: the error`);
    for (const file of [...filesIn(run.outDir), ...filesIn(run.workDir)]) {
      noKey(readFileSync(file), `${run.name}: ${file.slice(work.length)}`);
      kept += 1;
      if (file.endsWith('came.txt')) assert.ok(readFileSync(file, 'utf8').includes('[key]'), `${run.name}: the tool kept the answer`);
    }
  }
  assert.deepEqual(given, { gate: 5, 'step of a tool with a product': 2 });
  assert.ok(kept >= 5 * 8, `only ${kept} files kept`);
  const lines = docker.log();
  assert.deepEqual([...new Set(lines.map((argv) => argv[0]))].sort(), ['create', 'exec', 'network', 'start']);
  for (const argv of lines) noKey(argv.join('\n'), `docker ${argv[0]}`);
});
