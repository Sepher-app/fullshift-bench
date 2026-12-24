// Plays `sepher` (0.5.3) and its engine for the driver tests. No model, no network, no real key.
// SEPHER_STATE names a folder where it keeps its state and a log of its calls (calls.jsonl).
// SEPHER_SCENE picks what happens (default 'finish'):
//   'finish'        goal -> one question -> the ask to merge -> land -> merged (done.txt in the working folder)
//   'update-fails'  connections.update answers 500 'no such connection'
//   'stop'          the goal stops for good; its words hold the feed key, as a real Sepher's might
//
// The protocol the driver is written against (the same block as in runner/drivers/sepher.mjs):
//   feed-key        a file in the folder BOARD_USER_DATA names, mode 0600; the folder is 0700 when new
//   engine file     <BOARD_USER_DATA>/engine/engine.json = { "address": "http://127.0.0.1:PORT", "secret": "..." }
//   connections     POST <address>/connections.list   body {}                       -> { connections: [{ id, provider, route }] }
//                   POST <address>/connections.update body { id, route, baseUrl, authToken } -> { ok: true }
//                   both with the header Authorization: Bearer <secret>
//   sepher report off
//   sepher engine                    (stays running until it is ended)
//   sepher goal                      the request on stdin
//   sepher status --json             { "state": "running" | "merged" | "stopped", "reason": "..." }
//   sepher needs --json              { "needs": [{ "id", "kind": "question" | "merge", "text" }] }
//   sepher answer <id>               the answer on stdin
//   sepher land                      merges the finished work into the branch of the working folder
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const state = process.env.SEPHER_STATE;
const scene = process.env.SEPHER_SCENE || 'finish';
const file = (name) => path.join(state, name);
const userData = process.env.BOARD_USER_DATA || '';
const log = (o) => fs.appendFileSync(file('calls.jsonl'), JSON.stringify(o) + '\n');
const readJson = (name, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8'));
  } catch {
    return fallback;
  }
};
const feedKey = () => {
  try {
    return fs.readFileSync(path.join(userData, 'feed-key'), 'utf8').trim();
  } catch {
    return '';
  }
};

if (args[0] === '--version') {
  console.log('sepher 0.5.3');
  process.exit(0);
}

const KEY_SHAPE = /bk_[0-9a-f]{64}/;
const seen = {
  type: 'call',
  args,
  cwd: process.cwd(),
  envNames: Object.keys(process.env).sort(),
  keyVariable: 'SEPHER_KEY' in process.env,
  keyInEnv: Object.values(process.env).some((v) => KEY_SHAPE.test(v)),
  keyInArgs: args.some((a) => KEY_SHAPE.test(a)),
  userData,
  grants: process.env.BOARD_CLI_GRANTS ?? null,
  baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
};

const readStdin = () => {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
};
const say = (object) => {
  console.log(JSON.stringify(object));
  process.exit(0);
};

if (args[0] === 'engine') {
  const secret = 'engine-' + crypto.randomBytes(8).toString('hex');
  let mode = null;
  let folderMode = null;
  try {
    mode = fs.statSync(path.join(userData, 'feed-key')).mode & 0o777;
    folderMode = fs.statSync(userData).mode & 0o777;
  } catch {}
  const key = feedKey();
  log({
    ...seen,
    feedKey: {
      exists: key !== '',
      sha256: crypto.createHash('sha256').update(key).digest('hex'),
      mode,
      folderMode,
      dir: userData,
    },
  });
  if (!key) {
    console.error('Sepher engine: no feed key, so no work starts');
    process.exit(1);
  }
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const authorized = req.headers.authorization === `Bearer ${secret}`;
      let parsed = null;
      try {
        parsed = JSON.parse(body || '{}');
      } catch {}
      log({ type: 'engine', path: req.url, authorized, body: parsed });
      const reply = (code, o) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (!authorized) return reply(401, { error: 'bad secret' });
      if (req.url === '/connections.list') {
        return reply(200, { connections: [{ id: 'conn-claude', provider: 'claude', route: 'direct' }] });
      }
      if (req.url === '/connections.update') {
        if (scene === 'update-fails') return reply(500, { error: 'no such connection' });
        return reply(200, { ok: true });
      }
      reply(404, { error: 'unknown call' });
    });
  });
  server.listen(0, '127.0.0.1', () => {
    const dir = path.join(userData, 'engine');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ address: `http://127.0.0.1:${server.address().port}`, secret }));
    fs.writeFileSync(file('engine.pid'), String(process.pid));
  });
} else {
  const input = args[0] === 'goal' || args[0] === 'answer' ? readStdin() : '';
  log({ ...seen, input });
  const st = readJson('goal.json', { phase: 'none' });
  const save = (o) => fs.writeFileSync(file('goal.json'), JSON.stringify(o));
  if (args[0] === 'report') {
    say({ ok: true });
  } else if (args[0] === 'goal') {
    save({ phase: 'question' });
    say({ ok: true });
  } else if (args[0] === 'status') {
    if (scene === 'stop' && st.phase !== 'none') {
      say({ state: 'stopped', reason: `Stopped for good: the key ${feedKey()} ran out of budget` });
    }
    say({ state: st.phase === 'merged' ? 'merged' : 'running', reason: '' });
  } else if (args[0] === 'needs') {
    if (st.phase === 'question') say({ needs: [{ id: 'n1', kind: 'question', text: 'Which file should I change?' }] });
    if (st.phase === 'merge') say({ needs: [{ id: 'n2', kind: 'merge', text: 'Merge the work into the branch?' }] });
    say({ needs: [] });
  } else if (args[0] === 'answer') {
    if (args[1] !== 'n1' || st.phase !== 'question') {
      console.error('no such question: ' + args[1]);
      process.exit(3);
    }
    save({ phase: 'merge' });
    say({ ok: true });
  } else if (args[0] === 'land') {
    if (st.phase !== 'merge') {
      console.error('nothing to land');
      process.exit(3);
    }
    fs.writeFileSync(path.join(process.cwd(), 'done.txt'), 'done\n');
    save({ phase: 'merged' });
    say({ ok: true });
  } else {
    console.error('unknown call: ' + args.join(' '));
    process.exit(4);
  }
}
