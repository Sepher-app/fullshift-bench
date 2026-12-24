// The one door to Docker. Every call goes through here, with an argument list and
// never a shell string. A value (the key above all) never goes on a command line:
// a variable is passed as `--env NAME` and its value travels in the docker program's
// own environment.
import { startProgram, endTree } from './process.mjs';
import { wallOptions, WALL_FIELDS } from './walls.mjs';

const RUN_ID = /^[a-z0-9][a-z0-9-]{7,62}$/;

function checkRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('Run id not allowed');
  return runId;
}

export function names(runId) {
  checkRunId(runId);
  const base = `fullshift-${runId}`;
  return {
    label: `fullshift.run=${runId}`,
    tool: `${base}-tool`,
    chownIn: `${base}-chown-in`,
    chownOut: `${base}-chown-out`,
    gate: `${base}-gate`,
    grader: `${base}-grader`,
    graderGate: `${base}-grader-gate`,
    inner: `${base}-inner`,
    outer: `${base}-outer`,
    graderNet: `${base}-grader-net`,
  };
}

function programEnv(dockerEnv, vars) {
  return { ...(dockerEnv ?? process.env), ...(vars ?? {}) };
}

function start(args, { env, vars, cwd } = {}) {
  return startProgram('docker', args, { cwd, env: programEnv(env, vars) });
}

function toEnd(child) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.on('error', () => {});
    child.stdin.end();
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: stderr + String(e.message) }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function call(args, options) {
  const signal = options?.signal;
  if (signal?.aborted) return { code: -1, stdout: '', stderr: 'stopped' };
  let child;
  try {
    child = start(args, options);
  } catch (e) {
    return { code: -1, stdout: '', stderr: String(e.message) };
  }
  const onStop = () => { endTree(child).catch(() => {}); };
  signal?.addEventListener('abort', onStop);
  try {
    const result = await toEnd(child);
    await endTree(child);
    return result;
  } finally {
    signal?.removeEventListener('abort', onStop);
  }
}

async function must(args, options) {
  const r = await call(args, options);
  if (r.code !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr.trim().slice(-1500)}`);
  return r;
}

const BUILD_RETRY_MS = 5000;

export async function isAvailable({ env } = {}) {
  const r = await call(['version'], { env });
  return r.code === 0;
}

// What the guide needs to know: is Docker there, is it running, and which server version.
export async function state({ env } = {}) {
  const r = await call(['version', '--format', '{{.Server.Version}}'], { env });
  if (r.code === -1) return { installed: false, running: false, version: null };
  if (r.code !== 0) return { installed: true, running: false, version: null };
  return { installed: true, running: true, version: r.stdout.trim() || null };
}

export async function buildImage({ file, tag, context, env, buildArgs = {}, retryMs = BUILD_RETRY_MS, signal }) {
  const args = ['build', '--file', file, '--tag', tag];
  for (const name of Object.keys(buildArgs)) args.push('--build-arg', name);
  args.push(context);
  const stopped = () => new Error('Docker build was stopped');
  if (signal?.aborted) throw stopped();
  try {
    await must(args, { env, vars: buildArgs, signal });
  } catch {
    if (signal?.aborted) throw stopped();
    // a download can fail for a moment: one more try, and its failure is thrown
    await new Promise((resolve) => {
      const timer = setTimeout(done, retryMs);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done);
    });
    if (signal?.aborted) throw stopped();
    try {
      await must(args, { env, vars: buildArgs, signal });
    } catch (e2) {
      if (signal?.aborted) throw stopped();
      throw e2;
    }
  }
}

export async function hasImage({ tag, env }) {
  const r = await call(['image', 'inspect', tag], { env });
  return r.code === 0;
}

const ISOLATED = 'com.docker.network.bridge.gateway_mode_ipv4=isolated';
const ISOLATED_FROM_MAJOR = 28;
const DEFAULT_PIDS_LIMIT = 1024;

// An isolated network gives the computer that runs Docker no address on it.
async function requireIsolatedNetworks(env) {
  const r = await call(['version', '--format', '{{.Server.Version}}'], { env });
  const major = Number.parseInt(r.stdout.trim(), 10);
  if (r.code !== 0 || !(major >= ISOLATED_FROM_MAJOR)) {
    throw new Error(`Docker is too old: a closed network that the computer itself cannot reach needs Docker ${ISOLATED_FROM_MAJOR} or newer`);
  }
}

export async function createNetwork({ runId, name, internal, isolated, env }) {
  const n = names(runId);
  if (!name.includes(runId)) throw new Error('Name must hold the run id');
  if (isolated) await requireIsolatedNetworks(env);
  const args = ['network', 'create', '--label', n.label];
  if (internal) args.push('--internal');
  if (isolated) args.push('--opt', ISOLATED);
  args.push(name);
  await must(args, { env });
}

/** The arguments of `docker create`, pure. The wall settings come from walls.mjs by the container's name only. */
export function createArgs(options) {
  for (const field of WALL_FIELDS) {
    if (field in options) throw new Error(`The option ${field} is not allowed: the walls are set in one place, by the container's name`);
  }
  const { runId, name, image, networks = [], env: vars = {}, mounts = [], workdir, command = [], addHosts = [], cpus, memory, user, capAdd = [], pidsLimit = DEFAULT_PIDS_LIMIT } = options;
  const n = names(runId);
  if (!name.includes(runId)) throw new Error('Name must hold the run id');
  const args = ['create', '--label', n.label, '--name', name];
  // no powers but the ones asked for, none gained later, and a limit on programs
  args.push('--cap-drop', 'ALL');
  for (const cap of capAdd) args.push('--cap-add', cap);
  args.push('--security-opt', 'no-new-privileges');
  for (const opt of wallOptions(runId, name)) args.push('--security-opt', opt);
  args.push('--pids-limit', String(pidsLimit));
  if (user) args.push('--user', user);
  if (networks.length) args.push('--network', networks[0]);
  for (const h of addHosts) args.push('--add-host', h);
  if (cpus !== undefined) args.push('--cpus', String(cpus));
  if (memory !== undefined) args.push('--memory', String(memory));
  for (const m of mounts) {
    args.push('--mount', `type=bind,source=${m.source},target=${m.target}${m.readOnly ? ',readonly' : ''}`);
  }
  if (workdir) args.push('--workdir', workdir);
  for (const key of Object.keys(vars)) args.push('--env', key);
  args.push(image, ...command);
  return args;
}

export async function startContainer(options) {
  const { runId, name, env: vars = {}, networks = [], dockerEnv } = options;
  const args = createArgs(options);
  await must(args, { env: dockerEnv, vars });
  for (const net of networks.slice(1)) await must(['network', 'connect', net, name], { env: dockerEnv });
  await must(['start', name], { env: dockerEnv });
}

/**
 * Gives a folder to an owner (Linux only: Docker on Windows and Mac hides owners), in a short container of its own.
 * Only the fixed chown runs in it, as root, with two powers, no network, no variables and only this folder.
 * It runs from the gate's image, which is ours alone: the tool's image holds programs of the tool, and one of them
 * could stand in chown's place. No code of the tool or the job ever runs in it. chown -hR follows no link.
 * Never DAC_READ_SEARCH: beside a folder of the computer it can open any other file of that disk.
 */
export function handOptions({ runId, name, image, folder, uid, gid }) {
  return {
    runId, name, image, networks: ['none'], env: {}, mounts: [{ source: folder, target: '/work' }], workdir: '/',
    command: ['/usr/bin/chown', '-hR', `${uid}:${gid}`, '/work'], user: 'root', capAdd: ['CHOWN', 'DAC_OVERRIDE'],
  };
}

export async function handFolder(options) {
  await startContainer({ ...handOptions(options), dockerEnv: options.dockerEnv });
  checkHandExit(await waitExit(options), options);
}

export function checkHandExit(code, { uid, gid }) {
  if (code !== 0) throw new Error(`The folder of the run could not be handed to ${uid}:${gid} (chown ended with code ${code}).`);
}

function execArgs({ name, command = [], env: vars = {}, workdir, user }) {
  const args = ['exec'];
  if (user) args.push('--user', user);
  if (workdir) args.push('--workdir', workdir);
  for (const key of Object.keys(vars)) args.push('--env', key);
  args.push(name, ...command);
  return args;
}

export function exec(options) {
  return start(execArgs(options), { env: options.dockerEnv, vars: options.env });
}

export async function execToEnd(options) {
  const child = exec(options);
  const result = await toEnd(child);
  await endTree(child);
  return result;
}

export function followLogs({ name, onLine, dockerEnv }) {
  const child = start(['logs', '--follow', name], { env: dockerEnv });
  let buffer = '';
  const feed = (d) => {
    buffer += d;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const l of lines) onLine(l);
  };
  child.stdout.on('data', feed);
  child.stderr.on('data', feed);
  const closed = new Promise((resolve) => {
    child.on('error', resolve);
    child.on('close', () => {
      if (buffer) onLine(buffer);
      buffer = '';
      resolve();
    });
  });
  return {
    closed,
    stop() {
      return endTree(child);
    },
  };
}

export async function waitExit({ name, dockerEnv }) {
  const r = await must(['wait', name], { env: dockerEnv });
  return Number.parseInt(r.stdout.trim(), 10);
}

export async function stop({ name, seconds = 5, dockerEnv }) {
  await call(['stop', '--time', String(seconds), name], { env: dockerEnv });
}

export async function kill({ name, dockerEnv }) {
  await call(['kill', name], { env: dockerEnv });
}

export async function addressOf({ name, network, dockerEnv }) {
  const r = await must(['inspect', '--format', '{{json .NetworkSettings.Networks}}', name], { env: dockerEnv });
  const nets = JSON.parse(r.stdout.trim());
  const ip = nets[network]?.IPAddress;
  if (!ip) throw new Error('No address on that network');
  return ip;
}

export async function machine({ dockerEnv } = {}) {
  const r = await must(['info', '--format', '{{json .}}'], { env: dockerEnv });
  const info = JSON.parse(r.stdout.trim());
  return { cpus: info.NCPU, memoryBytes: info.MemTotal };
}

/** The kind of processor Docker runs on: 'x64' or 'arm64' (null for anything else). */
export async function architecture({ dockerEnv } = {}) {
  const r = await must(['info', '--format', '{{json .}}'], { env: dockerEnv });
  const name = String(JSON.parse(r.stdout.trim()).Architecture ?? '').toLowerCase();
  if (name === 'x86_64' || name === 'amd64') return 'x64';
  if (name === 'aarch64' || name === 'arm64') return 'arm64';
  return null;
}

function lines(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

export async function removeRun({ runId, env }) {
  const n = names(runId);
  const filter = `label=${n.label}`;
  const containers = await call(['ps', '-a', '--filter', filter, '--format', '{{.Names}}'], { env });
  for (const name of lines(containers.stdout)) {
    if (name.includes(runId)) await call(['rm', '-f', name], { env });
  }
  const networks = await call(['network', 'ls', '--filter', filter, '--format', '{{.Name}}'], { env });
  for (const name of lines(networks.stdout)) {
    if (name.includes(runId)) await call(['network', 'rm', name], { env });
  }
}
