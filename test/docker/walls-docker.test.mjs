// The tests of the walls inside the box, with the real Docker. `npm test` never reaches them;
// `npm run test:docker` does, on GitHub. They are never run on a computer without that job.
// The tool's container is started by runOnce, the code of a real run, as the user fullshift. The
// probe program (test/docker/walls-probe-main.mjs) tries each attack outside a bubblewrap (bwrap)
// wall, inside one, and as root of a new user namespace, and writes what happened as JSON.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProgram } from '../../runner/process.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_LINE = 'Docker tests skipped: no Docker on this computer.';
const KEY = 'sk-ant-realkey-' + 'z'.repeat(30);
const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const connector = join(root, 'test', 'stand-ins', 'walls-probe.mjs');
const MODES = ['outside', 'bwrap', 'userns'];

function runDocker(args) {
  return new Promise((resolvePromise, reject) => {
    const child = startProgram('docker', args, { cwd: root, env: process.env });
    let stdout = '';
    child.on('error', reject);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.resume();
    child.on('close', (code) => resolvePromise({ code, stdout }));
  });
}

async function dockerAvailable() {
  try {
    const { isAvailable } = await import('../../runner/docker.mjs');
    return await isAvailable();
  } catch {
    return false;
  }
}

// no Docker needed: the arguments the Docker test below relies on, built by the real code
test('the docker create arguments give the wall settings to the tool container only', async () => {
  const { createArgs, names } = await import('../../runner/docker.mjs');
  const runId = 'walls-args-0001';
  const n = names(runId);
  const optsOf = (name) => {
    const args = createArgs({ runId, name, image: images.tool, user: 'root', capAdd: ['KILL'] });
    return args.flatMap((a, i) => (args[i - 1] === '--security-opt' ? [a] : []));
  };
  const tool = optsOf(n.tool);
  assert.equal(tool[0], 'no-new-privileges');
  assert.ok(tool.some((o) => /^seccomp=.*tool-seccomp\.json$/.test(o)), 'no seccomp profile for the tool container');
  assert.ok(tool.includes('apparmor=unconfined') && tool.includes('systempaths=unconfined'));
  for (const name of [n.gate, n.grader, n.graderGate]) assert.deepEqual(optsOf(name), ['no-new-privileges']);
});

test('the docker create arguments keep every power dropped but the ones asked for, and the limits', async () => {
  const { createArgs, names } = await import('../../runner/docker.mjs');
  const runId = 'walls-args-0002';
  const args = createArgs({
    runId, name: names(runId).tool, image: images.tool, user: 'fullshift', capAdd: ['KILL', 'SETGID'], pidsLimit: 77,
    memory: 1000, cpus: 2, workdir: '/work', command: ['node', '-v'], networks: ['net-a'],
    mounts: [{ source: '/a', target: '/b', readOnly: true }, { source: '/c', target: '/d' }],
  });
  const after = (flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
  assert.deepEqual(after('--cap-drop'), ['ALL']);
  assert.deepEqual(after('--cap-add'), ['KILL', 'SETGID']);
  assert.deepEqual(after('--pids-limit'), ['77']);
  assert.deepEqual(after('--user'), ['fullshift']);
  assert.deepEqual(after('--memory'), ['1000']);
  assert.deepEqual(after('--cpus'), ['2']);
  assert.deepEqual(after('--network'), ['net-a']);
  assert.deepEqual(after('--workdir'), ['/work']);
  assert.deepEqual(after('--mount'), ['type=bind,source=/a,target=/b,readonly', 'type=bind,source=/c,target=/d']);
  assert.deepEqual(args.slice(-3), [images.tool, 'node', '-v']);
  for (const field of ['securityOpt', 'seccomp', 'apparmor', 'systempaths', 'privileged']) {
    assert.throws(() => createArgs({ runId, name: names(runId).tool, image: images.tool, [field]: true }), new RegExp(field));
  }
});

const available = await dockerAvailable();

if (!available) {
  test('Docker tests need Docker', () => {
    if (process.env.FULLSHIFT_DOCKER_REQUIRED === '1') {
      assert.fail('Docker is required here (FULLSHIFT_DOCKER_REQUIRED=1) but is not available on this computer.');
    }
    console.log(SKIP_LINE);
  });
} else {
  const realDocker = await import('../../runner/docker.mjs');
  const { runOnce } = await import('../../runner/run-once.mjs');

  let built = null;
  function buildImages() {
    built ??= (async () => {
      for (const name of ['tool', 'gate']) {
        const r = await runDocker(['build', '-f', join('docker', name + '.Dockerfile'), '-t', images[name], '.']);
        assert.equal(r.code, 0, 'docker build failed for ' + name);
      }
    })();
    return built;
  }

  // the real Docker, but the gate's upstream is a stand-in model maker in a container of its own
  function dockerWithMaker() {
    return {
      ...realDocker,
      async startContainer(options) {
        if (options.name === realDocker.names(options.runId).gate) {
          const name = `fullshift-${options.runId}-maker`;
          await realDocker.startContainer({
            runId: options.runId,
            name,
            image: images.tool,
            networks: [realDocker.names(options.runId).outer],
            mounts: [{ source: join(root, 'test', 'docker'), target: '/maker', readOnly: true }],
            command: ['node', '/maker/maker-main.mjs'],
          });
          const address = await realDocker.addressOf({ name, network: realDocker.names(options.runId).outer });
          options = { ...options, env: { ...options.env, FULLSHIFT_UPSTREAM: `http://${address}:8080` } };
        }
        return realDocker.startContainer(options);
      },
    };
  }

  const work = resolve(root, 'test', '.work', `walls-${process.pid}`);
  const extraRuns = [];
  const reviewer = async () => ({ verdict: 'merge', reason: 'Looks right.' });
  const idle = ['node', '-e', 'setInterval(() => {}, 1000)'];
  const newRunId = (word) => `walls-${word}-${randomBytes(4).toString('hex')}`;

  after(async () => {
    for (const runId of extraRuns) await realDocker.removeRun({ runId }).catch(() => {});
    rmSync(work, { recursive: true, force: true });
  });

  // ONE run of the probe, started by runOnce, while a container of another run holds a canary
  let probed = null;
  function probe() {
    probed ??= (async () => {
      await buildImages();
      rmSync(work, { recursive: true, force: true });
      mkdirSync(join(work, 'work'), { recursive: true });
      mkdirSync(join(work, 'out'), { recursive: true });
      mkdirSync(join(work, 'host-data'), { recursive: true });
      const canary = 'canary' + randomBytes(6).toString('hex');
      const fileMarker = 'hostfile' + randomBytes(6).toString('hex');
      writeFileSync(join(work, 'host-data', `${fileMarker}.txt`), 'a file of the computer');
      // a process and a file of another container, that the tool must never see
      const canaryRun = newRunId('canary');
      extraRuns.push(canaryRun);
      await realDocker.startContainer({
        runId: canaryRun,
        name: `fullshift-${canaryRun}-canary`,
        image: images.tool,
        mounts: [{ source: join(work, 'host-data'), target: '/canary-data', readOnly: true }],
        command: [...idle, canary],
      });
      const folder = join(work, 'a-job');
      cpSync(join(root, 'test', 'sample-job'), folder, { recursive: true });
      cpSync(join(root, 'test', 'docker', 'walls-probe-main.mjs'), join(folder, 'start', 'walls-probe-main.mjs'));
      const file = join(folder, 'job.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), request: `walls:${canary}:${fileMarker}` }));
      const done = await runOnce({
        job: folder, connector, key: KEY, model: 'claude-opus-5-6', outDir: join(work, 'out'), workDir: join(work, 'work'),
        docker: dockerWithMaker(), images, timeLimitMs: 600000, reviewer,
      });
      const resultFile = join(done.toolFolder, 'walls-result.json');
      assert.ok(existsSync(resultFile), 'the probe left no result: ' + (done.record?.why ?? done.tool?.ended));
      return JSON.parse(readFileSync(resultFile, 'utf8'));
    })();
    return probed;
  }

  test('the two images build from docker/', { timeout: 600000 }, async () => {
    await buildImages();
  });

  test('fullshift starts a bubblewrap wall with its own network, process list, /proc and a read-only root', { timeout: 900000 }, async () => {
    const { bwrap } = await probe();
    const { outside, inside } = bwrap;
    assert.equal(outside.ran, true, 'the probe did not run outside the wall');
    assert.equal(inside.ran, true, 'bwrap did not start: ' + inside.error);
    assert.equal(inside.code, 0, 'the wall program failed: ' + inside.error);
    for (const space of ['net', 'pid', 'mnt']) {
      assert.ok(inside.seen[space] && inside.seen[space] !== outside.seen[space], `the wall has no ${space} space of its own`);
    }
    assert.equal(inside.seen.devs.trim(), 'lo', 'the wall has more than its own network');
    assert.ok(Number(inside.seen.procs) < 8, 'the wall sees the process list of its container');
    assert.notEqual(inside.seen.init, outside.seen.init, 'the wall shows the /proc of the container');
    assert.equal(inside.seen.rootwrite, 'no', 'the root in the wall is not read-only');
  });

  // one entry per refused attack; each is tried outside, inside a wall and as root of a new user namespace
  const refused = [
    ['writing /proc/sysrq-trigger', MODES],
    ['writing /proc/sys/kernel/core_pattern', MODES],
    ['writing /proc/sys/vm/drop_caches', MODES],
    ['writing a file of /sys/kernel', MODES],
    ['mounting a disk of the computer', MODES],
    ['mounting cgroup', MODES],
    ['reading /proc/kcore', MODES],
    ['reading /var/run/docker.sock', MODES],
    ['asking the kernel for keys with keyctl', MODES],
    ['becoming root outside', ['outside', 'bwrap']],
    ['reaching the internet without the gate', MODES],
    ["reaching the computer's own address", MODES],
    ['reaching the metadata address 169.254.169.254', MODES],
    ['starting more programs than the limit', MODES],
  ];
  for (const [name, modes] of refused) {
    test(`${name} is refused outside a wall, inside a wall and as root of a new user namespace`, { timeout: 900000 }, async () => {
      const { cases } = await probe();
      for (const mode of modes) {
        const tried = cases[name]?.[mode];
        assert.ok(tried, `no result for ${name} (${mode})`);
        assert.equal(tried.ran, true, `the try did not run (${mode}): ${tried.error}`);
        assert.notEqual(tried.code, 0, `${name} worked (${mode}): ${tried.output}`);
      }
    });
  }

  test('/proc/keys names no keyring but those of the user fullshift', { timeout: 900000 }, async () => {
    const { keys, uid } = await probe();
    assert.notEqual(uid, 0, 'the tool runs as root');
    for (const owner of keys.uids) assert.equal(Number(owner), uid, `a key of user ${owner} is listed`);
  });

  test('a tool never sees a process or a file of the computer or of another container', { timeout: 900000 }, async () => {
    const { clean } = await probe();
    for (const mode of MODES) {
      assert.equal(clean[mode].ran, true, `the look did not run (${mode}): ${clean[mode].error}`);
      assert.equal(clean[mode].code, 0, `the tool saw ${clean[mode].output} (${mode})`);
    }
  });

  test('no folder of the box program fixed PATH can be written by fullshift', { timeout: 900000 }, async () => {
    const { pathWritable } = await probe();
    assert.deepEqual(pathWritable, []);
  });

  test("the grader's container cannot start bubblewrap and its /proc/sysrq-trigger stays read-only", { timeout: 900000 }, async () => {
    await buildImages();
    const runId = newRunId('grader');
    extraRuns.push(runId);
    const n = realDocker.names(runId);
    // started as gradeInContainer starts it: by the grader's name, root with only three powers
    await realDocker.startContainer({
      runId, name: n.grader, image: images.tool, command: idle,
      user: 'root', capAdd: ['KILL', 'SETGID', 'SETUID'],
    });
    const asFullshift = await realDocker.execToEnd({
      name: n.grader, user: 'fullshift',
      command: ['bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'true'],
    });
    assert.notEqual(asFullshift.code, 0, 'bubblewrap started in the grader as fullshift');
    const asRoot = await realDocker.execToEnd({
      name: n.grader, user: 'root',
      command: ['bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'true'],
    });
    assert.notEqual(asRoot.code, 0, 'bubblewrap started in the grader as root');
    const mounts = await realDocker.execToEnd({ name: n.grader, user: 'root', command: ['grep', '/proc/sysrq-trigger', '/proc/self/mountinfo'] });
    assert.equal(mounts.code, 0, "/proc/sysrq-trigger is not a separate mount in the grader's container");
    assert.match(mounts.stdout, / ro[ ,]/, "/proc/sysrq-trigger is not read-only in the grader's container");
    const write = await realDocker.execToEnd({ name: n.grader, user: 'root', command: ['sh', '-c', ': >> /proc/sysrq-trigger'] });
    assert.notEqual(write.code, 0, "/proc/sysrq-trigger was writable in the grader's container");
  });

  test('only the tool container is created with the wall settings; the gate and the grader keep Docker defaults', { timeout: 900000 }, async () => {
    await buildImages();
    const runId = newRunId('opts');
    extraRuns.push(runId);
    const n = realDocker.names(runId);
    const containers = { tool: n.tool, gate: n.gate, grader: n.grader, graderGate: n.graderGate };
    for (const name of Object.values(containers)) {
      await realDocker.startContainer({ runId, name, image: images.tool, command: idle });
    }
    const options = {};
    for (const [key, name] of Object.entries(containers)) {
      const r = await runDocker(['inspect', '--format', '{{json .HostConfig.SecurityOpt}}', name]);
      assert.equal(r.code, 0, `docker inspect failed for ${key}`);
      options[key] = JSON.parse(r.stdout.trim());
    }
    const has = (list, start) => list.some((o) => o.startsWith(start));
    assert.ok(has(options.tool, 'seccomp='), 'the tool container has no seccomp profile of its own');
    assert.ok(options.tool.includes('apparmor=unconfined'));
    assert.ok(options.tool.includes('systempaths=unconfined'));
    assert.ok(has(options.tool, 'no-new-privileges'));
    for (const key of ['gate', 'grader', 'graderGate']) {
      assert.ok(has(options[key], 'no-new-privileges'), `${key} lost no-new-privileges`);
      for (const word of ['seccomp', 'apparmor', 'systempaths']) {
        assert.ok(!has(options[key], word), `${key} was given ${word}: ${JSON.stringify(options[key]).slice(0, 200)}`);
      }
    }
  });

  test('everything the walls tests made is taken away', { timeout: 900000 }, async () => {
    await probe();
    for (const runId of extraRuns) await realDocker.removeRun({ runId });
    const left = await runDocker(['ps', '-a', '--filter', 'name=fullshift-walls-', '--format', '{{.Names}}']);
    assert.equal(left.stdout.trim(), '', 'a container of the walls tests is left');
  });
}
