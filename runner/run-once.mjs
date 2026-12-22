// One run in a closed box: the tool part. A gate container is the tool's only door; the tool's
// container is on a network with no way out. Everything made for the run carries the run id and is
// taken away at the end, also after a crash, a throw or an abort.
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as realDocker from './docker.mjs';
import { names } from './docker.mjs';
import { readJob } from './job.mjs';
import { startProgram, endTree } from './process.mjs';

const runnerFolder = dirname(fileURLToPath(import.meta.url));
const HOUR_MS = 3600000;
// Stops by size, from RULES.md
const STOPS = {
  S: { timeMs: 1 * HOUR_MS, usd: 5 },
  M: { timeMs: 3 * HOUR_MS, usd: 20 },
  L: { timeMs: 5 * HOUR_MS, usd: 60 },
};
const DEFAULT_IMAGES = { tool: 'fullshift-tool:latest', gate: 'fullshift-gate:latest' };
const READY_WAIT_MS = 120000;
const TOOL_GRACE_MS = 5000;
const FIXED_DATE = '2020-01-01T00:00:00Z';
const KEEP_ALIVE = ['node', '-e', 'setInterval(() => {}, 1000)'];

function lowered(wanted, ceiling) {
  return Number.isFinite(wanted) && wanted > 0 ? Math.min(wanted, ceiling) : ceiling;
}

function cleanEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^GIT_CONFIG_/i.test(name)) continue;
    if (!/KEY|TOKEN|SECRET|PASSWORD|ANTHROPIC|FULLSHIFT/i.test(name)) env[name] = value;
  }
  return env;
}

function runProgram(program, args, { cwd, env }) {
  return new Promise((done) => {
    let child;
    try {
      child = startProgram(program, args, { cwd, env });
    } catch (e) {
      return done({ code: -1, output: String(e.message) });
    }
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.stdin.on('error', () => {});
    child.stdin.end();
    child.on('error', (e) => done({ code: -1, output: output + String(e.message) }));
    child.on('close', async (code) => {
      await endTree(child);
      done({ code: code ?? -1, output });
    });
  });
}

async function makeRepository(folder) {
  const env = {
    ...cleanEnv(),
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'FullShift',
    GIT_AUTHOR_EMAIL: 'fullshift@example.invalid',
    GIT_COMMITTER_NAME: 'FullShift',
    GIT_COMMITTER_EMAIL: 'fullshift@example.invalid',
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
  };
  const steps = [
    ['init', '-q'],
    ['-c', 'core.autocrlf=false', 'add', '-A'],
    ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', 'commit', '-q', '--allow-empty', '-m', 'The start of the job'],
  ];
  for (const args of steps) {
    const r = await runProgram('git', args, { cwd: folder, env });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.output.trim().slice(0, 300)}`);
  }
}

// So a non-root user in the container can write where it needs to.
function openUp(folder) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(folder, 0o777);
    for (const name of readdirSync(folder)) {
      const full = join(folder, name);
      if (statSync(full).isDirectory()) openUp(full);
      else chmodSync(full, 0o666);
    }
  } catch {
    // best effort
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function runOnce({
  job: jobFolder,
  connector,
  moneyStopUsd,
  key,
  upstream = 'https://api.anthropic.com',
  model,
  outDir,
  workDir,
  docker = realDocker,
  signal,
  timeLimitMs,
  images = DEFAULT_IMAGES,
}) {
  const job = readJob(jobFolder);
  const stops = STOPS[job.size];
  const moneyStop = lowered(moneyStopUsd, stops.usd);
  const timeStop = lowered(timeLimitMs, stops.timeMs);
  const runId = randomBytes(6).toString('hex');
  const n = names(runId);
  const runFolder = resolve(workDir, `fullshift-${runId}`);
  const folders = { work: join(runFolder, 'work'), record: join(runFolder, 'record'), out: join(runFolder, 'out') };

  let aborted = false;
  let moneyStopped = false;
  let timeStopped = false;
  let toolUp = false;
  let gateUp = false;
  let logs = null;
  let timer = null;
  const wakeups = new Set();
  const killTool = () => (toolUp ? docker.kill({ name: n.tool }) : Promise.resolve());
  const onAbort = () => {
    aborted = true;
    for (const w of wakeups) w();
    killTool().catch(() => {});
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const check = () => {
    if (aborted) throw new RunAborted();
  };

  let toolRecord = null;
  let gateRecord = { meter: null, hosts: [] };
  let ended = null;
  let toolFolder = null;
  let failure = null;

  try {
    check();
    for (const dir of Object.values(folders)) mkdirSync(dir, { recursive: true });
    cpSync(job.start, folders.work, { recursive: true });
    await makeRepository(folders.work);
    for (const dir of Object.values(folders)) openUp(dir);

    await docker.createNetwork({ runId, name: n.inner, internal: true });
    await docker.createNetwork({ runId, name: n.outer, internal: false });
    check();

    // the gate: the only door, on both networks; the real key lives only in its env
    let ready = null;
    let readyNow;
    const readyP = new Promise((r) => (readyNow = r));
    wakeups.add(() => readyNow(null));
    gateUp = true;
    await docker.startContainer({
      runId,
      name: n.gate,
      image: images.gate,
      networks: [n.inner, n.outer],
      env: {
        FULLSHIFT_UPSTREAM: upstream,
        FULLSHIFT_KEY: key,
        FULLSHIFT_MONEY_STOP_USD: String(moneyStop),
        FULLSHIFT_HOSTS: job.hosts.join(','),
        FULLSHIFT_RECORD: '/fullshift/record/gate.json',
      },
      mounts: [{ source: folders.record, target: '/fullshift/record' }],
    });
    logs = docker.followLogs({
      name: n.gate,
      onLine: (line) => {
        let event = null;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event?.event === 'ready') {
          ready = event;
          readyNow(event);
        } else if (event?.event === 'money stop' && !moneyStopped) {
          moneyStopped = true;
          killTool().catch(() => {});
        }
      },
    });
    const readyTimer = setTimeout(() => readyNow(null), READY_WAIT_MS);
    await readyP;
    clearTimeout(readyTimer);
    check();
    if (!ready) throw new Error('The gate did not say it was ready');
    const gateAddress = await docker.addressOf({ name: n.gate, network: n.inner });
    const proxy = `http://${gateAddress}:${ready.proxyPort}`;

    // the tool's container: only the inner network, only its own folder and the files it needs
    const runnerMounts = ['tool-box.mjs', 'run-tool.mjs', 'process.mjs'].map((file) => ({
      source: join(runnerFolder, file),
      target: `/fullshift/runner/${file}`,
      readOnly: true,
    }));
    await docker.startContainer({
      runId,
      name: n.tool,
      image: images.tool,
      networks: [n.inner],
      env: {
        ANTHROPIC_BASE_URL: `http://${gateAddress}:${ready.meterPort}`,
        ANTHROPIC_API_KEY: ready.token,
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        NO_PROXY: gateAddress,
        ...(model ? { ANTHROPIC_MODEL: model } : {}),
      },
      mounts: [
        { source: folders.work, target: '/work' },
        { source: folders.out, target: '/fullshift/out' },
        ...runnerMounts,
        { source: resolve(connector), target: '/fullshift/connector.mjs', readOnly: true },
      ],
      workdir: '/work',
      command: KEEP_ALIVE,
    });
    toolUp = true;
    check();

    // setup runs before the clock starts, through the proxy
    for (const command of job.setup) {
      const r = await docker.execToEnd({ name: n.tool, command, workdir: '/work' });
      check();
      if (r.code !== 0) throw new Error(`Setup failed: ${command.join(' ')}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    }

    // the clock
    const box = docker.exec({
      name: n.tool,
      command: ['node', '/fullshift/runner/tool-box.mjs', '/fullshift/connector.mjs'],
      env: {
        FULLSHIFT_REQUEST: job.request,
        FULLSHIFT_LIMIT_MS: String(timeStop),
        FULLSHIFT_OUT: '/fullshift/out/tool.json',
      },
      workdir: '/work',
    });
    const closed = new Promise((r) => {
      box.on('error', r);
      box.on('close', r);
    });
    box.stdout.on('data', () => {});
    box.stderr.on('data', () => {});
    box.stdin?.on('error', () => {});
    box.stdin?.end();
    // the tool's own limit comes first; this one kills the container if that did not
    timer = setTimeout(() => {
      timeStopped = true;
      killTool().catch(() => {});
    }, timeStop + TOOL_GRACE_MS);
    await closed;
    clearTimeout(timer);
    timer = null;
    toolRecord = readJson(join(folders.out, 'tool.json'));
    if (moneyStopped) ended = 'money stop';
    else if (aborted) ended = 'aborted';
    else if (timeStopped) ended = 'time limit';
    else ended = toolRecord?.ended ?? 'crashed';
  } catch (e) {
    if (e instanceof RunAborted) ended = 'aborted';
    else failure = e;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    const quietly = async (fn) => {
      try {
        await fn();
      } catch {
        // the end of a run goes on whatever fails
      }
    };
    // the gate is stopped, not killed, so it writes its record
    if (gateUp) await quietly(() => docker.stop({ name: n.gate, seconds: 10 }));
    if (logs) await quietly(() => logs.stop());
    const found = readJson(join(folders.record, 'gate.json'));
    if (found) gateRecord = found;
    await quietly(() => {
      mkdirSync(outDir, { recursive: true });
      if (existsSync(folders.work)) {
        toolFolder = resolve(outDir, 'tool-folder');
        rmSync(toolFolder, { recursive: true, force: true });
        cpSync(folders.work, toolFolder, { recursive: true });
      }
    });
    await quietly(() => docker.removeRun({ runId }));
    await quietly(() => rmSync(runFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  }
  if (failure) throw failure;
  return { runId, tool: toolRecord, gate: gateRecord, ended, toolFolder };
}

class RunAborted extends Error {}
