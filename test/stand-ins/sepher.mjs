// Plays `sepher` (0.5.3) and its engine for the driver tests. No model, no network, no real key.
// It gives and takes the shapes of point 7f in goals/GOALS.md and refuses everything else.
// SEPHER_STATE names a folder where it keeps its state and a log of its calls (calls.jsonl).
// SEPHER_SCENE picks what happens (default 'finish'):
//   'finish'          goal -> a `question` need -> a `land` need -> landed (done.txt in the --repo folder)
//   'update-fails'    connections.update answers ok:false 'no such connection'
//   'route-stays'     connections.update answers ok:true but the list still shows 'direct'
//   'two-connections' two connections; both must be updated
//   'cancelled'       state cancelled; the summary holds the feed key, as a real Sepher's words might
//   'blocked'         a `blocked` need; after its answer the state stays blocked until `resume`
//   'repeat'          the same `question` need comes back after every answer
//   'kinds'           needs of kind audit, push, paused, unproven, an unknown kind, a notice, a need
//                     of another jobId, and one in `older`
//
// The protocol the driver is written against (the same block as in runner/drivers/sepher.mjs):
//   feed-key        a file in the folder BOARD_USER_DATA names, mode 0600; the folder is 0700 when new
//   sepher --version                 sepher 0.5.3
//   sepher report off
//   sepher engine                    stays running; writes <BOARD_USER_DATA>/endpoint/engine-endpoint.json
//                                    = { url, secret, pid, startedAt, app }
//   engine call     POST <url>/v1/call/<name>, header Authorization: Bearer <secret>, body { "request": ... }
//                   the answer is { ok: true, value } or { ok: false, error: { code, message } }, status 200
//                   connections.list     no request -> [{ id, label, configDir, companyRoute }]
//                   connections.update   { id, companyRoute: 'gateway' } and nothing else; the engine
//                                        needs ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN in its own env
//   sepher goal <words> --title <title> --repo <folder> --json    -> { jobId }
//   sepher status <jobId> --json     -> { goal: { jobId, state, landed, needs }, summary }
//   sepher needs --json              -> { needs: [{ id, kind, title, detail, yes, jobId }], older: [] }
//   sepher needs answer <id> <words>
//   sepher land <jobId>              writes done.txt in the --repo folder and sets landed
//   sepher resume <jobId>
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
const refuse = (text, code = 3) => {
  console.error(text);
  process.exit(code);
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
  const engineEnv = {
    baseUrl: Boolean(process.env.ANTHROPIC_BASE_URL),
    authToken: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
    nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY === '1',
    httpsProxy: Boolean(process.env.HTTPS_PROXY),
  };
  log({
    ...seen,
    engineEnv,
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
  const connections = [{ id: 'conn-claude', label: 'Claude', configDir: '/home/fullshift/.claude', companyRoute: 'direct' }];
  if (scene === 'two-connections') connections.push({ id: 'conn-second', label: 'Second', configDir: '/home/fullshift/.claude-2', companyRoute: 'direct' });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const reply = (code, o) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const fail = (code, message) => reply(200, { ok: false, error: { code, message } });
      const prefix = '/v1/call/';
      if (req.method !== 'POST' || !req.url.startsWith(prefix)) {
        log({ type: 'engine', name: req.url, path: req.url, authorized: false, request: null, engineEnv });
        return reply(404, { error: 'not found' });
      }
      const name = req.url.slice(prefix.length);
      const authorized = req.headers.authorization === `Bearer ${secret}`;
      let parsed;
      let valid = true;
      try {
        parsed = JSON.parse(body || '{}');
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some((k) => k !== 'request')) valid = false;
      } catch {
        valid = false;
      }
      const request = valid && parsed ? (parsed.request ?? null) : null;
      log({ type: 'engine', name, authorized, request, engineEnv });
      if (!authorized) return fail('unauthorized', 'bad secret');
      if (!valid) return fail('bad_request', 'the body must be { request }');
      if (name === 'connections.list') {
        return reply(200, { ok: true, value: connections.map((c) => ({ ...c, companyRoute: c.companyRoute })) });
      }
      if (name === 'connections.update') {
        if (request === null || typeof request !== 'object') return fail('bad_request', 'connections.update needs a request');
        const keys = Object.keys(request).sort().join(',');
        if (keys !== 'companyRoute,id') return fail('bad_request', 'connections.update takes { id, companyRoute } and nothing else');
        if (request.companyRoute !== 'gateway') return fail('bad_request', 'companyRoute must be gateway');
        if (!process.env.ANTHROPIC_BASE_URL || !process.env.ANTHROPIC_AUTH_TOKEN) {
          return fail('no_gateway', 'the engine has no ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN in its environment');
        }
        if (scene === 'update-fails') return fail('not_found', 'no such connection');
        const conn = connections.find((c) => c.id === request.id);
        if (!conn) return fail('not_found', 'no such connection');
        if (scene !== 'route-stays') conn.companyRoute = 'gateway';
        return reply(200, { ok: true, value: { id: conn.id } });
      }
      return fail('unknown_call', 'no such call: ' + name);
    });
  });
  server.listen(0, '127.0.0.1', () => {
    const dir = path.join(userData, 'endpoint');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'engine-endpoint.json'),
      JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, secret, pid: process.pid, startedAt: new Date().toISOString(), app: 'sepher' }),
    );
    fs.writeFileSync(file('engine.pid'), String(process.pid));
  });
} else {
  log(seen);
  const goal = readJson('goal.json', null);
  const save = (o) => fs.writeFileSync(file('goal.json'), JSON.stringify(o));
  const flag = (name, from) => {
    const i = args.indexOf(name, from);
    return i === -1 ? undefined : args[i + 1];
  };
  const needsOf = (g) => {
    const mine = { jobId: g.jobId };
    const make = (id, kind, title, extra = {}) => ({ id, kind, title, detail: title + ' (detail)', yes: 'yes', jobId: g.jobId, ...extra });
    if (g.scene === 'kinds') {
      return {
        needs: [
          make('k-audit', 'audit', 'Run the audit?'),
          make('k-push', 'push', 'Push the branch?'),
          make('k-paused', 'paused', 'Continue the paused goal?'),
          make('k-unproven', 'unproven', 'The work is unproven. What now?'),
          make('k-odd', 'surprise', 'Something unexpected'),
          make('k-notice', 'notice', 'FYI: a notice'),
          { ...make('k-other', 'question', 'A question of another job'), jobId: 'other-job' },
        ],
        older: [{ ...make('k-older', 'question', 'An older question'), jobId: mine.jobId }],
      };
    }
    if (g.phase === 'question') return { needs: [make('n1', 'question', 'Which file should I change?')], older: [] };
    if (g.phase === 'blocked') return { needs: [make('b1', 'blocked', 'The goal is blocked. What should change?')], older: [] };
    if (g.phase === 'land') return { needs: [make('n2', 'land', 'Land the work?')], older: [] };
    return { needs: [], older: [] };
  };
  const stateOf = (g) => {
    if (g.scene === 'cancelled') return 'cancelled';
    if (g.landed) return 'done';
    if (g.phase === 'blocked' || g.phase === 'still-blocked') return 'blocked';
    if (g.scene === 'kinds') return 'waiting';
    if (g.phase === 'question' || g.phase === 'land') return 'waiting';
    return 'running';
  };
  const jobArg = (i) => {
    if (!goal || args[i] !== goal.jobId) refuse('no such goal: ' + (args[i] ?? ''));
  };

  if (args[0] === 'report') {
    if (args[1] !== 'off' || args.length !== 2) refuse('usage: sepher report off', 2);
    say({ ok: true });
  } else if (args[0] === 'goal') {
    const words = args[1];
    if (words === undefined) refuse('goal needs the words as an argument');
    const rest = args.slice(2);
    for (const need of ['--title', '--repo', '--json']) if (!rest.includes(need)) refuse(`goal needs ${need}`);
    const repo = flag('--repo', 2);
    const title = flag('--title', 2);
    if (!repo || !title) refuse('goal needs --title and --repo values');
    const jobId = 'job-' + crypto.randomBytes(4).toString('hex');
    const phase = { blocked: 'blocked', repeat: 'question', kinds: 'kinds', cancelled: 'cancelled' }[scene] ?? 'question';
    save({ jobId, scene, phase, repo: path.resolve(repo), landed: null, answers: 0, words });
    say({ jobId });
  } else if (args[0] === 'status') {
    if (args.length !== 3 || args[2] !== '--json') refuse('usage: sepher status <jobId> --json', 2);
    jobArg(1);
    const needs = needsOf(goal).needs.filter((n) => n.jobId === goal.jobId).map((n) => n.id);
    const summary = goal.scene === 'cancelled' ? `Cancelled: the key ${feedKey()} ran out of budget` : '';
    say({ goal: { jobId: goal.jobId, state: stateOf(goal), landed: goal.landed, needs }, summary });
  } else if (args[0] === 'needs' && args[1] === '--json' && args.length === 2) {
    if (!goal) say({ needs: [], older: [] });
    say(needsOf(goal));
  } else if (args[0] === 'needs' && args[1] === 'answer') {
    const id = args[2];
    const words = args.slice(3).join(' ');
    if (!id || !words) refuse('usage: sepher needs answer <id> <words>', 2);
    if (!goal || !needsOf(goal).needs.some((n) => n.id === id)) refuse('no such need: ' + id);
    if (goal.scene === 'finish' && goal.phase === 'question') goal.phase = 'land';
    else if (goal.scene === 'blocked' && goal.phase === 'blocked') goal.phase = 'still-blocked';
    else if (goal.scene === 'finish' && goal.phase === 'land') refuse('land needs `sepher land <jobId>`');
    goal.answers += 1;
    save(goal);
    say({ ok: true });
  } else if (args[0] === 'land') {
    if (args.length !== 2) refuse('usage: sepher land <jobId>', 2);
    jobArg(1);
    if (goal.phase !== 'land') refuse('nothing to land');
    fs.writeFileSync(path.join(goal.repo, 'done.txt'), 'done\n');
    goal.landed = new Date().toISOString();
    goal.phase = 'done';
    save(goal);
    say({ ok: true });
  } else if (args[0] === 'resume') {
    if (args.length !== 2) refuse('usage: sepher resume <jobId>', 2);
    jobArg(1);
    if (goal.phase !== 'still-blocked' && goal.phase !== 'blocked') refuse('the goal is not blocked');
    goal.phase = 'land';
    save(goal);
    say({ ok: true });
  } else {
    refuse('unknown call: ' + args.join(' '), 4);
  }
}
