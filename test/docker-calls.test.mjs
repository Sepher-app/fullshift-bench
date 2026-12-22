import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loaded inside each test so a missing module fails each test, not the whole file.
const docker = () => import('../runner/docker.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '.work', `docker-calls-${process.pid}`);
const isWin = process.platform === 'win32';
const script = path.join(here, 'stand-ins', 'docker-cli.mjs');
const RUN = 'abcd1234-run-one';
const OTHER = 'zzzz9999-run-two';
const SECRET = 'sk-ant-secret-value-12345';

after(() => fs.rmSync(root, { recursive: true, force: true }));

let n = 0;
// A fresh folder with a `docker` program on its PATH, a log and a state file.
function setup(state = { containers: [], networks: [] }, withDocker = true) {
  const dir = path.join(root, `case${n++}`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  if (withDocker) {
    if (isWin) {
      fs.writeFileSync(path.join(bin, 'docker.cmd'), `@echo off\r\nset "FAKE_DOCKER_DIR=${dir}"\r\n"${process.execPath}" "${script}" %*\r\n`);
    } else {
      const file = path.join(bin, 'docker');
      fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.env.FAKE_DOCKER_DIR = ${JSON.stringify(dir)};\nawait import(${JSON.stringify(script)});\n`);
      fs.chmodSync(file, 0o755);
    }
  }
  const env = { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), ANTHROPIC_API_KEY: SECRET, FULLSHIFT_TOKEN: SECRET };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const file = (f) => path.join(dir, f);
  return {
    env,
    log: () => (fs.existsSync(file('log.jsonl')) ? fs.readFileSync(file('log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    state: () => JSON.parse(fs.readFileSync(file('state.json'), 'utf8')),
  };
}

test('a container is made with its variable names on the command line and its values only in the docker program environment', async () => {
  const d = setup();
  const { startContainer } = await docker();
  await startContainer({
    runId: RUN, name: `fullshift-${RUN}-gate`, image: 'fullshift-gate', networks: ['n-in', 'n-out'],
    env: { ANTHROPIC_API_KEY: SECRET }, mounts: [], workdir: '/work', command: ['node', 'x.mjs'], dockerEnv: d.env,
  });
  const calls = d.log();
  assert.ok(calls.length > 0);
  for (const c of calls) assert.ok(!c.argv.join(' ').includes(SECRET), `value on a command line: ${c.argv.join(' ')}`);
  const create = calls.find((c) => c.argv[0] === 'create');
  assert.ok(create.argv.includes('ANTHROPIC_API_KEY'), 'the name is passed');
  assert.ok(create.env.includes('ANTHROPIC_API_KEY'), 'the value travels in the docker program environment');
});

test('every network and container made carries the run label and a name with the run id', async () => {
  const d = setup();
  const { createNetwork, startContainer, names } = await docker();
  assert.equal(names(RUN).label, `fullshift.run=${RUN}`);
  await createNetwork({ runId: RUN, name: `fullshift-${RUN}-inner`, internal: true, env: d.env });
  await startContainer({ runId: RUN, name: `fullshift-${RUN}-tool`, image: 'fullshift-tool', networks: [`fullshift-${RUN}-inner`], env: {}, mounts: [], workdir: '/work', command: ['true'], dockerEnv: d.env });
  const s = d.state();
  assert.equal(s.networks.length, 1);
  assert.equal(s.containers.length, 1);
  for (const x of [...s.networks, ...s.containers]) {
    assert.ok(x.labels.includes(`fullshift.run=${RUN}`), `no label on ${x.name}`);
    assert.ok(x.name.includes(RUN), `no run id in ${x.name}`);
  }
  assert.ok(d.log().find((c) => c.argv[0] === 'network' && c.argv[1] === 'create').argv.includes('--internal'));
});

test('removeRun removes the own containers and networks and leaves those of another run and those without a label', async () => {
  const label = `fullshift.run=${RUN}`;
  const d = setup({
    containers: [
      { name: `fullshift-${RUN}-tool`, labels: [label] },
      { name: `fullshift-${OTHER}-tool`, labels: [`fullshift.run=${OTHER}`] },
      { name: `fullshift-${RUN}-nolabel`, labels: [] },
    ],
    networks: [
      { name: `fullshift-${RUN}-inner`, labels: [label] },
      { name: `fullshift-${OTHER}-inner`, labels: [`fullshift.run=${OTHER}`] },
    ],
  });
  const { removeRun } = await docker();
  await removeRun({ runId: RUN, env: d.env });
  await removeRun({ runId: RUN, env: d.env }); // safe twice
  const s = d.state();
  assert.deepEqual(s.containers.map((c) => c.name).sort(), [`fullshift-${OTHER}-tool`, `fullshift-${RUN}-nolabel`].sort());
  assert.deepEqual(s.networks.map((c) => c.name), [`fullshift-${OTHER}-inner`]);
});

test('a bad run id is refused before docker is called', async () => {
  const d = setup();
  const { names, createNetwork, removeRun } = await docker();
  for (const bad of ['', 'short', 'UPPERCASE-run-id', '-leading-dash-id', 'has space in it', '../escape/path']) {
    assert.throws(() => names(bad), `names accepted ${bad}`);
    await assert.rejects(async () => createNetwork({ runId: bad, name: 'x', internal: true, env: d.env }));
    await assert.rejects(async () => removeRun({ runId: bad, env: d.env }));
  }
  assert.equal(d.log().length, 0);
});

test('a container gets a processor limit only when one is asked for', async () => {
  const d = setup();
  const { startContainer } = await docker();
  const base = { runId: RUN, image: 'fullshift-tool', networks: [], env: {}, command: ['true'], dockerEnv: d.env };
  await startContainer({ ...base, name: `fullshift-${RUN}-tool`, cpus: 2 });
  await startContainer({ ...base, name: `fullshift-${RUN}-gate` });
  const [withCpus, without] = d.log().filter((c) => c.argv[0] === 'create');
  assert.equal(withCpus.argv[withCpus.argv.indexOf('--cpus') + 1], '2');
  assert.ok(!without.argv.includes('--cpus'));
});

test('a command run in a container gives back what it printed, and a wait gives back the exit code', async () => {
  const d = setup();
  const { execToEnd, waitExit } = await docker();
  const r = await execToEnd({ name: `fullshift-${RUN}-tool`, command: ['x'], dockerEnv: d.env });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), 'exec-output');
  assert.equal(await waitExit({ name: `fullshift-${RUN}-tool`, dockerEnv: d.env }), 7);
});

test('isAvailable is true with a working docker and false when the program is missing', async () => {
  const { isAvailable } = await docker();
  const yes = setup();
  const no = setup(undefined, false);
  assert.equal(await isAvailable({ env: yes.env }), true);
  assert.equal(await isAvailable({ env: no.env }), false);
});
