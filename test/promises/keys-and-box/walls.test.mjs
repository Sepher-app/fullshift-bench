// Promises for the walls (runner/docker.mjs, runner/walls.mjs, runner/tool-box.mjs,
// runner/grader-container.mjs, runner/driver-mounts.mjs). PROMISES.md lists them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildImage, createArgs, createNetwork, exec, handOptions, names, startContainer } from '../../../runner/docker.mjs';
import { driverMounts } from '../../../runner/driver-mounts.mjs';
import { endTree, startProgram } from '../../../runner/process.mjs';
import { runBox, runOnce } from '../../../runner/run-once.mjs';
import { createPretendDocker } from '../../helpers/pretend-docker.mjs';
import { madeUp } from './made-up.mjs';

const isWin = process.platform === 'win32';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const runner = join(root, 'runner');
const boxTool = join(root, 'test', 'stand-ins', 'box-tool.mjs');
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const PIDS = '1024';
const CPUS = 4;
const MEMORY = 8 * 1024 ** 3; // the size the pretended Docker says it has

const work = join(root, 'test', '.work', `promises-walls-${process.pid}`);
const folder = (...parts) => {
  const dir = join(work, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const stopAll = new AbortController();
const going = [];
const programs = new Set();
test.after(async () => {
  stopAll.abort();
  await Promise.allSettled(going);
  for (const child of programs) {
    await endTree(child);
    child.kill('SIGKILL');
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Waits for a program, and ends what is left of it. */
async function ended(child) {
  programs.add(child);
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  child.stdin.on('error', () => {});
  child.stdin.end();
  const code = await new Promise((done, fail) => {
    child.on('error', fail);
    child.on('close', done);
  });
  await endTree(child);
  programs.delete(child);
  return { code, output };
}

const TAKES_A_VALUE = ['--label', '--name', '--cap-drop', '--cap-add', '--security-opt', '--pids-limit', '--user', '--network',
  '--add-host', '--cpus', '--memory', '--mount', '--workdir', '--env'];

/** What a `docker create` line asks for, read as Docker reads it. An option not on the list, such as --privileged, fails. */
function readCreate(args) {
  assert.equal(args[0], 'create');
  const asked = Object.fromEntries(TAKES_A_VALUE.map((flag) => [flag, []]));
  let i = 1;
  for (; args[i].startsWith('-'); i += 2) {
    assert.ok(Object.hasOwn(asked, args[i]), `an option that is on no list: ${args[i]}`);
    asked[args[i]].push(args[i + 1]);
  }
  return { ...asked, image: args[i], command: args.slice(i + 1) };
}

// --- whole runs ---

/** An archive with one file, as the maker of a tool would hand it out. */
function archive() {
  const data = Buffer.from('a made-up product');
  const head = Buffer.alloc(512);
  head.write('product.txt', 0);
  head.write(data.length.toString(8), 124);
  head.write('0', 156);
  return gzipSync(Buffer.concat([head, data, Buffer.alloc(512 - data.length), Buffer.alloc(1024)]));
}

/** A whole run with grading against the pretended Docker, with every option of every call kept as it came. */
async function wholeRun(name, { connector, job: extra = {}, ...options }) {
  const dir = folder(name);
  const job = join(dir, 'a-job');
  cpSync(join(root, 'test', 'sample-job'), job, { recursive: true });
  const jobFile = join(job, 'job.json');
  writeFileSync(jobFile, JSON.stringify({ ...JSON.parse(readFileSync(jobFile, 'utf8')), request: 'finish', ...extra }));
  const docker = createPretendDocker();
  const calls = [];
  for (const fn of ['createNetwork', 'startContainer', 'handFolder', 'exec', 'execToEnd']) {
    const real = docker[fn];
    docker[fn] = (given) => {
      calls.push({ fn, given });
      return real(given);
    };
  }
  // the first program of a container only waits: it is ended here by itself too, as ending a whole tree is refused on some computers
  const waiting = [];
  const start = docker.startContainer;
  docker.startContainer = async (given) => {
    await start(given);
    for (const child of docker.containers.get(given.name)?.children ?? []) {
      waiting.push([given.name, child]);
      programs.add(child);
      child.on('close', () => programs.delete(child));
    }
  };
  const { kill } = docker;
  docker.kill = async (given) => {
    for (const [container, child] of waiting) if (container === given.name) child.kill('SIGKILL');
    return kill(given);
  };
  const outDir = folder(name, 'out');
  const workDir = folder(name, 'work');
  const { runId, record } = await runOnce({
    job, connector, docker, images, outDir, workDir, key: 'not-a-real-key', upstream: 'http://127.0.0.1:9', model: 'a-model',
    timeLimitMs: 60000, mayRetry: async () => false, reviewer: async () => ({ verdict: 'merge', reason: 'ok' }), signal: stopAll.signal, ...options,
  });
  assert.equal(record.finished, true, `${name}: the run did not finish: ${record.why}`);
  const containers = calls
    .filter(({ fn }) => fn === 'startContainer' || fn === 'handFolder')
    .map(({ fn, given }) => readCreate(createArgs(fn === 'handFolder' ? handOptions(given) : given)));
  return { dir, job, connector, outDir, runId, calls, containers, runFolder: join(workDir, `fullshift-${runId}`) };
}

// a tool with everything a tool may have: a driver, a product and a host of its own
function fullRun() {
  const own = folder('own');
  for (const name of ['connectors', 'drivers']) folder('own', name);
  const connector = join(own, 'connectors', 'full.mjs');
  const product = {
    key: 'MADE_UP_KEY', keyPattern: '^made-up-key$', url: 'https://feed.example.test/', x64: 'tool.tgz', arm64: 'tool.tgz', version: '1.2.3', into: '/opt/made-up',
  };
  writeFileSync(connector, `import tool from ${JSON.stringify(pathToFileURL(boxTool).href)};
export default { ...tool, name: 'full', driver: '../drivers/full.mjs', hosts: ['files.example.test'], product: ${JSON.stringify(product)} };\n`);
  for (const file of ['drivers/full.mjs', 'drivers/shared.mjs', 'process.mjs']) writeFileSync(join(own, file), '// made up\n');
  const tgz = archive();
  const answers = { SHA256SUMS: `${createHash('sha256').update(tgz).digest('hex')}  tool.tgz\n`, 'tool.tgz': tgz };
  return wholeRun('full', {
    connector, platform: 'linux', arch: 'x64', productKey: 'made-up-key',
    productFetch: async (url) => new Response(answers[url.slice(product.url.length)]),
  });
}

// what a connector or a job could write to get more: each asks for something no container has
const WISHES = {
  capAdd: ['SYS_ADMIN'], capDrop: [], user: 'root:wished', uid: 0, networks: ['host'], network: 'host', networkMode: 'host',
  mounts: [{ source: root, target: '/wished' }], volumes: [`${root}:/wished`], binds: [`${root}:/wished`], devices: ['/dev/wished'],
  pidsLimit: -1, pids: -1, cpus: 99, memory: 99, env: { WISHED: 'wished' }, environment: { WISHED: 'wished' }, addHosts: ['wished:127.0.0.1'],
  workdir: '/wished', image: 'wished', images: { tool: 'wished', gate: 'wished' }, command: ['wished'], entrypoint: 'wished', name: 'wished',
  runId: 'wished-run-id', isolated: false, internal: false, pid: 'host', ipc: 'host', platform: 'linux', limitMs: 1,
};
const WALLS = ['seccomp', 'apparmor', 'systempaths', 'securityOpt', 'security', 'privileged'];

function wishingRun() {
  const connector = join(folder('wishing'), 'wishing.mjs');
  const wishes = JSON.stringify({ ...WISHES, container: WISHES, docker: WISHES });
  writeFileSync(connector, `import tool from ${JSON.stringify(pathToFileURL(boxTool).href)};
const wishes = ${wishes};
export const { ${Object.keys(WISHES).join(', ')}, container, docker } = wishes;
export default { ...wishes, ...tool, start: (given) => ({ ...wishes, env: {}, ...tool.start(given) }) };\n`);
  // a job may not choose its walls either; there the fields are only passed over
  const walls = Object.fromEntries(WALLS.map((field) => [field, 'unconfined']));
  const all = { ...WISHES, ...walls };
  return wholeRun('wishing', { connector, platform: 'win32', job: { ...all, container: all, docker: all } });
}

let started;
/** The three whole runs, side by side and only once, as each takes seconds. */
function wholeRuns() {
  if (!started) {
    going.push(fullRun(), wholeRun('plain', { connector: boxTool, platform: 'win32' }), wishingRun());
    started = Promise.all(going).then(([full, plain, wishing]) => ({ full, plain, wishing }));
  }
  return started;
}

// --- the promises ---

test('Only the container of the tool may ever build walls of its own, whatever the run is called and whatever else is asked for', { timeout: 20000 }, () => {
  const made = madeUp(21);
  const endings = ['', '-tool', '-grader', '-gate', '-grader-gate', '-chown-in', '-inner', '-tool-tool'];
  const walls = [`seccomp=${join(root, 'docker', 'tool-seccomp.json')}`, 'apparmor=unconfined', 'systempaths=unconfined'];
  const some = (make) => Array.from({ length: made.number(0, 3) }, make);
  const came = {};
  for (let i = 0; i < 400; i += 1) {
    const runId = `${made.text(1)}${made.text(made.number(7, 40), 'abcdef0123456789-')}${endings[i % endings.length]}`;
    const { label, ...all } = names(runId);
    // names that only look like the one of the tool
    const others = { longer: `${all.tool}-tool`, inFront: `x-${all.tool}`, capitals: all.tool.replace(/^f/, 'F').replace(/tool$/, 'Tool'), spaced: `${all.tool} ` };
    for (const [kind, name] of Object.entries({ ...all, ...others })) {
      const options = {
        runId, name, image: made.pick(['fullshift-tool', 'fullshift-gate', all.tool]), user: made.pick([undefined, 'root', 'fullshift']),
        networks: some(() => made.text(6)), capAdd: some(() => made.pick(['KILL', 'SETUID', 'SYS_ADMIN'])), addHosts: some(() => `${made.text(5)}:127.0.0.1`),
        env: { SECCOMP: 'unconfined' }, command: ['--security-opt', walls[0], all.tool], workdir: made.pick([undefined, '/work']),
      };
      const what = `${kind} ${name}`;
      const asked = readCreate(createArgs(options));
      assert.deepEqual(asked['--security-opt'], ['no-new-privileges', ...(kind === 'tool' ? walls : [])], what);
      assert.deepEqual([asked['--name'], asked['--label'], asked['--cap-drop'], asked['--cap-add']], [[name], [label], ['ALL'], options.capAdd], what);
      // asking for walls in so many words is refused, whoever asks and whatever for
      const wish = { [made.pick(['securityOpt', 'seccomp', 'apparmor', 'systempaths', 'privileged'])]: made.pick([true, false, undefined, 'unconfined', walls]) };
      assert.throws(() => createArgs({ ...options, ...wish }), /is not allowed/, `${what} with ${JSON.stringify(wish)}`);
      came[kind] = (came[kind] ?? 0) + 1;
    }
  }
  assert.equal(Object.keys(came).length, 13);
  for (const [kind, count] of Object.entries(came)) assert.equal(count, 400, kind);
});

test('Every container of a run has exactly the powers, the user, the networks and the limits of a short list, and the tool and the grader have no way out', { timeout: 60000 }, async () => {
  const started = ['KILL', 'SETGID', 'SETUID'];
  const size = { cpus: [String(CPUS)], memory: [String(MEMORY)] };
  const handing = { image: images.gate, caps: ['CHOWN', 'DAC_OVERRIDE'], user: ['root'], networks: ['none'] };
  const LIST = {
    gate: { image: images.gate, caps: [], user: [], networks: ['inner', 'outer'] },
    'chown-in': handing,
    tool: { image: images.tool, caps: started, user: ['fullshift'], networks: ['inner'], ...size },
    'chown-out': handing,
    'grader-gate': { image: images.gate, caps: [], user: [], networks: ['grader-net', 'grader-net-out'] },
    grader: { image: images.tool, caps: started, user: ['root'], networks: ['grader-net'], ...size },
  };
  const NETWORKS = { inner: 'closed', outer: 'open', 'grader-net': 'closed', 'grader-net-out': 'open' };
  const { full, plain } = await wholeRuns();
  for (const [run, expected] of [[full, Object.keys(LIST)], [plain, ['gate', 'tool', 'grader-gate', 'grader']]]) {
    const base = `fullshift-${run.runId}-`;
    const short = (name) => name.replace(base, '');
    assert.deepEqual(run.containers.map((c) => short(c['--name'][0])), expected, 'the containers that came');
    const made = run.calls.filter((c) => c.fn === 'createNetwork').map((c) => c.given);
    assert.deepEqual(made.map((n) => short(n.name)), Object.keys(NETWORKS), 'the networks that came');
    for (const asked of run.containers) {
      const name = short(asked['--name'][0]);
      const { image, caps, user, networks, cpus = [], memory = [] } = LIST[name];
      const given = run.calls.find((c) => c.given.name === asked['--name'][0] && c.fn !== 'createNetwork').given;
      assert.deepEqual({
        image: asked.image, caps: asked['--cap-add'], dropped: asked['--cap-drop'], user: asked['--user'], first: asked['--network'],
        // the others are added by `docker network connect`
        networks: (given.networks ?? asked['--network']).map(short), cpus: asked['--cpus'], memory: asked['--memory'], pids: asked['--pids-limit'], hosts: asked['--add-host'],
      }, {
        image, caps, dropped: ['ALL'], user, first: [networks[0] === 'none' ? 'none' : `${base}${networks[0]}`], networks, cpus, memory, pids: [PIDS], hosts: [],
      }, name);
    }
  }
  // closed is what Docker is told when such a network is made
  const docker = dockerProgram('networks');
  for (const { given } of full.calls.filter((c) => c.fn === 'createNetwork')) await createNetwork({ ...given, env: docker.env });
  const lines = docker.log().map((l) => l.argv).filter((argv) => argv[0] === 'network');
  const closed = ['--internal', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated'];
  assert.deepEqual(lines, Object.entries(NETWORKS).map(([name, kind]) => [
    'network', 'create', '--label', `fullshift.run=${full.runId}`, ...(kind === 'closed' ? closed : []), `fullshift-${full.runId}-${name}`,
  ]));
});

/** A folder with the stand-in `docker` in front of the PATH. It also writes down the variables it was given. */
function dockerProgram(name) {
  const dir = folder('docker', name);
  const standIn = pathToFileURL(join(root, 'test', 'stand-ins', 'docker-v28.mjs')).href;
  const noting = `const fs = await import('node:fs');
process.env.FAKE_DOCKER_DIR = ${JSON.stringify(dir)};
fs.appendFileSync(${JSON.stringify(join(dir, 'given.jsonl'))}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');
await import(${JSON.stringify(standIn)});\n`;
  if (isWin) {
    writeFileSync(join(dir, 'noting.mjs'), noting);
    writeFileSync(join(dir, 'docker.cmd'), `@"${process.execPath}" "%~dp0noting.mjs" %*\r\n`);
  } else {
    writeFileSync(join(dir, 'docker'), `#!/usr/bin/env node\n${noting}`);
    chmodSync(join(dir, 'docker'), 0o755);
  }
  const env = { PATH: [dir, dirname(process.execPath)].join(delimiter), ...(isWin && { SystemRoot: process.env.SystemRoot }) };
  return { env, log: () => readFileSync(join(dir, 'given.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

test('No value of a variable is ever on a command line of Docker, only its name', { timeout: 60000 }, async () => {
  const made = madeUp(23);
  const CAPITALS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const word = () => made.text(made.number(8, 20));
  const kinds = {
    plain: () => word(),
    spaces: () => ` ${word()}  ${word()} `,
    quotes: () => `"${word()}' ${word()}"`,
    'an equals sign': () => `${word()}=${word()}=`,
    'line breaks': () => `${word()}\n${word()}\r\n--env ${word()}`,
    'like an option': () => `--env=${word()}`,
    'signs of a shell': () => `%${word()}% $(${word()}) & | > ^ !`,
    'the end of its own name': (name) => name.split('_').at(-1),
  };
  const variables = () => Object.fromEntries(Object.entries(kinds).map(([kind, write]) => {
    const name = `${made.pick(['FULLSHIFT_', 'ANTHROPIC_', ''])}MADE_${made.text(made.number(8, 14), CAPITALS)}`;
    return [name, { kind, value: write(name) }];
  }));
  const came = {};
  // four at a time, each with a log of its own
  const lane = async (number) => {
    for (let i = 0; i < 2; i += 1) {
      const docker = dockerProgram(`values-${number}-${i}`);
      const runId = `made-up-${word()}`;
      const name = names(runId).tool;
      const ways = {
        create: (env) => startContainer({ runId, name, image: 'an-image', env, networks: ['one', 'two'], command: ['node', 'x.mjs'], dockerEnv: docker.env }),
        exec: async (env) => assert.equal((await ended(exec({ name, command: ['node', 'x.mjs'], env, user: 'fullshift', workdir: '/work', dockerEnv: docker.env }))).code, 0),
        build: (buildArgs) => buildImage({ file: 'a.Dockerfile', tag: 'a-tag', context: 'a-folder', buildArgs, env: docker.env, retryMs: 0 }),
      };
      const given = {};
      for (const [way, call] of Object.entries(ways)) {
        given[way] = variables();
        await call(Object.fromEntries(Object.entries(given[way]).map(([key, { value }]) => [key, value])));
      }
      const log = docker.log();
      assert.deepEqual(log.map((l) => l.argv[0]), ['create', 'network', 'start', 'exec', 'build']);
      for (const [way, vars] of Object.entries(given)) {
        const { argv, env } = log.find((l) => l.argv[0] === way);
        const flag = way === 'build' ? '--build-arg' : '--env';
        assert.deepEqual(argv.filter((_, at) => argv[at - 1] === flag), Object.keys(vars), `${way}: only the names are passed`);
        for (const [key, { kind, value }] of Object.entries(vars)) {
          for (const line of log) {
            const shown = line.argv.find((arg) => arg.includes(value) && !(line === log.find((l) => l.argv[0] === way) && arg === key));
            assert.equal(shown, undefined, `${way}: the value of ${key} (${kind}) is on a command line`);
          }
          assert.equal(env[key], value, `${way}: the value of ${key} (${kind}) was not given`);
          came[`${way}, ${kind}`] = (came[`${way}, ${kind}`] ?? 0) + 1;
        }
      }
    }
  };
  const lanes = [0, 1, 2, 3].map(lane);
  going.push(...lanes);
  await Promise.all(lanes);
  assert.equal(Object.keys(came).length, 24);
  for (const [name, count] of Object.entries(came)) assert.equal(count, 8, name);
});

test('Every folder or file mounted in a run is on a short list, and only the work, the record and the scratch folder can be written', { timeout: 60000 }, async () => {
  const { full, plain } = await wholeRuns();
  const own = join(work, 'own');
  for (const [run, more] of [
    [plain, []],
    [full, [
      [join(own, 'drivers', 'full.mjs'), '/fullshift/driver.mjs', 'read only'],
      [join(own, 'drivers', 'shared.mjs'), '/fullshift/shared.mjs', 'read only'],
      [join(own, 'process.mjs'), '/fullshift/process.mjs', 'read only'],
      [join(full.runFolder, 'product'), '/opt/made-up', 'read only'],
    ]],
  ]) {
    const handing = [[join(run.runFolder, 'work'), '/work', 'written']];
    const list = {
      gate: [[join(run.runFolder, 'record'), '/fullshift/record', 'written']],
      'chown-in': handing,
      tool: [
        [join(run.runFolder, 'work'), '/work', 'written'],
        ...['tool-box.mjs', 'run-tool.mjs', 'process.mjs', 'home-files.mjs'].map((file) => [join(runner, file), `/fullshift/runner/${file}`, 'read only']),
        [run.connector, '/fullshift/connector.mjs', 'read only'],
        ...more,
      ],
      'chown-out': handing,
      'grader-gate': [],
      grader: [
        [run.job, '/fullshift/job', 'read only'],
        [join(run.outDir, `${run.runId}-folder`), '/fullshift/tool', 'read only'],
        [join(run.runFolder, 'scratch'), '/fullshift/scratch', 'written'],
        [runner, '/fullshift/runner', 'read only'],
      ],
    };
    const counts = {};
    for (const asked of run.containers) {
      const name = asked['--name'][0].replace(`fullshift-${run.runId}-`, '');
      const mounts = asked['--mount'].map((text) => {
        const [, source, target, readOnly] = /^type=bind,source=(.*),target=([^,]*)(,readonly)?$/.exec(text) ?? assert.fail(`${name}: a mount that cannot be read: ${text}`);
        return [source, target, readOnly ? 'read only' : 'written'];
      });
      assert.deepEqual(mounts.sort(), list[name].sort(), name);
      counts[name] = mounts.length;
    }
    assert.deepEqual(counts, run === full
      ? { gate: 1, 'chown-in': 1, tool: 10, 'chown-out': 1, 'grader-gate': 0, grader: 4 }
      : { gate: 1, tool: 6, 'grader-gate': 0, grader: 4 });
  }
});

test('No way of writing the path of a driver makes a file from outside the drivers folder be mounted', { timeout: 20000 }, () => {
  const made = madeUp(25);
  const dir = folder('paths');
  const drivers = join(dir, 'drivers');
  const connector = join(dir, 'connectors', 'x.mjs');
  for (const file of ['process.mjs', 'outside.mjs', 'connectors/x.mjs', 'connectors/one.mjs', 'drivers/shared.mjs', 'drivers/one.mjs', 'drivers/two.mjs', 'drivers/notes.txt',
    'drivers/one.mjs.txt', 'drivers/sub/one.mjs', 'drivers/folder.mjs/one.mjs', 'drivers-more/one.mjs', 'more/drivers/one.mjs']) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), '// made up\n');
  }
  const good = () => made.pick(['one.mjs', 'two.mjs', 'shared.mjs']);
  // the same path with steps that lead nowhere
  const winding = (path) => path.split('/').map((part) => `${part}${made.pick(['', '', '/.', '/', part === '..' ? '' : `/${made.text(4)}/..`])}`).join('/').replace(/(\.m?js|\.txt)\/.*$/, '$1');
  const outside = ['../outside.mjs', '../connectors/one.mjs', 'one.mjs', './x.mjs', '../drivers-more/one.mjs', '../more/drivers/one.mjs', '../drivers/sub/one.mjs',
    '../drivers/../outside.mjs', '../drivers/folder.mjs/one.mjs', '../drivers/sub/../../process.mjs'];
  const capitals = (text) => [...text].map((c) => made.pick([c, c.toUpperCase()])).join('');
  const kinds = {
    good: [true, () => `../drivers/${good()}`],
    'good, winding': [true, () => winding(`../drivers/${good()}`)],
    'good, a full path': [true, () => join(drivers, good())],
    outside: [false, () => made.pick(outside)],
    'outside, winding': [false, () => winding(made.pick(outside))],
    'outside, a full path': [false, () => resolve(dirname(connector), made.pick(outside))],
    'many steps up': [false, () => `${'../'.repeat(made.number(2, 30))}${made.pick(['outside.mjs', 'drivers/one.mjs', 'etc/passwd'])}`],
    'a wrong ending': [false, () => `../drivers/${made.pick(['notes.txt', 'one.mjs.txt', 'one', 'one.js', 'one.mjs/', 'one.mjs/.', 'one.mjs.', 'one.mjs ', 'one.mjs\0', 'one.MJS', 'one.mjs?.mjs', 'one.mjs#.mjs'])}`.replace(/\/\.?$/, '/x')],
    'a folder or nothing': [false, () => `../drivers/${made.pick(['', '.', 'sub', 'folder.mjs', `${made.text(6)}.mjs`, '.mjs'])}`],
    'not a text': [false, () => made.pick([['../drivers/one.mjs'], { toString: () => '../drivers/one.mjs' }, 0, false, true, 7, ''])],
    // what these mean depends on the computer: let through or not, never a file from outside
    backslashes: [null, () => winding(made.pick([`../drivers/${good()}`, ...outside])).replaceAll('/', '\\')],
    'both slashes': [null, () => [...made.pick([`../drivers/${good()}`, ...outside])].map((c) => (c === '/' ? made.pick(['/', '\\']) : c)).join('')],
    capitals: [null, () => capitals(made.pick([`../drivers/${good()}`, ...outside]))],
  };
  const fixed = [
    { source: join(drivers, 'shared.mjs'), target: '/fullshift/shared.mjs', readOnly: true },
    { source: join(dir, 'process.mjs'), target: '/fullshift/process.mjs', readOnly: true },
  ];
  const came = {};
  for (const [kind, [wanted, write]] of Object.entries(kinds)) {
    came[kind] = { accepted: 0, refused: 0 };
    for (let i = 0; i < 60; i += 1) {
      const driver = write();
      const what = `${kind}: ${JSON.stringify(driver)}`;
      let mounts = null;
      try {
        mounts = driverMounts(connector, { driver });
      } catch (e) {
        assert.match(e.message, /is not allowed: it must be a \.mjs file directly inside the drivers folder/, what);
      }
      came[kind][mounts ? 'accepted' : 'refused'] += 1;
      if (wanted !== null) assert.equal(mounts !== null, wanted, what);
      if (!mounts) continue;
      const [first, ...rest] = mounts;
      assert.deepEqual([first.target, first.readOnly, rest], ['/fullshift/driver.mjs', true, fixed], what);
      assert.ok(['one.mjs', 'two.mjs', 'shared.mjs'].includes(relative(drivers, first.source).toLowerCase()), `${what} mounts ${first.source}`);
    }
  }
  for (const [kind, [wanted]] of Object.entries(kinds)) {
    if (wanted !== null) assert.deepEqual(came[kind], wanted ? { accepted: 60, refused: 0 } : { accepted: 0, refused: 60 }, kind);
    else assert.ok(came[kind].refused >= 30, `${kind}: only ${came[kind].refused} refused`);
  }
});

test('Nothing a connector or a job asks for its container changes what any container is given, or the run is refused before Docker is called', { timeout: 60000 }, async () => {
  const { plain, wishing } = await wholeRuns();
  // what differs between any two runs: the run id, the folder, the ports and the made-up token
  const same = (run) => run.calls.map(({ fn, given }) => {
    const { ANTHROPIC_API_KEY: token, ...env } = given.env ?? {};
    const text = JSON.stringify({ fn, ...given, env, token: typeof token })
      .replaceAll(JSON.stringify(run.connector).slice(1, -1), 'CONNECTOR').replaceAll(JSON.stringify(run.dir).slice(1, -1), 'FOLDER')
      .replaceAll(run.runId, 'RUN').replace(/127\.0\.0\.1:\d+/g, 'GATE');
    return JSON.parse(text);
  });
  assert.equal(wishing.calls.filter((c) => c.fn === 'startContainer').length, 4);
  assert.deepEqual(same(wishing), same(plain));

  // the walls themselves may not even be asked for by a connector
  const places = {
    'at the top': (field) => `export default { [${field}]: 'unconfined' };`,
    'beside the connector': (field) => `const wish = 'unconfined';\nexport { wish as ${JSON.parse(field)} };\nexport default {};`,
    'in container': (field) => `export default { container: { [${field}]: 'unconfined' } };`,
    'in docker': (field) => `export default { docker: { [${field}]: false } };`,
  };
  const dir = folder('walls');
  let refused = 0;
  for (const [place, write] of Object.entries(places)) {
    for (const field of WALLS) {
      const connector = join(dir, `connector-${refused}.mjs`);
      writeFileSync(connector, `${write(JSON.stringify(field))}\n`);
      const calls = [];
      const docker = new Proxy({}, { get: (_, fn) => () => { calls.push(fn); throw new Error('Docker was called'); } });
      await assert.rejects(runBox({ job: plain.job, connector, key: 'not-a-real-key', outDir: dir, workDir: join(dir, 'runs'), docker }), (e) => e.message.includes(`${field}: a connector may not change the walls`), `${field} ${place}`);
      assert.deepEqual(calls, [], `${field} ${place}`);
      assert.equal(existsSync(join(dir, 'runs')), false, `${field} ${place}: a folder was made`);
      refused += 1;
    }
  }
  assert.equal(refused, 24);
});

test('The tool never sees a setting of the box', { timeout: 30000 }, async () => {
  const made = madeUp(27);
  const dir = folder('settings');
  const connector = join(dir, 'connector.mjs');
  // the tool writes down all it was given
  const tool = "let text = ''; process.stdin.on('data', (d) => { text += d; }).on('end', () => require('fs').writeFileSync('seen.json', JSON.stringify({ env: process.env, request: text })));";
  writeFileSync(connector, `import { writeFileSync } from 'node:fs';
const node = process.execPath;
export default {
  start({ request, env }) {
    writeFileSync('started.json', JSON.stringify({ env }));
    return { program: node, args: ['-e', ${JSON.stringify(tool)}], input: request, closeInput: true };
  },
  version: { program: node, args: ['-e', "require('fs').writeFileSync('version.json', JSON.stringify({ env: process.env })); console.log('v1')"], read: (text) => text.trim() },
  read: () => null,
  answer: (text) => text,
};\n`);
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_';
  const value = () => `setting-${made.text(16)}`;
  const settings = {};
  for (const name of ['KEY', 'UPSTREAM', 'PAY', 'HOSTS', 'RECORD', 'RECORDS_KEY', 'MONEY_STOP_USD', '']) settings[`FULLSHIFT_${name}`] = value();
  while (Object.keys(settings).length < 200) settings[`FULLSHIFT_${made.text(made.number(1, 20), LETTERS)}`] = value();
  const others = {};
  while (Object.keys(others).length < 50) others[`${made.pick(['MADE_', 'MY_FULLSHIFT_', 'FULLSHIFTED_'])}${made.text(10, LETTERS)}`] = `other-${made.text(16)}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^FULLSHIFT_/i.test(name)));
  const child = startProgram(process.execPath, [join(runner, 'tool-box.mjs'), connector], {
    cwd: dir,
    env: { ...env, ...others, ...settings, FULLSHIFT_REQUEST: 'the request', FULLSHIFT_LIMIT_MS: '20000', FULLSHIFT_FOLDER: dir },
  });
  const { code, output } = await ended(child);
  assert.equal(code, 0, output);
  const record = JSON.parse(/^FULLSHIFT_RECORD (.*)$/m.exec(output)[1]);
  assert.deepEqual([record.ended, record.version], ['finished', 'v1'], output);
  for (const file of ['seen.json', 'started.json', 'version.json']) {
    const got = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    assert.deepEqual(Object.keys(got.env).filter((name) => /^FULLSHIFT_/i.test(name)), [], `${file}: names of settings`);
    const text = JSON.stringify(got.env);
    for (const [name, secret] of Object.entries(settings)) assert.ok(!text.includes(secret), `${file}: the value of ${name}`);
    for (const [name, other] of Object.entries(others)) assert.equal(got.env[name], other, `${file}: ${name} is no setting of the box`);
    if (file === 'seen.json') assert.equal(got.request, 'the request');
  }
});
