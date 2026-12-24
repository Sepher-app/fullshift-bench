// Driver of Sepher, run in the tool's box as /fullshift/driver.mjs.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDriver, outputTail } from './shared.mjs';

// The protocol assumed of Sepher (decision 49b79085). When the real Sepher is tried, only this block
// and test/stand-ins/sepher.mjs should need to change.
const TOOL_FOLDER = '/opt/sepher';
const KEY_VARIABLE = 'SEPHER_KEY';
const FEED_KEY_FILE = 'feed-key';
const ENGINE_FILE = ['engine', 'engine.json']; // { address, secret }, inside BOARD_USER_DATA
const LIST_CALL = '/connections.list'; // -> { connections: [{ id, provider, route }] }
const UPDATE_CALL = '/connections.update'; // body { id, route, baseUrl, authToken }
const GRANTS = 'goal,answer,land';

const ENGINE_WAIT_MS = 120000;
const POLL_MS = 1000;
const RETRY_MS = 250;
const MAX_BAD_STATUS = 30;

function parseObject(text) {
  try {
    const v = JSON.parse(String(text ?? '').trim());
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** The JSON of `sepher status --json` as { state, reason }, or null. */
export function readStatus(text) {
  const v = parseObject(text);
  if (!v || typeof v.state !== 'string') return null;
  return { state: v.state, reason: typeof v.reason === 'string' ? v.reason : '' };
}

/** The needs of `sepher needs --json` as [{ id, kind, text }]; anything unreadable gives []. */
export function readNeeds(text) {
  const v = parseObject(text);
  if (!v || !Array.isArray(v.needs)) return [];
  return v.needs
    .filter((n) => n && typeof n === 'object' && n.id !== undefined && n.id !== null)
    .map((n) => ({ id: String(n.id), kind: String(n.kind ?? 'question'), text: String(n.text ?? '') }));
}

/** What to do now: { kind: 'finished' | 'crashed' | 'need' | 'wait', need?, why? }. */
export function nextStep({ status, needs }) {
  if (status && status.state === 'merged') return { kind: 'finished' };
  if (status && status.state === 'stopped') {
    return { kind: 'crashed', why: status.reason || 'Sepher stopped the goal and gave no reason' };
  }
  if (Array.isArray(needs) && needs.length) return { kind: 'need', need: needs[0] };
  return { kind: 'wait' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function callEngine(engine, route, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(route, engine.address);
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${engine.secret}` },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`Sepher's engine refused ${route} (${res.statusCode}): ${outputTail(text, 300) || 'no words'}`));
            return;
          }
          resolve(parseObject(text) ?? {});
        });
      },
    );
    req.setTimeout(30000, () => req.destroy(new Error(`Sepher's engine did not answer ${route} within 30 seconds`)));
    req.on('error', reject);
    req.end(data);
  });
}

function writeFeedKey(dir, key) {
  const isNew = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isNew) fs.chmodSync(dir, 0o700);
  const file = path.join(dir, FEED_KEY_FILE);
  fs.writeFileSync(file, key + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

async function main({ request, ask, run, start, key, userData }) {
  writeFeedKey(userData, key);

  const reported = await run('sepher', ['report', 'off']);
  if (reported.code !== 0) throw new Error(`sepher report off failed (exit ${reported.code}): ${outputTail(reported.stderr || reported.stdout, 300)}`);

  const engineProcess = start('sepher', ['engine']);
  let engineOutput = '';
  let engineEnded = null;
  engineProcess.stdout?.on('data', (d) => (engineOutput = outputTail(engineOutput + d, 1000)));
  engineProcess.stderr?.on('data', (d) => (engineOutput = outputTail(engineOutput + d, 1000)));
  engineProcess.on('close', (code) => (engineEnded = { code }));

  const until = Date.now() + ENGINE_WAIT_MS;
  const engineFile = path.join(userData, ...ENGINE_FILE);
  let engine = null;
  while (!engine) {
    const found = parseObject((() => { try { return fs.readFileSync(engineFile, 'utf8'); } catch { return ''; } })());
    if (found && typeof found.address === 'string' && typeof found.secret === 'string') {
      engine = found;
      break;
    }
    if (engineEnded) throw new Error(`sepher engine ended by itself with exit ${engineEnded.code}: ${outputTail(engineOutput, 300) || 'no output'}`);
    if (Date.now() > until) throw new Error(`sepher engine gave no address within ${ENGINE_WAIT_MS / 1000} seconds`);
    await sleep(RETRY_MS);
  }

  // The goal is never run unmetered: any failure here ends the run.
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  const authToken = process.env.ANTHROPIC_AUTH_TOKEN;
  if (!baseUrl || !authToken) throw new Error('The meter address or the run token is missing, so Sepher would run unmetered');
  const listed = await callEngine(engine, LIST_CALL, {});
  const connections = Array.isArray(listed.connections) ? listed.connections : [];
  const claude = connections.find((c) => c && c.provider === 'claude') ?? (connections.length === 1 ? connections[0] : null);
  if (!claude) throw new Error('Sepher has no Claude connection to route through the meter');
  await callEngine(engine, UPDATE_CALL, { id: claude.id, route: 'gateway', baseUrl, authToken });

  const started = await run('sepher', ['goal'], { input: request });
  if (started.code !== 0) throw new Error(`sepher goal failed (exit ${started.code}): ${outputTail(started.stderr || started.stdout, 300) || 'no output'}`);

  let badStatus = 0;
  for (;;) {
    const statusRun = await run('sepher', ['status', '--json']);
    const status = readStatus(statusRun.stdout);
    if (!status) {
      if (++badStatus > MAX_BAD_STATUS) throw new Error(`sepher status gave no JSON (exit ${statusRun.code}): ${outputTail(statusRun.stdout || statusRun.stderr, 300) || 'no output'}`);
    } else {
      badStatus = 0;
    }
    let needs = [];
    if (status && status.state === 'running') needs = readNeeds((await run('sepher', ['needs', '--json'])).stdout);
    const next = nextStep({ status, needs });
    if (next.kind === 'finished') return;
    if (next.kind === 'crashed') throw new Error(next.why);
    if (next.kind === 'wait') {
      if (engineEnded) throw new Error(`sepher engine ended by itself with exit ${engineEnded.code}: ${outputTail(engineOutput, 300) || 'no output'}`);
      await sleep(POLL_MS);
      continue;
    }
    const answer = await ask(next.need.text || 'Sepher asked a question');
    const done =
      next.need.kind === 'merge'
        ? await run('sepher', ['land'])
        : await run('sepher', ['answer', next.need.id], { input: String(answer) });
    if (done.code !== 0) throw new Error(`sepher ${next.need.kind === 'merge' ? 'land' : 'answer'} failed (exit ${done.code}): ${outputTail(done.stderr || done.stdout, 300) || 'no output'}`);
  }
}

/** Replaces the key in everything the driver prints. */
function scrubOutput(key) {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      if (typeof chunk === 'string' && key) chunk = chunk.split(key).join('[key removed]');
      else if (Buffer.isBuffer(chunk) && key) chunk = Buffer.from(chunk.toString('utf8').split(key).join('[key removed]'));
      return write(chunk, ...rest);
    };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Take the key out of the environment before runDriver copies it: no child ever gets it there.
  const key = process.env[KEY_VARIABLE] ?? '';
  delete process.env[KEY_VARIABLE];
  scrubOutput(key);
  process.env.BOARD_CLI_GRANTS = GRANTS;
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY;
  if (token) process.env.ANTHROPIC_AUTH_TOKEN = token;
  const userData = process.env.BOARD_USER_DATA;
  runDriver(
    async (parts) => {
      if (!key) throw new Error(`${KEY_VARIABLE} is not set, so Sepher cannot start`);
      if (!userData) throw new Error('BOARD_USER_DATA is not set, so the feed key has nowhere safe to go');
      return main({ ...parts, key, userData });
    },
    { toolFolder: TOOL_FOLDER },
  );
}
