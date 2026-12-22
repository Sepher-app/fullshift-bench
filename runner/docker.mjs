// The one door to Docker. Every call goes through here, with an argument list and
// never a shell string. A value (the key above all) never goes on a command line:
// a variable is passed as `--env NAME` and its value travels in the docker program's
// own environment.
import { startProgram, endTree } from './process.mjs';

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
  let child;
  try {
    child = start(args, options);
  } catch (e) {
    return { code: -1, stdout: '', stderr: String(e.message) };
  }
  const result = await toEnd(child);
  await endTree(child);
  return result;
}

async function must(args, options) {
  const r = await call(args, options);
  if (r.code !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr.trim().slice(0, 500)}`);
  return r;
}

export async function isAvailable({ env } = {}) {
  const r = await call(['version'], { env });
  return r.code === 0;
}

export async function buildImage({ file, tag, context, env }) {
  await must(['build', '--file', file, '--tag', tag, context], { env });
}

export async function hasImage({ tag, env }) {
  const r = await call(['image', 'inspect', tag], { env });
  return r.code === 0;
}

export async function createNetwork({ runId, name, internal, env }) {
  const n = names(runId);
  if (!name.includes(runId)) throw new Error('Name must hold the run id');
  const args = ['network', 'create', '--label', n.label];
  if (internal) args.push('--internal');
  args.push(name);
  await must(args, { env });
}

export async function startContainer({ runId, name, image, networks = [], env: vars = {}, mounts = [], workdir, command = [], addHosts = [], cpus, memory, dockerEnv }) {
  const n = names(runId);
  if (!name.includes(runId)) throw new Error('Name must hold the run id');
  const args = ['create', '--label', n.label, '--name', name];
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
  await must(args, { env: dockerEnv, vars });
  for (const net of networks.slice(1)) await must(['network', 'connect', net, name], { env: dockerEnv });
  await must(['start', name], { env: dockerEnv });
}

function execArgs({ name, command = [], env: vars = {}, workdir }) {
  const args = ['exec'];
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
  child.on('error', () => {});
  child.on('close', () => {
    if (buffer) onLine(buffer);
    buffer = '';
  });
  return {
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
