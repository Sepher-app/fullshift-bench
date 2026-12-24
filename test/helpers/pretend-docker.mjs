// A stand-in for runner/docker.mjs with the same exports. A "container" is local programs
// started through runner/process.mjs; a mount is mapped to its folder on this computer.
// The gate container is the real gate code run in this process (so it can be ended with a
// record on every system). Every call is kept in `calls` so a test can look at it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startProgram, endTree } from '../../runner/process.mjs';
import { startGate } from '../../runner/gate.mjs';
import { loadPrices } from '../../runner/meter-usage.mjs';
import { names } from '../../runner/docker.mjs';

export { names };

function hostEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(FULLSHIFT_|ANTHROPIC_|CLAUDE_CODE_)/i.test(k)) env[k] = v;
  return env;
}

export function createPretendDocker() {
  const calls = [];
  const networks = new Map();
  const containers = new Map();

  const note = (fn, data) => calls.push({ fn, ...data });

  function mapPath(container, text) {
    if (typeof text !== 'string' || !text.startsWith('/')) return text;
    const mounts = [...container.mounts].sort((a, b) => b.target.length - a.target.length);
    for (const m of mounts) {
      if (text === m.target) return m.source;
      if (text.startsWith(`${m.target}/`)) return join(m.source, text.slice(m.target.length + 1));
    }
    return text;
  }

  function settle(container, code) {
    if (container.exited) return;
    container.exited = true;
    container.exitCode = code;
    for (const w of container.waiters) w(code);
  }

  function launch(container, command, vars, workdir) {
    if (!container.running) throw new Error(`Container ${container.name} is not running`);
    // a fixed Linux PATH of the real container is not the host's PATH: the host's is kept
    const { PATH: fixedPath, ...rest } = vars;
    const env = { ...hostEnv(), ...container.env, ...rest };
    if (fixedPath !== undefined && !fixedPath.startsWith('/')) env.PATH = fixedPath;
    for (const k of Object.keys(env)) env[k] = mapPath(container, env[k]);
    const program = /^(node|\/usr\/(local\/)?bin\/node)$/.test(command[0]) ? process.execPath : command[0];
    const args = command.slice(1).map((a) => mapPath(container, a));
    const cwd = mapPath(container, workdir ?? container.workdir ?? '/work');
    const child = startProgram(program, args, { cwd, env });
    container.children.add(child);
    child.on('close', () => container.children.delete(child));
    return child;
  }

  async function endContainer(container, code = 137) {
    container.running = false;
    for (const child of [...container.children]) await endTree(child);
    container.children.clear();
    settle(container, code);
  }

  function say(container, line) {
    container.lines.push(line);
    for (const f of container.listeners) f(line);
  }

  async function runGate(container) {
    const env = container.env;
    const moneyStopUsd = Number(env.FULLSHIFT_MONEY_STOP_USD);
    const gate = await startGate({
      upstream: env.FULLSHIFT_UPSTREAM,
      key: env.FULLSHIFT_KEY || undefined,
      pay: env.FULLSHIFT_PAY,
      prices: env.FULLSHIFT_KEY ? loadPrices() : {},
      moneyStopUsd: Number.isFinite(moneyStopUsd) ? moneyStopUsd : Infinity,
      hosts: (env.FULLSHIFT_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
      listenHost: '127.0.0.1',
    });
    const out = (o) => say(container, JSON.stringify(o));
    out({ event: 'ready', meterPort: gate.meterPort, proxyPort: gate.proxyPort, token: gate.token });
    let stopped = false;
    const watch = setInterval(() => {
      if (!stopped && Number.isFinite(moneyStopUsd) && gate.spentUsd() >= moneyStopUsd) {
        stopped = true;
        out({ event: 'money stop' });
      }
    }, 50);
    container.gateEnd = async (writeRecord) => {
      clearInterval(watch);
      const record = await gate.close();
      if (writeRecord && env.FULLSHIFT_RECORD) {
        const file = mapPath(container, env.FULLSHIFT_RECORD);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(record));
      }
    };
  }

  async function gone(container, writeRecord) {
    if (container.gateEnd) {
      const end = container.gateEnd;
      container.gateEnd = null;
      await end(writeRecord);
    }
    await endContainer(container, writeRecord ? 0 : 137);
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

  function find(name) {
    const c = containers.get(name);
    if (!c) throw new Error(`No such container: ${name}`);
    return c;
  }

  const api = {
    calls,
    networks,
    containers,
    async isAvailable() {
      return true;
    },
    async buildImage({ tag }) {
      note('buildImage', { tag });
    },
    async hasImage({ tag }) {
      note('hasImage', { tag });
      return true;
    },
    async createNetwork({ runId, name, internal }) {
      note('createNetwork', { runId, name, internal: Boolean(internal) });
      names(runId);
      if (!name.includes(runId)) throw new Error('Name must hold the run id');
      networks.set(name, { name, runId, internal: Boolean(internal) });
    },
    async startContainer({ runId, name, image, networks: nets = [], env = {}, mounts = [], workdir, command = [], addHosts = [], user, capAdd }) {
      note('startContainer', {
        runId, name, image, networks: [...nets], env: { ...env },
        mounts: mounts.map((m) => ({ ...m })), workdir, command: [...command], addHosts: [...addHosts],
        ...(user === undefined ? {} : { user }), ...(capAdd === undefined ? {} : { capAdd: [...capAdd] }),
      });
      names(runId);
      if (!name.includes(runId)) throw new Error('Name must hold the run id');
      for (const n of nets) if (!networks.has(n)) throw new Error(`No such network: ${n}`);
      const container = {
        name, runId, image, networks: [...nets], env: { ...env }, mounts: mounts.map((m) => ({ ...m })), workdir,
        running: true, exited: false, exitCode: null, children: new Set(), lines: [], listeners: new Set(), waiters: [],
        gate: /gate/.test(image),
      };
      containers.set(name, container);
      if (container.gate) {
        await runGate(container);
      } else if (command.length) {
        // the first program of the tool's container needs Linux: here a program that only waits stands in for it
        const shown = command[0] === 'python3' ? ['node', '-e', 'setInterval(() => {}, 1000)'] : command;
        const child = launch(container, shown, {}, workdir);
        child.stdout.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((l) => say(container, l)));
        child.on('close', (code) => settle(container, code ?? 1));
      }
    },
    // the real one changes owners on the computer: here it is only noted
    async handFolder({ runId, name, image, folder, uid, gid }) {
      note('handFolder', { runId, name, image, folder, uid, gid });
    },
    exec({ name, command = [], env = {}, workdir, user }) {
      note('exec', { name, command: [...command], env: { ...env }, workdir, ...(user === undefined ? {} : { user }) });
      // a command of the user fullshift is only noted: on the real computer it could end the tester's own programs
      // (the job's setup and the connector's settings files also run as fullshift and really run here)
      const endsPrograms = command[0] === 'chmod' || command.some((c) => String(c).includes('process.kill(-1'));
      if (user === 'fullshift' && endsPrograms) return launch(find(name), ['node', '-e', ''], env, workdir);
      return launch(find(name), command, env, workdir);
    },
    async execToEnd(options) {
      const child = api.exec(options);
      const result = await toEnd(child);
      await endTree(child);
      return result;
    },
    followLogs({ name, onLine }) {
      note('followLogs', { name });
      const container = find(name);
      let live = true;
      const feed = (l) => live && onLine(l);
      queueMicrotask(() => container.lines.slice().forEach(feed));
      container.listeners.add(feed);
      return {
        closed: new Promise((resolve) => (container.exited ? resolve() : container.waiters.push(resolve))),
        async stop() {
          live = false;
          container.listeners.delete(feed);
        },
      };
    },
    waitExit({ name }) {
      note('waitExit', { name });
      const container = find(name);
      if (container.exited) return Promise.resolve(container.exitCode);
      return new Promise((r) => container.waiters.push(r));
    },
    async stop({ name }) {
      note('stop', { name });
      const container = containers.get(name);
      if (container) await gone(container, true);
    },
    async kill({ name }) {
      note('kill', { name });
      const container = containers.get(name);
      if (container) await gone(container, false);
    },
    async addressOf({ name, network }) {
      note('addressOf', { name, network });
      if (!find(name).networks.includes(network)) throw new Error('No address on that network');
      return '127.0.0.1';
    },
    async machine() {
      return { cpus: 4, memoryBytes: 8 * 1024 ** 3 };
    },
    async removeRun({ runId }) {
      note('removeRun', { runId });
      names(runId);
      for (const container of [...containers.values()]) {
        if (container.runId !== runId || !container.name.includes(runId)) continue;
        await gone(container, false);
        containers.delete(container.name);
      }
      for (const net of [...networks.values()]) {
        if (net.runId === runId && net.name.includes(runId)) networks.delete(net.name);
      }
    },
    // for tests: things left behind by one run, and a container that belongs to another run
    leftovers(runId) {
      return [...containers.keys(), ...networks.keys()].filter((n) => n.includes(runId));
    },
    plantOtherRun(runId) {
      networks.set(`fullshift-${runId}-inner`, { name: `fullshift-${runId}-inner`, runId, internal: true });
      containers.set(`fullshift-${runId}-tool`, {
        name: `fullshift-${runId}-tool`, runId, image: 'other', networks: [], env: {}, mounts: [], running: true,
        exited: false, children: new Set(), lines: [], listeners: new Set(), waiters: [],
      });
      return `fullshift-${runId}-tool`;
    },
  };
  return api;
}
