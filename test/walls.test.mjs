import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { createArgs, names } from '../runner/docker.mjs';
import { runBox } from '../runner/run-once.mjs';
import { readJob } from '../runner/job.mjs';

const RUN = 'abcd1234-walls-one';
const work = resolve('test', '.work', `walls-${process.pid}`);
mkdirSync(work, { recursive: true });
after(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

const n = names(RUN);
const SEECCOMP_FILE = resolve('docker', 'tool-seccomp.json');

function pairs(args) {
  const out = [];
  args.forEach((a, i) => { if (a === '--security-opt') out.push(args[i + 1]); });
  return out;
}

const containers = [
  ['the tool', n.tool, true],
  ['the gate', n.gate, false],
  ['the grader', n.grader, false],
  ['the grader gate', n.graderGate, false],
  ['an inner-run stand-in', `fullshift-${RUN}-maker`, false],
];

test('only the tool container gets the three wall settings; every container keeps no powers, no new powers and a limit on programs', () => {
  for (const [what, name, isTool] of containers) {
    const args = createArgs({ runId: RUN, name, image: 'x', capAdd: ['SETUID'] });
    const opts = pairs(args);
    assert.equal(opts[0], 'no-new-privileges', `${what}: no-new-privileges must be the first security option`);
    assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL', what);
    assert.ok(Number(args[args.indexOf('--pids-limit') + 1]) > 0, what);
    if (isTool) {
      assert.deepEqual(opts.slice(1), [`seccomp=${SEECCOMP_FILE}`, 'apparmor=unconfined', 'systempaths=unconfined'], what);
      const path = opts[1].slice('seccomp='.length);
      assert.ok(isAbsolute(path), 'the seccomp path must be a full path');
    } else {
      assert.deepEqual(opts, ['no-new-privileges'], `${what} must keep Docker's defaults`);
    }
  }
});

test('an option that tries to set a wall setting is refused by its name', () => {
  for (const field of ['securityOpt', 'seccomp', 'apparmor', 'systempaths', 'privileged']) {
    for (const name of [n.tool, n.grader]) {
      assert.throws(
        () => createArgs({ runId: RUN, name, image: 'x', [field]: field === 'privileged' ? true : 'unconfined' }),
        new RegExp(field),
        `${field} on ${name}`,
      );
    }
  }
});

test('a connector that exports a wall setting is refused by name before any docker call', async () => {
  const job = join(work, 'a-job');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  for (const field of ['seccomp', 'apparmor', 'systempaths', 'securityOpt', 'security', 'privileged']) {
    const file = join(work, `wall-connector-${field}.mjs`);
    writeFileSync(file, `export default { name: 'wall-probe', ${field}: 'unconfined' };\n`);
    const calls = [];
    const docker = new Proxy({}, { get: (_, fn) => (...a) => { calls.push(String(fn)); throw new Error('docker was called'); } });
    await assert.rejects(
      runBox({ job, connector: file, key: 'sk-test-' + 'c'.repeat(24), model: 'm', outDir: join(work, 'out'), workDir: join(work, 'w'), docker }),
      (e) => new RegExp(field).test(e.message) && /wall-probe|wall-connector/.test(e.message),
      field,
    );
    assert.deepEqual(calls, [], `${field}: docker was called`);
  }
});

test('a connector with empty container and docker fields is not refused for walls', async () => {
  const job = join(work, 'a-job-null');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const file = join(work, 'null-fields-connector.mjs');
  writeFileSync(file, "export default { name: 'null-fields', container: null, docker: 'text' };\n");
  const docker = new Proxy({}, { get: () => () => { throw new Error('docker was called'); } });
  await assert.rejects(
    runBox({ job, connector: file, key: 'sk-test-' + 'c'.repeat(24), model: 'm', outDir: join(work, 'out2'), workDir: join(work, 'w2'), docker }),
    (e) => e.message === 'docker was called',
  );
});

test('a job.json with a wall field cannot change what the grader container gets', () => {
  const job = join(work, 'job-with-wall');
  cpSync(resolve('test', 'sample-job'), job, { recursive: true });
  const file = join(job, 'job.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), seccomp: 'unconfined', securityOpt: ['seccomp=unconfined'], privileged: true }));
  let spec;
  try {
    spec = readJob(job);
  } catch {
    return; // refused: also fine
  }
  const args = createArgs({ runId: RUN, name: n.grader, image: 'x', ...spec, folder: undefined });
  assert.deepEqual(pairs(args), ['no-new-privileges']);
});

test('for every container name the docker create arguments keep the dropped powers, the limits, the mounts and the user as asked', () => {
  for (const [what, name] of containers) {
    const args = createArgs({
      runId: RUN, name, image: 'img', user: 'fullshift', capAdd: ['KILL', 'SETGID'], pidsLimit: 77,
      memory: 1000, cpus: 2, workdir: '/work', command: ['node', '-v'], networks: ['net-a'],
      mounts: [{ source: '/a', target: '/b', readOnly: true }, { source: '/c', target: '/d' }],
    });
    const after = (flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
    assert.deepEqual(after('--cap-drop'), ['ALL'], what);
    assert.deepEqual(after('--cap-add'), ['KILL', 'SETGID'], what);
    assert.deepEqual(after('--pids-limit'), ['77'], what);
    assert.deepEqual(after('--user'), ['fullshift'], what);
    assert.deepEqual(after('--memory'), ['1000'], what);
    assert.deepEqual(after('--cpus'), ['2'], what);
    assert.deepEqual(after('--network'), ['net-a'], what);
    assert.deepEqual(after('--workdir'), ['/work'], what);
    assert.deepEqual(after('--mount'), ['type=bind,source=/a,target=/b,readonly', 'type=bind,source=/c,target=/d'], what);
    assert.deepEqual(args.slice(-3), ['img', 'node', '-v'], what);
  }
});
