// The Sepher stand-in on its own (no driver): it must give and take the shapes of Sepher 0.5.3
// (point 7f) and refuse the old made-up ones. A made-up key, no network beyond 127.0.0.1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'stand-ins', 'sepher.mjs');
const work = path.join(here, '.work', `sepher-stand-in-${process.pid}`);
const KEY = 'bk_' + 'a1b2c3d4'.repeat(8);
const METER = 'http://meter.test:4321';
const TOKEN = 'made-up-oauth-token';

before(() => fs.mkdirSync(work, { recursive: true }));
after(() => fs.rmSync(work, { recursive: true, force: true }));

let n = 0;
function setup(scene = 'finish') {
  const dir = path.join(work, `s${n++}`);
  const repo = path.join(dir, 'repo');
  const state = path.join(dir, 'state');
  const userData = path.join(dir, 'data');
  for (const d of [repo, state, userData]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(userData, 'feed-key'), KEY, { mode: 0o600 });
  const env = {
    ...process.env,
    SEPHER_STATE: state,
    SEPHER_SCENE: scene,
    BOARD_USER_DATA: userData,
    ANTHROPIC_BASE_URL: METER,
    ANTHROPIC_AUTH_TOKEN: TOKEN,
    NODE_USE_ENV_PROXY: '1',
  };
  return { dir, repo, state, userData, env };
}

const cli = (s, args, input = '') =>
  spawnSync(process.execPath, [script, ...args], { cwd: s.repo, env: s.env, input, encoding: 'utf8', timeout: 20000, windowsHide: true });
const json = (r) => {
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
const calls = (s) => {
  const f = path.join(s.state, 'calls.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

const engines = [];
async function startEngine(s, envChange = {}) {
  const env = { ...s.env, ...envChange };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const child = spawn(process.execPath, [script, 'engine'], { cwd: s.repo, env, stdio: 'ignore', windowsHide: true });
  engines.push(child);
  const file = path.join(s.userData, 'endpoint', 'engine-endpoint.json');
  for (let i = 0; i < 150 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(file), 'the engine wrote endpoint/engine-endpoint.json');
  await new Promise((r) => setTimeout(r, 50));
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
after(() => engines.forEach((c) => c.kill('SIGKILL')));

// http.request, so a proxy variable of the test process cannot get in the way
function post(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

test('the engine writes its endpoint file and answers /v1/call with ok/value, and refuses the old door and shapes', { timeout: 60000 }, async () => {
  const s = setup();
  const ep = await startEngine(s);
  assert.deepEqual(Object.keys(ep).sort(), ['app', 'pid', 'secret', 'startedAt', 'url']);
  const auth = { authorization: `Bearer ${ep.secret}` };
  const call = (name, request, headers = auth) => post(`${ep.url}/v1/call/${name}`, headers, request === undefined ? {} : { request });

  const list = await call('connections.list');
  assert.equal(list.status, 200);
  assert.equal(list.body.ok, true);
  assert.ok(list.body.value.length >= 1);
  for (const c of list.body.value) {
    assert.deepEqual(Object.keys(c).filter((k) => ['id', 'label', 'configDir', 'companyRoute'].includes(k)).sort(), ['companyRoute', 'configDir', 'id', 'label']);
    assert.equal(c.companyRoute, 'direct');
  }
  const id = list.body.value[0].id;

  // refused with ok:false and status 200
  const refused = [
    ['wrong secret', await call('connections.list', undefined, { authorization: 'Bearer nope' })],
    ['body that is not { request }', await post(`${ep.url}/v1/call/connections.update`, auth, { id, companyRoute: 'gateway' })],
    ['unknown name', await call('connections.nothing')],
    ['old update body', await call('connections.update', { id, route: 'gateway', baseUrl: METER, authToken: TOKEN })],
    ['update with an address beside the route', await call('connections.update', { id, companyRoute: 'gateway', baseUrl: METER })],
    ['another route', await call('connections.update', { id, companyRoute: 'direct' })],
  ];
  for (const [what, r] of refused) {
    assert.equal(r.status, 200, what);
    assert.equal(r.body.ok, false, what);
    assert.equal(typeof r.body.error.code, 'string', what);
    assert.equal(typeof r.body.error.message, 'string', what);
  }
  const old = await post(`${ep.url}/connections.list`, auth, {});
  assert.ok(old.status === 404 || old.body?.ok === false, 'the old path is refused');
  assert.notDeepEqual(old.body?.connections?.length > 0, true, 'the old path gives no connection list');
  assert.equal((await call('connections.list')).body.value[0].companyRoute, 'direct', 'refused updates changed nothing');

  const ok = await call('connections.update', { id, companyRoute: 'gateway' });
  assert.equal(ok.body.ok, true);
  assert.equal((await call('connections.list')).body.value[0].companyRoute, 'gateway');

  const log = calls(s).filter((c) => c.type === 'engine');
  assert.ok(log.every((c) => typeof c.name === 'string' && 'authorized' in c && 'request' in c));
  assert.equal(log.find((c) => c.name === 'connections.list' && !c.authorized) !== undefined, true);

  // the engine logs what its own environment held
  const started = calls(s).find((c) => c.args?.[0] === 'engine');
  assert.equal(started.feedKey.mode !== undefined, true);

  // without ANTHROPIC_BASE_URL or ANTHROPIC_AUTH_TOKEN in its env, an update is refused
  for (const gone of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) {
    const t = setup();
    const e = await startEngine(t, { [gone]: undefined });
    const r = await post(`${e.url}/v1/call/connections.update`, { authorization: `Bearer ${e.secret}` }, { request: { id, companyRoute: 'gateway' } });
    const l = await post(`${e.url}/v1/call/connections.list`, { authorization: `Bearer ${e.secret}` }, {});
    assert.equal(r.body.ok, false, `update without ${gone}`);
    assert.equal(l.body.value[0].companyRoute, 'direct');
  }
});

test('a goal by argument runs through question, land need and landed with the shapes of Sepher 0.5.3', { timeout: 60000 }, () => {
  const s = setup();
  assert.match(cli(s, ['--version']).stdout, /^sepher 0\.5\.3\s*$/);
  const { jobId } = json(cli(s, ['goal', '--dash-first request', '--title', 'T', '--repo', s.repo, '--json']));
  assert.equal(typeof jobId, 'string');
  assert.equal(calls(s).find((c) => c.args[0] === 'goal').args[1], '--dash-first request');

  const st = json(cli(s, ['status', jobId, '--json']));
  assert.equal(st.goal.jobId, jobId);
  assert.ok(['queued', 'planning', 'running', 'waiting', 'paused', 'blocked', 'done', 'cancelled'].includes(st.goal.state));
  assert.equal(st.goal.landed, null);
  assert.ok('summary' in st);

  const first = json(cli(s, ['needs', '--json']));
  assert.deepEqual(first.older, []);
  assert.equal(first.needs.length, 1);
  const q = first.needs[0];
  assert.equal(q.kind, 'question');
  assert.equal(q.jobId, jobId);
  for (const k of ['id', 'title', 'detail', 'yes']) assert.ok(k in q, k);
  assert.equal(cli(s, ['needs', 'answer', q.id, 'blue']).status, 0);

  const second = json(cli(s, ['needs', '--json'])).needs;
  assert.deepEqual(second.map((x) => x.kind), ['land']);
  assert.equal(json(cli(s, ['status', jobId, '--json'])).goal.landed, null, 'not landed before land');
  assert.equal(cli(s, ['land', jobId]).status, 0);
  assert.ok(fs.existsSync(path.join(s.repo, 'done.txt')), 'done.txt in the --repo folder');
  const end = json(cli(s, ['status', jobId, '--json'])).goal;
  assert.notEqual(end.landed, null);
  assert.equal(end.state, 'done');
  assert.deepEqual(json(cli(s, ['needs', '--json'])).needs, []);

  // the old forms are refused with a non-zero exit
  const t = setup();
  json(cli(t, ['goal', 'x', '--title', 'T', '--repo', t.repo, '--json']));
  const refused = [
    ['answer', ['answer', 'n1'], 'blue'],
    ['land without a jobId', ['land'], ''],
    ['status without a jobId', ['status', '--json'], ''],
    ['goal with stdin and no words', ['goal'], 'Make the file'],
    ['goal without --repo', ['goal', 'x', '--title', 'T', '--json'], ''],
    ['goal without --title', ['goal', 'x', '--repo', t.repo, '--json'], ''],
    ['goal without --json', ['goal', 'x', '--title', 'T', '--repo', t.repo], ''],
  ];
  for (const [what, args, input] of refused) assert.notEqual(cli(t, args, input).status, 0, what);
  assert.ok(!fs.existsSync(path.join(t.repo, 'done.txt')));
});

test('the scenes play the needs of Sepher: blocked until resume, repeat, kinds, cancelled', { timeout: 60000 }, () => {
  const start = (scene) => {
    const s = setup(scene);
    s.jobId = json(cli(s, ['goal', 'x', '--title', 'T', '--repo', s.repo, '--json'])).jobId;
    return s;
  };
  const needs = (s) => json(cli(s, ['needs', '--json']));
  const state = (s) => json(cli(s, ['status', s.jobId, '--json']));

  const b = start('blocked');
  assert.equal(state(b).goal.state, 'blocked');
  const need = needs(b).needs[0];
  assert.equal(need.kind, 'blocked');
  assert.equal(cli(b, ['needs', 'answer', need.id, 'go']).status, 0);
  assert.equal(state(b).goal.state, 'blocked', 'still blocked after the answer');
  assert.equal(cli(b, ['resume', b.jobId]).status, 0);
  assert.notEqual(state(b).goal.state, 'blocked');

  const r = start('repeat');
  const id = needs(r).needs[0].id;
  for (let i = 0; i < 3; i++) {
    assert.equal(cli(r, ['needs', 'answer', id, 'again']).status, 0);
    assert.deepEqual(needs(r).needs.map((x) => x.id), [id], 'the same need is back after its answer');
  }

  const k = start('kinds');
  const all = needs(k);
  const kinds = all.needs.map((x) => x.kind);
  for (const kind of ['audit', 'push', 'paused', 'unproven', 'notice']) assert.ok(kinds.includes(kind), kind);
  assert.ok(all.needs.some((x) => x.jobId !== k.jobId), 'a need of another job');
  assert.ok(all.needs.some((x) => x.jobId === k.jobId && !['audit', 'push', 'paused', 'unproven', 'notice', 'question', 'blocked', 'land'].includes(x.kind)), 'an unknown kind');
  assert.ok(all.older.length >= 1, 'one older need');

  const c = start('cancelled');
  const g = state(c);
  assert.equal(g.goal.state, 'cancelled');
  assert.ok(g.summary.includes(KEY), 'the summary holds the feed key, as a real Sepher might');
});
