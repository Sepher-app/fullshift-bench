// The real Pi and the real Claude Code, each in the image of its own connector, send a request
// to a stand-in model maker through the meter. `npm test` never reaches this file;
// `npm run test:docker` does. No real model and no real key is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProgram } from '../../runner/process.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_LINE = 'Docker tests skipped: no Docker on this computer.';
const KEY = 'sk-ant-realkey-' + 'z'.repeat(30);
const MODEL = 'claude-opus-5-6';
const tools = [
  // Pi ends its turn on a plain streamed text, so it must finish.
  { name: 'Pi', file: join(root, 'runner', 'connectors', 'pi.mjs'), pinned: /^@earendil-works\/pi-coding-agent@(\d[^@]*)$/, mustFinish: true },
  // Claude Code ends when the model answers with end_turn, so it must finish.
  { name: 'Claude Code', file: join(root, 'runner', 'connectors', 'claude-code.mjs'), pinned: /^@anthropic-ai\/claude-code@(\d[^@]*)$/, mustFinish: true },
  // OpenCode ends its turn on a plain streamed text, so it must finish.
  { name: 'OpenCode', file: join(root, 'runner', 'connectors', 'opencode.mjs'), pinned: /^@opencode\/cli@(\d[^@]*)$/, mustFinish: true },
  // Cline ends on its tool submit_and_exit; the pretend model calls it on the first request.
  { name: 'Cline', file: join(root, 'runner', 'connectors', 'cline.mjs'), pinned: /^cline@(\d[^@]*)$/, mustFinish: true },
  // T3 Code starts the installed Claude Code; the pretend model's Bash call makes a file that must reach the job folder.
  { name: 'T3 Code', file: join(root, 'runner', 'connectors', 't3-code.mjs'), pinned: /^@anthropic-ai\/claude-code@(\d[^@]*)$/, mustFinish: true, version: '0.1.17', madeFile: true },
  // Agent Orchestrator works in a git worktree of its own; its work must reach the job folder.
  { name: 'Agent Orchestrator', file: join(root, 'runner', 'connectors', 'agent-orchestrator.mjs'), pinned: /^@anthropic-ai\/claude-code@(\d[^@]*)$/, mustFinish: true, version: '0.16.2', madeFile: true },
];

// the real tools ask for a streamed answer, so the stand-in maker must give one
test('a stand-in model maker answers streamed and plain requests without a key', () => {
  assert.ok(existsSync(join(root, 'test', 'docker', 'stream-maker-main.mjs')), 'test/docker/stream-maker-main.mjs is missing');
  const text = readFileSync(join(root, 'test', 'docker', 'stream-maker-main.mjs'), 'utf8');
  assert.match(text, /text\/event-stream/, 'it does not answer with server-sent events');
  assert.match(text, /stream/, 'it does not look at stream: true');
});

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
  const { imagesForRun } = await import('../../runner/images.mjs');

  function dockerWithMaker(images) {
    return {
      ...realDocker,
      async startContainer(options) {
        if (options.name === realDocker.names(options.runId).gate) {
          const name = `fullshift-${options.runId}-maker`;
          await realDocker.startContainer({
            runId: options.runId,
            name,
            image: images.base,
            networks: [realDocker.names(options.runId).outer],
            mounts: [{ source: join(root, 'test', 'docker'), target: '/maker', readOnly: true }],
            command: ['node', '/maker/tool-call-maker-main.mjs'],
          });
          const address = await realDocker.addressOf({ name, network: realDocker.names(options.runId).outer });
          options = { ...options, env: { ...options.env, FULLSHIFT_UPSTREAM: `http://${address}:8080` } };
        }
        return realDocker.startContainer(options);
      },
    };
  }

  // like dockerWithMaker, with the pretend model that notes the headers it receives into seenDir
  function dockerWithPlanMaker(images, seenDir) {
    return {
      ...realDocker,
      async startContainer(options) {
        if (options.name === realDocker.names(options.runId).gate) {
          const name = `fullshift-${options.runId}-maker`;
          await realDocker.startContainer({
            runId: options.runId,
            name,
            image: images.base,
            networks: [realDocker.names(options.runId).outer],
            mounts: [
              { source: join(root, 'test', 'docker'), target: '/maker', readOnly: true },
              { source: seenDir, target: '/seen', readOnly: false },
            ],
            command: ['node', '/maker/plan-maker-main.mjs'],
          });
          const address = await realDocker.addressOf({ name, network: realDocker.names(options.runId).outer });
          options = { ...options, env: { ...options.env, FULLSHIFT_UPSTREAM: `http://${address}:8080` } };
        }
        return realDocker.startContainer(options);
      },
    };
  }

  let counter = 0;
  function scratch() {
    const dir = resolve(root, 'test', '.work', `tools-${process.pid}-${counter++}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, 'work'), { recursive: true });
    mkdirSync(join(dir, 'out'), { recursive: true });
    return dir;
  }

  async function leftOf(runId) {
    const containers = await runDocker(['ps', '-a', '--filter', `name=fullshift-${runId}`, '--format', '{{.Names}}']);
    const networks = await runDocker(['network', 'ls', '--filter', `name=fullshift-${runId}`, '--format', '{{.Name}}']);
    return [...containers.stdout.split(/\s+/), ...networks.stdout.split(/\s+/)].filter(Boolean);
  }

  for (const tool of tools) {
    test(`the real ${tool.name} builds, reports its pinned version and sends a request through the meter`, { timeout: 1500000 }, async () => {
      const connector = (await import(pathToUrl(tool.file))).default;
      const pin = connector.packages.map((p) => tool.pinned.exec(p)).find(Boolean);
      assert.ok(pin, `${tool.name} has no pinned package`);

      const images = await imagesForRun(tool.file, { docker: realDocker, root });
      assert.ok(images.base && images.tool && images.gate, 'imagesForRun gave no base, tool and gate');

      // what Docker makes at each start is left out (/.dockerenv, /etc/mtab, hosts, hostname, resolv.conf); nothing else outside /opt and the folders everyone may write differs from the base image: no program of the system is the tool's
      const systemOf = async (image) => {
        const r = await runDocker(['run', '--rm', '--network', 'none', '--user', 'root', '--entrypoint', 'sh', image, '-c',
          'find / -xdev \\( -path /opt -o -path /proc -o -path /sys -o -path /dev -o -path /tmp -o -path /var/tmp -o -path /home/fullshift-build -o -path /.dockerenv -o -path /etc/mtab -o -path /etc/hosts -o -path /etc/hostname -o -path /etc/resolv.conf \\) -prune -o \\( -type f -o -type l \\) -print0 | sort -z | xargs -0 -r stat -c "%n %F %s %Y %u %a" ; sha256sum /usr/local/bin/node']);
        assert.equal(r.code, 0, 'the system files could not be listed');
        assert.ok(r.stdout.split('\n').length > 1000, 'too few system files were listed');
        return r.stdout;
      };
      const [withTool, clean] = [await systemOf(images.tool), await systemOf(images.base)].map((text) => new Set(text.split('\n')));
      const changed = [...withTool].filter((l) => !clean.has(l)).concat([...clean].filter((l) => !withTool.has(l)));
      assert.deepEqual(changed.slice(0, 10), [], `installing ${tool.name} changed files of the system`);

      const dir = scratch();
      const folder = join(dir, 'a-job');
      cpSync(join(root, 'test', 'sample-job'), folder, { recursive: true });
      const done = await runOnce({
        job: folder, connector: tool.file, key: KEY, model: MODEL, outDir: join(dir, 'out'), workDir: join(dir, 'work'),
        docker: dockerWithMaker(images), images, timeLimitMs: 300000,
        reviewer: async () => ({ verdict: 'merge', reason: 'Looks right.' }),
      });

      assert.notEqual(done.record.ended, 'not found', done.record.why);
      if (tool.mustFinish) assert.equal(done.record.ended, 'finished', `${tool.name} did not finish: ${done.record.why}`);
      assert.equal(done.record.version, tool.version ?? pin[1], 'the record does not hold the pinned version');
      if (tool.madeFile) assert.ok(existsSync(join(done.toolFolder, 'made-by-model.txt')), 'made-by-model.txt is not in the job folder at the end');
      const meter = done.gate?.meter;
      assert.ok(typeof meter?.requests === 'number' && meter.requests >= 1, `the meter counted no request: ${JSON.stringify(done.gate)}`);
      const usage = meter.models?.[MODEL]?.usage;
      assert.ok(usage, `the meter counted nothing for ${MODEL}: ${JSON.stringify(done.gate)}`);
      const tokens = Object.values(usage).reduce((n, v) => n + (typeof v === 'number' ? v : 0), 0);
      assert.ok(tokens > 0, 'the meter counted no tokens for the model');
      assert.ok(!JSON.stringify(done.record).includes(KEY), 'the made-up key is in the record');
      assert.deepEqual(await leftOf(done.runId), [], `something of run ${done.runId} is left`);
    });
  }

  test('the real Claude Code on a made-up plan token finishes through the gate, and the model maker gets the token in Authorization and no x-api-key', { timeout: 1500000 }, async () => {
    const file = join(root, 'runner', 'connectors', 'claude-code.mjs');
    const planToken = 'sk-ant-oat01-' + 'p'.repeat(30);
    const images = await imagesForRun(file, { docker: realDocker, root });
    const dir = scratch();
    const seenDir = join(dir, 'seen');
    mkdirSync(seenDir, { recursive: true });
    chmodSync(seenDir, 0o777);
    const folder = join(dir, 'a-job');
    cpSync(join(root, 'test', 'sample-job'), folder, { recursive: true });
    const done = await runOnce({
      job: folder, connector: file, key: KEY, pay: 'plan', planToken, model: MODEL, outDir: join(dir, 'out'), workDir: join(dir, 'work'),
      docker: dockerWithPlanMaker(images, seenDir), images, timeLimitMs: 300000,
      reviewer: async () => ({ verdict: 'merge', reason: 'Looks right.' }),
    });

    assert.equal(done.record.ended, 'finished', `Claude Code did not finish on the plan: ${done.record.why}`);
    assert.equal(done.record.paidBy, 'plan');
    const seenFile = join(seenDir, 'requests.jsonl');
    assert.ok(existsSync(seenFile), 'the pretend model saw no request');
    const seen = readFileSync(seenFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.url.startsWith('/v1/messages'));
    assert.ok(seen.length >= 1, 'the pretend model saw no /v1/messages request');
    for (const r of seen) {
      assert.equal(r.authorization, `Bearer ${planToken}`, 'the model maker did not get the real plan token in Authorization');
      assert.equal(r.xApiKey, null, 'the model maker got an x-api-key');
    }
    assert.ok(!JSON.stringify(done.record).includes(planToken), 'the plan token is in the record');
    for (const name of readdirSync(join(dir, 'out'), { recursive: true })) {
      const p = join(dir, 'out', name);
      if (statSync(p).isFile()) assert.ok(!readFileSync(p, 'utf8').includes(planToken), `the plan token is in out file ${name}`);
    }
    assert.deepEqual(await leftOf(done.runId), [], `something of run ${done.runId} is left`);
  });
}

function pathToUrl(file) {
  return new URL('file:///' + file.replace(/\\/g, '/').replace(/^\//, '')).href;
}
