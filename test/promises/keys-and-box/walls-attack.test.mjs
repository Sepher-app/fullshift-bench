// Promises for the walls and the containers of a run that came out of the attack on them.
// wrong/walls.mjs holds the wrong versions each of them was seen to fail on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNetwork, handFolder, names, removeRun, startContainer } from '../../../runner/docker.mjs';
import { gradeInContainer } from '../../../runner/grader-container.mjs';
import { loadPrices } from '../../../runner/meter-usage.mjs';
import { endTree, startProgram } from '../../../runner/process.mjs';
import { runOnce } from '../../../runner/run-once.mjs';
import { startFakeModelMaker } from '../../helpers/fake-model-maker.mjs';
import { createPretendDocker } from '../../helpers/pretend-docker.mjs';

const isWin = process.platform === 'win32';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const [MODEL] = Object.keys(loadPrices());
const RUN_ENDS_MS = 15000; // today the longest run here takes about 3 seconds

const work = join(root, 'test', '.work', `promises-walls-attack-${process.pid}`);
const folder = (...parts) => {
  const dir = join(work, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const stopAll = new AbortController();
const going = [];
const programs = new Set();
const shared = createPretendDocker(); // one Docker for all whole runs, as on a real computer
let maker;
// A wrong version can take the git folder of a run away while git works there. Git then looks in the folders above,
// and would find the repository of the person: it may not look higher than the folder of this test.
process.env.GIT_CEILING_DIRECTORIES = work;
// The box program has 5 seconds to end by itself once its time is over. Only that wait is made ten times shorter.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...more) => realTimeout(run, ms > 5000 && ms < 6000 ? ms / 10 : ms, ...more);
const keep = (child) => {
  programs.add(child);
  child.on('close', () => programs.delete(child));
  return child;
};
test.after(async () => {
  stopAll.abort();
  // a program is also ended by itself, as ending a whole tree is refused on some computers
  for (const child of programs) {
    await endTree(child);
    child.kill('SIGKILL');
  }
  for (const name of shared.containers.keys()) await shared.kill({ name });
  await maker?.close();
  await within(3000, Promise.allSettled(going), 'what was begun').catch(() => {});
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** What a promise gives, or an error when it takes too long. */
async function within(ms, promise, what) {
  let timer;
  const late = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${what} did not end within ${ms / 1000} seconds`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

// --- whole runs ---

const LAST_CHANGE = 'last-change.txt';
// what stands in for the box program: it works in the folder of the run and says how the tool ended
const RECORD = JSON.stringify({ ended: 'finished', version: 'v1', questions: [], outputEnd: '' });
const BOXES = {
  finish: (name) => `require('fs').writeFileSync('made-by-${name}.txt', ''); console.log('\\nFULLSHIFT_RECORD ' + ${JSON.stringify(RECORD)});`,
  hang: () => 'setInterval(() => {}, 1000);',
  spend: () => `setInterval(() => {}, 1000);
fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY },
  body: JSON.stringify({ model: '${MODEL}', max_tokens: 10, messages: [] }) }).then((r) => r.text());`,
};
const PASSED = JSON.stringify([1, 2, 3].map((point) => ({ point, name: `point ${point}`, passed: true, reason: 'made up' })));

/**
 * One whole run against the shared pretended Docker. Small programs stand in for the box program and for the grader.
 * The tool works until the very moment it is ended: then it makes one last change in its folder.
 */
function wholeRun(name, { box, handing = {}, atTool, atBox, ...options }) {
  const own = folder(name);
  for (const file of ['drivers/driver.mjs', 'drivers/shared.mjs', 'process.mjs']) {
    mkdirSync(dirname(join(own, file)), { recursive: true });
    writeFileSync(join(own, file), '// made up\n');
  }
  const connector = join(folder(name, 'connectors'), 'tool.mjs');
  // every connector here writes the path of its driver in the same way
  writeFileSync(connector, `export default { name: '${name}', driver: '../drivers/driver.mjs', start: () => ({}), read: () => null, answer: (text) => text };\n`);
  const seen = { name, own, runId: null, mounts: null };
  const docker = {
    ...shared,
    async startContainer(given) {
      seen.runId = given.runId;
      if (given.name.endsWith('-tool')) {
        seen.mounts = given.mounts;
        await atTool?.();
      }
      const grades = given.command?.some((part) => part.endsWith('grade-box.mjs'));
      await shared.startContainer(grades ? { ...given, command: ['node', '-e', `console.log('FULLSHIFT_POINTS ' + ${JSON.stringify(PASSED)});`] } : given);
      for (const child of shared.containers.get(given.name)?.children ?? []) keep(child);
    },
    async handFolder(given) {
      const failure = handing[given.name.endsWith('-chown-in') ? 'in' : 'out'];
      if (failure) throw new Error(failure);
      return shared.handFolder(given);
    },
    exec(given) {
      if (!given.command.some((part) => part.endsWith('tool-box.mjs'))) return keep(shared.exec(given));
      atBox?.();
      return keep(shared.exec({ ...given, command: ['node', '-e', BOXES[box](name)], workdir: '/work' }));
    },
    async kill(given) {
      const container = shared.containers.get(given.name);
      if (container?.running && given.name.endsWith('-tool')) {
        const { source } = container.mounts.find((m) => m.target === '/work');
        if (existsSync(source)) writeFileSync(join(source, LAST_CHANGE), '');
      }
      for (const child of container?.children ?? []) child.kill('SIGKILL');
      return shared.kill(given);
    },
  };
  const result = runOnce({
    job: join(work, 'job'), connector, docker, images, outDir: folder('out'), workDir: folder('runs'), key: 'not-a-real-key', upstream: maker.url, model: MODEL,
    platform: 'win32', timeLimitMs: 60000, mayRetry: async () => false, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), signal: stopAll.signal, ...options,
  });
  going.push(result);
  return within(RUN_ENDS_MS, result, `the run "${name}"`).then((value) => ({ ...seen, ...value }), (error) => ({ ...seen, error }));
}

test('Runs in the same moment never touch each other, every stop ends the tool before its folder is kept, and nothing of a run stays, however it ends', { timeout: 60000 }, async () => {
  cpSync(join(root, 'test', 'sample-job'), folder('job'), { recursive: true });
  maker = await startFakeModelMaker({ status: 200, json: { type: 'message', model: MODEL, usage: { input_tokens: 1000, output_tokens: 1000 } } });
  // the first two have their tools at work at the same time
  let here = 0;
  let bothHere;
  const both = new Promise((r) => (bothHere = r));
  const atTool = () => {
    here += 1;
    if (here === 2) bothHere();
    return within(4000, both, 'waiting for the other tool').catch(() => {}); // what then goes wrong is said below
  };
  const person = new AbortController();
  const [one, two, money, time, stopped, refused] = await Promise.all([
    wholeRun('one', { box: 'finish', atTool }),
    wholeRun('two', { box: 'finish', atTool, platform: 'linux', handing: { out: 'a made-up refusal to hand back' } }),
    wholeRun('money', { box: 'spend', moneyStopUsd: 0.0001 }),
    wholeRun('time', { box: 'hang', timeLimitMs: 1 }),
    wholeRun('stopped', { box: 'hang', signal: person.signal, atBox: () => setTimeout(() => person.abort(), 100) }),
    wholeRun('refused', { box: 'finish', platform: 'linux', handing: { in: 'a made-up refusal to hand over' } }),
  ]);

  const ended = { one: [one, 'finished'], two: [two, 'finished'], money: [money, 'money stop'], time: [time, 'time limit'], stopped: [stopped, 'aborted'] };
  for (const [name, [run, how]] of Object.entries(ended)) {
    assert.equal(run.error, undefined, `${name}: ${run.error?.message}`);
    assert.equal(run.record.ended, how, name);
    assert.ok(existsSync(join(run.toolFolder, LAST_CHANGE)), `${name}: the folder was kept before the tool was ended`);
  }
  assert.ok(money.record.modelUsd > 0, 'the money the tool spent is not in the record');

  assert.equal(new Set([one, two, money, time, stopped, refused].map((run) => run.runId)).size, 6, 'two runs have the same run id');
  for (const [run, other] of [[one, two], [two, one]]) {
    assert.equal(run.record.finished, true, `${run.name}: ${run.record.why}`);
    const made = readdirSync(run.toolFolder).filter((file) => file.startsWith('made-by-'));
    assert.deepEqual(made, [`made-by-${run.name}.txt`], `${run.name}: what tools made in its folder`);
    const source = (from, target) => from.mounts.find((m) => m.target === target).source;
    assert.notEqual(source(run, '/work'), source(other, '/work'), 'two runs work in one folder');
    assert.equal(source(run, '/fullshift/driver.mjs'), join(run.own, 'drivers', 'driver.mjs'), `${run.name} runs with the driver of another`);
  }

  // a folder that changes hands, or does not
  assert.match(two.record.why ?? '', /a made-up refusal to hand back/, 'nobody is told that the folder was not handed back');
  assert.match(refused.error?.message ?? 'no error', /a made-up refusal to hand over/);
  assert.equal(refused.mounts, null, 'the tool was started in a folder it cannot write');

  assert.deepEqual([...shared.containers.keys(), ...shared.networks.keys()], [], 'containers and networks that stay');
  assert.deepEqual(readdirSync(join(work, 'runs')), [], 'folders that stay');
});

// --- what is said to Docker ---

// A docker program that keeps its containers and networks in a file and refuses what the real one refuses.
const DOCKER = (dir) => `import { readFileSync, writeFileSync } from 'node:fs';
const file = ${JSON.stringify(join(dir, 'state.json'))};
const state = JSON.parse(readFileSync(file, 'utf8'));
const argv = process.argv.slice(2);
const what = argv[0] === 'network' ? argv.slice(0, 2).join(' ') : argv[0];
const rest = argv.slice(what.split(' ').length);
const all = (flag) => rest.filter((_, at) => rest[at - 1] === flag);
const refuse = (why) => { console.error(why); process.exit(1); };
const labelled = (list) => list.filter((x) => all('--filter').every((f) => x.labels.some((l) => f === 'label=' + l || f === 'label=' + l.split('=')[0])));
const say = (list) => console.log(list.map((x) => x.name).join('\\n'));
if (state.refuses === what) refuse('a made-up refusal of ' + what);
const named = (name) => state.containers.find((c) => c.name === name) ?? refuse('No such container: ' + name);
if (what === 'version') console.log(state.version);
else if (what === 'create') state.containers.push({ name: all('--name')[0], labels: all('--label'), networks: all('--network'), running: false });
else if (what === 'start') Object.assign(named(rest[0]), { running: true, startedOn: [...named(rest[0]).networks] });
else if (what === 'wait') console.log(state.exitCode);
else if (what === 'ps') say(labelled(state.containers).filter((c) => c.running || rest.includes('-a')));
else if (what === 'rm') for (const name of rest.filter((a) => !a.startsWith('-'))) state.containers.splice(state.containers.indexOf(named(name)), 1);
else if (what === 'network create') state.networks.push({ name: rest.at(-1), labels: all('--label') });
else if (what === 'network connect') named(rest[1]).networks.push(rest[0]);
else if (what === 'network ls') say(labelled(state.networks));
else if (what === 'network rm') {
  for (const name of rest) {
    if (state.containers.some((c) => c.networks.includes(name))) refuse('network ' + name + ' has active endpoints');
    state.networks = state.networks.filter((n) => n.name !== name);
  }
} else refuse('this stand-in does not know ' + what);
writeFileSync(file, JSON.stringify(state));
`;

function dockerProgram(name, state) {
  const dir = folder('docker', name);
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ version: '28.1.0', exitCode: 0, containers: [], networks: [], ...state }));
  writeFileSync(join(dir, 'program.mjs'), DOCKER(dir));
  if (isWin) writeFileSync(join(dir, 'docker.cmd'), `@"${process.execPath}" "%~dp0program.mjs" %*\r\n`);
  else {
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'program.mjs')}" "$@"\n`);
    chmodSync(join(dir, 'docker'), 0o755);
  }
  const env = { PATH: [dir, dirname(process.execPath), ...(isWin ? [] : ['/usr/bin', '/bin'])].join(delimiter), ...(isWin && { SystemRoot: process.env.SystemRoot }) };
  return { env, state: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('All of a run and nothing of another is taken from Docker, a container starts only on all its networks, and a start or a hand-over that fails and a Docker too old are told', { timeout: 30000 }, async () => {
  const runId = 'made-up-run-1';
  const n = names(runId);

  const takingAway = async () => {
    const ofRun = (id) => {
      const { label, tool, gate, chownIn, inner, outer } = names(id);
      return {
        containers: [
          { name: tool, labels: [label], networks: [inner], running: true },
          { name: chownIn, labels: [label], networks: ['none'], running: false },
          { name: gate, labels: [label], networks: [inner, outer], running: false },
        ],
        networks: [inner, outer].map((name) => ({ name, labels: [label] })),
      };
    };
    const [mine, ...others] = [runId, `${runId}2`, 'another-run-3'].map(ofRun);
    const join2 = (runs, kind) => runs.flatMap((run) => run[kind]);
    const docker = dockerProgram('away', { containers: join2([mine, ...others], 'containers'), networks: join2([mine, ...others], 'networks') });
    await removeRun({ runId, env: docker.env });
    const left = docker.state();
    for (const kind of ['containers', 'networks']) assert.deepEqual(left[kind].map((x) => x.name), join2(others, kind).map((x) => x.name), `the ${kind} that are left`);
  };

  const gate = { runId, name: n.gate, image: 'an-image', networks: [n.inner, n.outer] };
  const starting = async () => {
    const docker = dockerProgram('start', {});
    await startContainer({ ...gate, dockerEnv: docker.env });
    assert.deepEqual(docker.state().containers.map((c) => [c.name, c.startedOn]), [[n.gate, [n.inner, n.outer]]], 'the networks a container was on when it started');
  };
  const refusing = async (refuses) => {
    const docker = dockerProgram(`refuses-${refuses.replace(' ', '-')}`, { refuses });
    await assert.rejects(startContainer({ ...gate, dockerEnv: docker.env }), /a made-up refusal/, `Docker refuses ${refuses}, and nobody is told`);
    assert.ok(docker.state().containers.every((c) => !c.running), `Docker refuses ${refuses}, and the container runs`);
  };

  const closedNetwork = async (kind, state, taken) => {
    const docker = dockerProgram(`closed-${kind}`, state);
    const made = createNetwork({ runId, name: n.inner, internal: true, isolated: true, env: docker.env });
    if (taken) await made;
    else await assert.rejects(made, /Docker is too old/, `a Docker that is ${kind}`);
    assert.equal(docker.state().networks.length, taken ? 1 : 0, `a Docker that is ${kind}: the networks made`);
  };

  const handing = async (exitCode) => {
    const docker = dockerProgram(`hand-${exitCode}`, { exitCode });
    const handed = handFolder({ runId, name: n.chownIn, image: 'an-image', folder: work, uid: 1, gid: 1, dockerEnv: docker.env });
    if (exitCode === 0) await handed;
    else await assert.rejects(handed, /could not be handed/, 'chown failed, and nobody is told');
  };

  const lanes = [
    takingAway(), starting(), ...['create', 'network connect', 'start'].map(refusing),
    closedNetwork('new', { version: '28.0.0' }, true), closedNetwork('old', { version: '27.5.1' }, false),
    closedNetwork('silent', { version: '' }, false), closedNetwork('failing', { refuses: 'version' }, false),
    handing(0), handing(1),
  ];
  going.push(...lanes);
  await Promise.all(lanes);
});

// --- the grader and the box program ---

const point = (number, passed = true) => ({ point: number, name: `point ${number}`, passed, reason: 'made up' });
const points = (...list) => `FULLSHIFT_POINTS ${JSON.stringify(list)}`;
const good = points(point(1), point(2), point(3));
const bad = points(point(1, false), point(2, false), point(3, false));

/** Grades with a grader that says these lines and ends with this code; `late` lines come only after its end, as a log may. */
async function graded(name, { says = [], late = [], code = 0, hangs = false }) {
  const started = [];
  let end;
  let logEnd;
  const exit = new Promise((r) => (end = r));
  const closed = new Promise((r) => (logEnd = r));
  const nothing = async () => {};
  const docker = {
    createNetwork: nothing,
    removeRun: nothing,
    startContainer: async (given) => { started.push(given); },
    addressOf: async () => '192.0.2.1',
    followLogs({ name: container, onLine }) {
      const isGate = container.endsWith('-grader-gate');
      setTimeout(() => {
        if (isGate) return onLine(JSON.stringify({ event: 'ready', proxyPort: 8080 }));
        says.forEach(onLine);
        if (!hangs) end(code);
      }, 1);
      return { closed: isGate ? new Promise(() => {}) : closed, stop: nothing };
    },
    async waitExit() {
      const ended = await exit;
      setTimeout(() => {
        late.forEach((line) => docker.onLate(line));
        logEnd();
      }, 50);
      return ended;
    },
    async kill() { end(137); },
  };
  const follow = docker.followLogs;
  docker.followLogs = (given) => {
    if (!given.name.endsWith('-grader-gate')) docker.onLate = given.onLine;
    return follow(given);
  };
  const workDir = folder('grading', name.replaceAll(/\W/g, '-'));
  const result = await within(5000, gradeInContainer({
    runId: 'made-up-run', jobFolder: workDir, toolFolder: workDir, workDir, docker, images, signal: stopAll.signal, limitMs: hangs ? 100 : 60000,
  }), `the grading "${name}"`);
  return { result, env: started.at(-1).env };
}

test('Only a grader that ended well and named each point once gives points, and the tool and the grader are told their way out in small letters too', { timeout: 30000 }, async () => {
  const taken = {
    'all passed': [{ says: ['a test says something', good] }, [true, true, true]],
    'in another order, one failed': [{ says: [points(point(3), point(1), point(2, false))] }, [true, false, true]],
    'the line comes after the end': [{ late: [good] }, [true, true, true]],
  };
  const refused = {
    'no line': { says: ['a test says something'] },
    'the same line twice': { says: [good, good] },
    'a good line in front': { says: [good, bad] },
    'a good line behind': { says: [bad, good] },
    'a good line, but a code of 1': { says: [good], code: 1 },
    'a good line, but ended at its time limit': { says: [good], hangs: true },
    'the third point missing': { says: [points(point(1), point(2))] },
    'the second point twice': { says: [points(point(1), point(2), point(2))] },
    'a fourth point': { says: [points(point(1), point(2), point(3), point(4))] },
    'a point neither passed nor failed': { says: [points(point(1), point(2), { point: 3 })] },
    'a text in place of passed': { says: [points(point(1), point(2), { ...point(3), passed: 'no' })] },
    'cut short': { says: [good.slice(0, -5)] },
  };
  const grader = {};
  await Promise.all([
    ...Object.entries(taken).map(async ([name, [given, wanted]]) => {
      const { result, env } = await graded(name, given);
      assert.deepEqual(result.points?.map((p) => [p.point, p.passed]), wanted.map((passed, at) => [at + 1, passed]), `${name}: ${result.why}`);
      Object.assign(grader, env);
    }),
    ...Object.entries(refused).map(async ([name, given]) => {
      const { result } = await graded(name, given);
      assert.equal(result.points, null, `${name}: points were given`);
      assert.ok(result.why, `${name}: nobody is told why`);
    }),
  ]);
  const WAYS = ['https_proxy', 'http_proxy', 'no_proxy'];
  for (const name of WAYS) {
    assert.ok(grader[name], `the grader is not told ${name}`);
    assert.equal(grader[name.toUpperCase()], grader[name], name);
  }

  // the box program hands on what it was given; Windows knows a name only once, so only the small letters are tried
  const dir = folder('box');
  const connector = join(dir, 'connector.mjs');
  writeFileSync(connector, `const node = process.execPath;
export default {
  start: () => ({ program: node, args: ['-e', "require('fs').writeFileSync('seen.json', JSON.stringify(process.env))"], input: '', closeInput: true }),
  read: () => null, answer: (text) => text,
};\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FULLSHIFT_|(https?|no)_proxy$)/i.test(name)));
  for (const name of WAYS) env[name] = `http://${name.replace('_', '-')}.example.test:9`;
  const child = keep(startProgram(process.execPath, [join(root, 'runner', 'tool-box.mjs'), connector], {
    cwd: dir, env: { ...env, FULLSHIFT_REQUEST: 'the request', FULLSHIFT_LIMIT_MS: '20000', FULLSHIFT_FOLDER: dir },
  }));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d));
  child.stdin.end();
  await new Promise((done) => child.on('close', done));
  assert.ok(existsSync(join(dir, 'seen.json')), output);
  const seen = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'));
  for (const name of WAYS) assert.equal(seen[name], env[name], `the tool is not told ${name}`);
});
