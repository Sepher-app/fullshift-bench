// One run in a closed box: the tool part. A gate container is the tool's only door; the tool's
// container is on a network with no way out. Everything made for the run carries the run id and is
// taken away at the end, also after a crash, a throw or an abort.
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as realDocker from './docker.mjs';
import { names } from './docker.mjs';
import { readJob } from './job.mjs';
import { makeChange } from './change.mjs';
import { NAMES, reviewPoint } from './grade.mjs';
import { gradeInContainer, limitsOf, proxyEnv } from './grader-container.mjs';
import { KINDS } from './meter-usage.mjs';
import { startProgram, endTree } from './process.mjs';
import { driverMounts } from './driver-mounts.mjs';
import { checkHosts } from './images.mjs';
import { fetchProduct, productKeyProblem, productOf } from './product.mjs';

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
const SETUP_LIMIT_MS = 30 * 60000;
const RECORD_MARK = 'FULLSHIFT_RECORD ';
const MAX_BOX_OUTPUT = 1000000;
const FIXED_DATE = '2020-01-01T00:00:00Z';
// The first program of the tool's container keeps it alive and clears away programs that ended and that nobody
// waits for, so a long run never fills its limit on programs. Not docker's --init: that one is ended together
// with its child when the programs of fullshift are ended, and the container with it.
const KEEP_ALIVE = ['python3', '-c', 'import os, time\nwhile True:\n    try:\n        os.wait()\n    except ChildProcessError:\n        time.sleep(1)'];
// The one root step: a fixed node in a root-owned folder, a fixed PATH of root-owned folders only.
const ROOT_NODE = '/usr/local/bin/node';
const ROOT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const END_PROGRAMS = ['node', '-e', "try { process.kill(-1, 'SIGKILL'); } catch {}"];
const OPEN_FILES = ['chmod', '-R', 'a+rX', '/work'];
/** The number and group number of the user fullshift in the tool's image (docker/tool.Dockerfile). The one place in runner. */
export const TOOL_ID = 64001;

/**
 * The steps in the tool's container, in the order they run, each with the user it runs as.
 * Only the box program runs as root: it imports only read-only files under /fullshift, and is
 * started from a fixed node with a fixed PATH, standing in '/' and never in the job's folder.
 * Everything else runs as fullshift, so no code of the tool or the job ever runs as root.
 */
export function toolContainerSteps({ setup = [], request, limitMs, hasFiles: withFiles }) {
  const steps = setup.map((command) => ({ id: 'setup', user: 'fullshift', command, env: {}, workdir: '/work' }));
  if (withFiles) {
    steps.push({ id: 'settings', user: 'fullshift', command: ['node', '/fullshift/runner/home-files.mjs', '/fullshift/connector.mjs'], env: {}, workdir: '/work' });
  }
  steps.push({
    id: 'box',
    user: 'root',
    command: [ROOT_NODE, '/fullshift/runner/tool-box.mjs', '/fullshift/connector.mjs'],
    env: { PATH: ROOT_PATH, FULLSHIFT_REQUEST: request, FULLSHIFT_LIMIT_MS: String(limitMs), FULLSHIFT_FOLDER: '/work' },
    workdir: '/',
  });
  steps.push({ id: 'end-programs', user: 'fullshift', command: END_PROGRAMS, env: {}, workdir: '/work' });
  steps.push({ id: 'open-files', user: 'fullshift', command: OPEN_FILES, env: {}, workdir: '/work' });
  return { container: { user: 'fullshift', workdir: '/work', command: KEEP_ALIVE }, steps };
}

function lowered(wanted, ceiling) {
  return Number.isFinite(wanted) && wanted > 0 ? Math.min(wanted, ceiling) : ceiling;
}

/** The time stop of a job of this size, lowered by timeLimitMs as runBox does. */
export function timeStopOf(size, timeLimitMs) {
  return lowered(timeLimitMs, STOPS[size].timeMs);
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

// So a non-root user in the container can write where it needs to. A link is never followed
// and never changed: only what lstat says is a folder or a file is touched.
function openUp(folder) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(folder, 0o777);
    for (const name of readdirSync(folder)) {
      const full = join(folder, name);
      const kind = lstatSync(full);
      if (kind.isSymbolicLink()) continue;
      if (kind.isDirectory()) openUp(full);
      else chmodSync(full, 0o666);
    }
  } catch {
    // best effort
  }
}

// The machine of a run: what was asked for, else all of what Docker has.
async function machineOf(docker, cpus, memory) {
  let whole = null;
  try {
    whole = await docker.machine();
  } catch {
    // no size to give
  }
  const size = { cpus: cpus ?? whole?.cpus, memoryBytes: memory ?? whole?.memoryBytes };
  return size.cpus === undefined && size.memoryBytes === undefined ? null : size;
}

// A set-up command that is past its limit ends the run with this reason.
async function withinLimit(work, limitMs, onLimit) {
  let timer;
  const late = new Promise((r) => {
    timer = setTimeout(() => r(null), limitMs);
  });
  try {
    const done = await Promise.race([work, late]);
    if (done === null) await onLimit();
    return done;
  } finally {
    clearTimeout(timer);
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** How a connector's tool may be paid: 'plan' only when its file says so, else 'key'. */
export async function paysOf(connectorFile) {
  try {
    const mod = await import(pathToFileURL(resolve(connectorFile)).href);
    return (mod.default ?? mod)?.pays === 'plan' ? 'plan' : 'key';
  } catch {
    return 'key';
  }
}

// Refused before any folder, network or container is made.
async function refuseBadPay({ pay, planToken, connector }) {
  if (pay !== 'plan') return;
  if (!planToken) throw new Error('A run paid by a plan needs a plan token (CLAUDE_CODE_OAUTH_TOKEN, from claude setup-token).');
  if ((await paysOf(connector)) !== 'plan') {
    throw new Error(`The connector ${await connectorName(connector)} cannot run on a plan: only a connector that starts the unchanged Claude Code may run on a plan.`);
  }
}

const WALL_NAMES = ['seccomp', 'apparmor', 'systempaths', 'securityOpt', 'security', 'privileged'];

// A connector may not set or change the walls of the box: refused by name, before anything is made.
async function refuseWallFields(connector, mod) {
  const top = mod?.default ?? mod ?? {};
  const places = [['', top], ['', mod ?? {}], ['container.', top.container], ['docker.', top.docker]];
  for (const [prefix, obj] of places) {
    if (Object(obj) !== obj) continue;
    for (const field of WALL_NAMES) {
      if (field in obj) {
        throw new Error(`The connector ${await connectorName(connector)} sets ${prefix}${field}: a connector may not change the walls of the box.`);
      }
    }
  }
}

/** The tool part of a run: the box, the tool in it with its stops, and everything taken away. */
export async function runBox({
  job: jobFolder,
  connector,
  moneyStopUsd,
  key,
  pay = 'key',
  planToken,
  upstream = 'https://api.anthropic.com',
  model,
  outDir,
  workDir,
  docker = realDocker,
  signal,
  timeLimitMs,
  images = DEFAULT_IMAGES,
  cpus,
  memory,
  setupLimitMs = SETUP_LIMIT_MS,
  platform = process.platform,
  productKey,
  productFetch = globalThis.fetch,
  arch,
}) {
  await refuseBadPay({ pay, planToken, connector });
  const connectorModule = await import(pathToFileURL(resolve(connector)).href).catch(() => ({}));
  await refuseWallFields(connector, connectorModule);
  const product = productOf(connectorModule);
  const toolHosts = checkHosts((connectorModule.default ?? connectorModule)?.hosts);
  if (product) {
    const problem = productKeyProblem(product, productKey);
    if (problem) throw new Error(problem);
  }
  const hide = (text) => scrubText(text, [key, planToken, product ? productKey : undefined]);
  const driverFiles = driverMounts(resolve(connector), connectorModule.default ?? connectorModule);
  const onPlan = pay === 'plan';
  const job = readJob(jobFolder);
  const plan = toolContainerSteps({ setup: job.setup, request: job.request, limitMs: lowered(timeLimitMs, STOPS[job.size].timeMs), hasFiles: await hasFiles(connector) });
  const stops = STOPS[job.size];
  const moneyStop = lowered(moneyStopUsd, stops.usd);
  const timeStop = lowered(timeLimitMs, stops.timeMs);
  const runId = randomBytes(6).toString('hex');
  const n = names(runId);
  const runFolder = resolve(workDir, `fullshift-${runId}`);
  const folders = { work: join(runFolder, 'work'), record: join(runFolder, 'record') };
  const productFolder = join(runFolder, 'product');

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

  const onLinux = platform === 'linux';
  let handedToTool = false;
  let ownerNote = null;
  let toolRecord = null;
  let gateRecord = { meter: null, hosts: [] };
  let ended = null;
  let toolFolder = null;
  let failure = null;
  let minutes = null;
  let machine = null;

  try {
    check();
    for (const dir of Object.values(folders)) mkdirSync(dir, { recursive: true });
    cpSync(job.start, folders.work, { recursive: true, verbatimSymlinks: true });
    await makeRepository(folders.work);
    for (const dir of Object.values(folders)) openUp(dir);
    // the product, fetched on this computer inside the run's folder, so it goes with the rest
    if (product) {
      let architecture = arch;
      if (!architecture) {
        try {
          architecture = await docker.architecture?.();
        } catch {
          // process.arch will do
        }
      }
      await fetchProduct({ product, key: productKey, arch: architecture ?? process.arch, folder: productFolder, fetch: productFetch, signal });
      openUp(productFolder);
      check();
    }
    machine = await machineOf(docker, cpus, memory);

    // no address for the computer itself on the inner network
    await docker.createNetwork({ runId, name: n.inner, internal: true, isolated: true });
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
        FULLSHIFT_KEY: onPlan ? planToken : key,
        FULLSHIFT_PAY: onPlan ? 'plan' : 'key',
        FULLSHIFT_MONEY_STOP_USD: String(moneyStop),
        FULLSHIFT_HOSTS: [...job.hosts, ...toolHosts].join(','),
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

    // the run's made-up token: a plan token name on a plan, the key name on a key
    const madeUp = onPlan ? { CLAUDE_CODE_OAUTH_TOKEN: ready.token } : { ANTHROPIC_API_KEY: ready.token };
    // on Linux the folder is the person's: the tool's user gets it before the tool's container starts
    if (onLinux) {
      handedToTool = true;
      await docker.handFolder({ runId, name: n.chownIn, image: images.gate, folder: folders.work, uid: TOOL_ID, gid: TOOL_ID });
      check();
    }
    // the tool's container: only the inner network, only its own folder and the files it needs
    const runnerMounts = ['tool-box.mjs', 'run-tool.mjs', 'process.mjs', 'home-files.mjs'].map((file) => ({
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
        ...madeUp,
        ...proxyEnv(proxy, gateAddress),
        ...(model ? { ANTHROPIC_MODEL: model } : {}),
      },
      mounts: [
        { source: folders.work, target: '/work' },
        ...runnerMounts,
        { source: resolve(connector), target: '/fullshift/connector.mjs', readOnly: true },
        ...driverFiles,
        ...(product ? [{ source: productFolder, target: product.into, readOnly: true }] : []),
      ],
      workdir: plan.container.workdir,
      command: plan.container.command,
      user: plan.container.user,
      // the box program runs as root and starts the tool as the user fullshift: it needs to change user and to end the tool's programs
      capAdd: ['KILL', 'SETGID', 'SETUID'],
      ...limitsOf(machine),
    });
    toolUp = true;
    check();

    // setup runs before the clock starts, through the proxy
    // (a command that runs past 30 minutes ends the run)
    for (const step of plan.steps.filter((s) => s.id === 'setup')) {
      const { command } = step;
      const r = await withinLimit(
        docker.execToEnd({ name: n.tool, command, workdir: step.workdir, user: step.user }),
        setupLimitMs,
        async () => {
          await killTool();
          throw new Error(`Setup ran past its time limit of ${Math.round(setupLimitMs / 60000)} minutes: ${command.join(' ')}`);
        },
      );
      check();
      if (r.code !== 0) throw new Error(`Setup failed: ${command.join(' ')}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    }

    // the settings files of the connector: as fullshift, before the clock, with the run's made-up token only
    if (await hasFiles(connector)) {
      const step = plan.steps.find((s) => s.id === 'settings');
      const r = await docker.execToEnd({
        name: n.tool,
        command: step.command,
        env: {
          ANTHROPIC_BASE_URL: `http://${gateAddress}:${ready.meterPort}`,
          ...madeUp,
        },
        workdir: step.workdir,
        user: step.user,
      });
      check();
      if (r.code !== 0) throw new Error(`The settings files of the tool could not be written: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    }

    // the clock: the host measures the minutes from the start to the end of the box program
    const boxStart = Date.now();
    const boxStep = plan.steps.find((s) => s.id === 'box');
    // the product's key goes into this one step's env and nowhere else
    const boxEnv = product ? { ...boxStep.env, [product.key]: productKey } : boxStep.env;
    const box = docker.exec({ name: n.tool, command: boxStep.command, env: boxEnv, workdir: boxStep.workdir, user: boxStep.user });
    const closed = new Promise((r) => {
      box.on('error', r);
      box.on('close', r);
    });
    let boxOutput = '';
    box.stdout.on('data', (d) => {
      if (boxOutput.length < MAX_BOX_OUTPUT) boxOutput += d;
    });
    box.stderr.on('data', () => {});
    box.stdin?.on('error', () => {});
    box.stdin?.end();
    // the tool's own limit comes first; this one kills the container if that did not
    timer = setTimeout(() => {
      timeStopped = true;
      killTool().catch(() => {});
    }, timeStop + TOOL_GRACE_MS);
    await closed;
    const boxEnd = Date.now();
    clearTimeout(timer);
    timer = null;
    minutes = Math.round(((boxEnd - boxStart) / 60000) * 100) / 100;
    toolRecord = recordFrom(boxOutput);
    if (toolRecord) {
      // the clock is the host's, never the container's
      toolRecord = { ...toolRecord, start: new Date(boxStart).toISOString(), end: new Date(boxEnd).toISOString(), minutes };
    }
    if (moneyStopped) ended = 'money stop';
    else if (aborted) ended = 'aborted';
    else if (timeStopped) ended = 'time limit';
    else {
      // the tool ended by itself: its files are made readable before the container is killed
      ended = toolRecord?.ended ?? 'crashed';
      if (ended !== 'time limit') await openOwnerOnlyFiles(docker, n.tool, plan.steps);
    }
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
    // nothing the tool left running may change the folder while it is copied or graded
    if (toolUp) await quietly(() => killTool());
    // the folder goes back to the person, so it can be copied, graded and removed
    if (handedToTool) {
      try {
        await docker.handFolder({ runId, name: n.chownOut, image: images.gate, folder: folders.work, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 });
      } catch (e) {
        ownerNote = `The files of the run could not be handed back to the person who started it: ${e.message}`;
      }
    }
    // the gate is stopped, not killed, so it writes its record
    if (gateUp) await quietly(() => docker.stop({ name: n.gate, seconds: 10 }));
    if (logs) await quietly(() => logs.stop());
    const found = readJson(join(folders.record, 'gate.json'));
    if (found) gateRecord = found;
    await quietly(() => {
      mkdirSync(outDir, { recursive: true });
      if (existsSync(folders.work)) {
        toolFolder = resolve(outDir, `${runId}-folder`);
        rmSync(toolFolder, { recursive: true, force: true });
        cpSync(folders.work, toolFolder, { recursive: true, verbatimSymlinks: true });
      }
    });
    await quietly(() => docker.removeRun({ runId }));
    await quietly(() => rmSync(runFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  }
  if (failure) {
    if (failure instanceof Error) {
      const words = hide(failure.message);
      if (words !== failure.message) failure.message = words;
    }
    throw failure;
  }
  return { runId, tool: toolRecord, gate: gateRecord, ended, toolFolder, minutes, machine, ownerNote, toolHosts, product: product ? { version: product.version } : null };
}

// A tool may leave a file only its owner can read, as many editors do. After the tool has ended in time,
// what is left of the programs of fullshift is ended, then everything in /work is made readable. Both run
// as fullshift in the tool container, so no container needs one more power. chmod -R follows no link.
// A failure here is no reason to fail the run.
async function openOwnerOnlyFiles(docker, name, steps) {
  for (const step of steps.filter((s) => s.id === 'end-programs' || s.id === 'open-files')) {
    try {
      await docker.execToEnd({ name, command: step.command, workdir: step.workdir, user: step.user });
    } catch {
      // the run goes on
    }
  }
}

// The tool's record, from the last line of the box program's own output that carries the mark.
function recordFrom(output) {
  const line = output.split(/\r?\n/).reverse().find((l) => l.startsWith(RECORD_MARK));
  if (!line) return null;
  try {
    const record = JSON.parse(line.slice(RECORD_MARK.length));
    return record !== null && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch {
    return null;
  }
}

class RunAborted extends Error {}

// The text with each given secret replaced.
function scrubText(text, secrets) {
  let out = String(text);
  for (const secret of secrets) if (secret) out = out.split(secret).join('[key]');
  return out;
}

const WHY_NOT_FINISHED = {
  'time limit': 'The tool met the time stop before it was done.',
  'money stop': 'The tool met the money stop before it was done.',
  'too many questions': 'The tool asked more questions than a run allows.',
  crashed: 'The tool stopped with an error before it was done.',
  'not found': 'The tool was not found in its image. This is not the tool\'s failure, so the run is not scored.',
  aborted: 'The run was stopped by a person.',
};

function tokensOf(meter) {
  const total = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const m of Object.values(meter?.models ?? {})) {
    for (const k of KINDS) total[k] += m.usage?.[k] ?? 0;
  }
  return total;
}

async function hasFiles(connector) {
  const mod = await import(pathToFileURL(resolve(connector)).href).catch(() => null);
  return typeof (mod?.default ?? mod)?.files === 'function';
}

async function connectorName(connector) {
  try {
    const mod = await import(pathToFileURL(resolve(connector)).href);
    if (typeof mod.default?.name === 'string' && mod.default.name) return mod.default.name;
  } catch {
    // the file name will do
  }
  return basename(connector).replace(/\.[^.]*$/, '');
}

// One run, graded and written down. A run broken by the model maker is marked and not scored,
// unless it is the second try.
async function gradedRun(options, secondTry) {
  const { job: jobFolder, connector, key, model, outDir, workDir, docker = realDocker, signal, images = DEFAULT_IMAGES, reviewer, n = 1, gradeLimitMs } = options;
  const box = await runBox(options);
  const spec = readJob(jobFolder);
  const { pay = 'key', planToken } = options;
  // a key given to a connector without a product is never used, so it is not looked for either
  const scrub = (text) => scrubText(text, [key, planToken, box.product ? options.productKey : undefined]);
  const nameOfPoint = (point) => NAMES[point];

  let points;
  let needsPerson = false;
  if (box.ended === 'finished' && box.toolFolder && !signal?.aborted) {
    const graded = await gradeInContainer({
      runId: box.runId, jobFolder, toolFolder: box.toolFolder, workDir, docker, images: { ...images, tool: images.base ?? images.tool }, signal, limitMs: gradeLimitMs, machine: box.machine,
    });
    const first = graded.points
      ? graded.points.map(({ point, name, passed, reason }) => ({ point, name, passed, reason, runs: [] }))
      : [1, 2, 3].map((point) => ({ point, name: nameOfPoint(point), passed: false, reason: `Not graded: ${graded.why}`, runs: [] }));
    const review = await reviewPoint({ spec, folder: box.toolFolder, reviewer, points: first });
    needsPerson = review.needsPerson;
    points = [...first, review.point];
  } else {
    const reason = `Not graded: the tool ended with ${box.ended}.`;
    points = [1, 2, 3, 4].map((point) => ({ point, name: nameOfPoint(point), passed: false, reason }));
  }
  points = points.map(({ point, name, passed, reason }) => ({ point, name, passed, reason: scrub(reason) }));

  const finished = box.ended === 'finished' && points.every((p) => p.passed);
  let why = null;
  const meter = box.gate.meter;
  const planLimit = !finished && box.ended !== 'aborted' ? (meter?.planLimit ?? null) : null;
  if (!finished) {
    const failed = points.find((p) => !p.passed);
    why = box.ended === 'finished'
      ? `Point ${failed.point} (${failed.name}) did not pass: ${failed.reason}`
      : (WHY_NOT_FINISHED[box.ended] ?? `The tool ended with ${box.ended}.`);
    if (planLimit) {
      why = planLimit.opensAt
        ? `The plan reached its limit and opens again at ${planLimit.opensAt}. This is not the tool's failure, so the run is not scored.`
        : 'The plan reached its limit. This is not the tool\'s failure, so the run is not scored.';
    }
  }
  if (box.ownerNote) why = [why, box.ownerNote].filter(Boolean).join(' ');
  const failures = Object.values(meter?.makerFailures ?? {}).reduce((a, b) => a + b, 0);
  const broken = !finished && !planLimit && failures > 0 && box.ended !== 'aborted';
  const machine = box.machine;
  const missing = box.ended === 'not found';
  const record = {
    tool: await connectorName(connector),
    job: spec.id,
    kind: spec.kind,
    size: spec.size,
    n,
    finished,
    why: why === null ? null : scrub(why),
    modelUsd: meter?.spentUsd ?? 0,
    minutes: box.minutes ?? 0,
    asks: box.tool?.questions?.length ?? 0,
    version: box.tool?.version ?? null,
    model: model ?? Object.keys(meter?.models ?? {})[0] ?? null,
    points,
    tokens: tokensOf(meter),
    ended: box.ended,
    hosts: box.gate.hosts ?? [],
    machine,
    runId: box.runId,
    scored: missing || planLimit ? false : secondTry || !broken,
    needsPerson,
    paidBy: pay === 'plan' ? 'plan' : 'key',
    ...(box.toolHosts.length > 0 ? { toolHosts: box.toolHosts } : {}),
    ...(box.product ? { product: box.product } : {}),
    ...(missing ? { brokenBy: 'missing tool' } : planLimit ? { brokenBy: 'plan limit', planOpensAt: planLimit.opensAt ?? null } : broken && !secondTry ? { brokenBy: 'model maker' } : {}),
    ...(options.label ?? {}),
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${box.runId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(join(outDir, `${box.runId}.diff`), box.toolFolder ? scrub(makeChange(spec.start, box.toolFolder)) : '');
  writeFileSync(join(outDir, `${box.runId}.output-not-for-publishing.txt`), scrub(box.tool?.outputEnd ?? ''));
  return { record, box };
}

/** One run graded and written down; once more by itself when the model maker broke it. */
export async function runOnce(options) {
  const records = [];
  let last = await gradedRun(options, false);
  records.push(last.record);
  if (last.record.brokenBy === 'model maker' && !options.signal?.aborted && (!options.mayRetry || (await options.mayRetry(last.record)))) {
    last = await gradedRun(options, true);
    records.push(last.record);
  }
  const { runId, gate, ended, toolFolder } = last.box;
  const tool = last.box.tool && last.box.product
    ? JSON.parse(scrubText(JSON.stringify(last.box.tool), [options.productKey]))
    : last.box.tool;
  return { record: last.record, records, runId, tool, gate, ended, toolFolder };
}
