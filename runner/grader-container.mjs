// Grading points 1 to 3 in a fresh container: after the tool's container is gone, from the
// tool image, on its own internal network with a second gate that has no key and lets through
// only the registries. Only this container is given the job folder (and so hidden/).
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { names } from './docker.mjs';

const runnerFolder = dirname(fileURLToPath(import.meta.url));
const READY_WAIT_MS = 120000;
export const DEFAULT_LIMIT_MS = 90 * 60000;
const LOG_WAIT_MS = 10000;
const POINTS_MARK = 'FULLSHIFT_POINTS ';

/** The points when the grader's output holds exactly one marked line with exactly the points 1, 2 and 3, each once and each true or false. */
function takePoints(marked) {
  const none = (reason) => ({ points: null, why: `The grader gave no points: ${reason}.` });
  if (marked.length !== 1) return none(marked.length === 0 ? 'its output has no points line' : 'its output has more than one points line');
  let points;
  try {
    points = JSON.parse(marked[0]);
  } catch {
    return none('the points line is not JSON');
  }
  if (!Array.isArray(points) || points.length !== 3) return none('there are not exactly three points');
  const seen = new Set();
  for (const p of points) {
    if (p === null || typeof p !== 'object' || ![1, 2, 3].includes(p.point) || seen.has(p.point)) {
      return none('the points are not 1, 2 and 3, each once');
    }
    if (typeof p.passed !== 'boolean') return none(`point ${p.point} is neither passed nor failed`);
    seen.add(p.point);
  }
  return { points: [...points].sort((a, b) => a.point - b.point), why: null };
}

/** The proxy settings of a container, in capitals and in small letters (curl reads only the small ones). */
export function proxyEnv(proxy, address) {
  const noProxy = [address, '127.0.0.1', 'localhost', '::1'].join(',');
  return {
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: noProxy,
    https_proxy: proxy, http_proxy: proxy, no_proxy: noProxy,
  };
}

/** What a container may use of the machine: the size the record says. */
export function limitsOf(size) {
  return {
    ...(size?.cpus === undefined ? {} : { cpus: size.cpus }),
    ...(size?.memoryBytes === undefined ? {} : { memory: size.memoryBytes }),
  };
}

/** Gives the points of 1 to 3, or `{ points: null, why }` when the grader could not give them. */
export async function gradeInContainer({ runId, jobFolder, toolFolder, workDir, docker, images, signal, limitMs = DEFAULT_LIMIT_MS, machine = null }) {
  const n = names(runId);
  const out = `${n.graderNet}-out`;
  const runFolder = resolve(workDir, `fullshift-${runId}`);
  const scratch = join(runFolder, 'scratch');
  const marked = [];
  let graderLogs = null;
  let aborted = false;
  let graderUp = false;
  let logs = null;
  let timer = null;
  const wakeups = new Set();
  const onAbort = () => {
    aborted = true;
    for (const w of wakeups) w();
    if (graderUp) docker.kill({ name: n.grader }).catch(() => {});
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (aborted) return { points: null, why: 'The run was aborted before grading.' };
    // nothing is written here by the grader or by any test
    mkdirSync(scratch, { recursive: true });

    await docker.createNetwork({ runId, name: n.graderNet, internal: true, isolated: true });
    await docker.createNetwork({ runId, name: out, internal: false });

    // the second gate: no key, no upstream, only the registries
    let ready = null;
    let readyNow;
    const readyP = new Promise((r) => (readyNow = r));
    wakeups.add(() => readyNow(null));
    await docker.startContainer({ runId, name: n.graderGate, image: images.gate, networks: [n.graderNet, out], env: {}, mounts: [] });
    logs = docker.followLogs({
      name: n.graderGate,
      onLine: (line) => {
        try {
          const event = JSON.parse(line);
          if (event?.event === 'ready') {
            ready = event;
            readyNow(event);
          }
        } catch {
          // not an event
        }
      },
    });
    const readyTimer = setTimeout(() => readyNow(null), READY_WAIT_MS);
    await readyP;
    clearTimeout(readyTimer);
    if (aborted) return { points: null, why: 'The run was aborted during grading.' };
    if (!ready) throw new Error('The grader\'s gate did not say it was ready');
    const address = await docker.addressOf({ name: n.graderGate, network: n.graderNet });
    const proxy = `http://${address}:${ready.proxyPort}`;

    graderUp = true;
    await docker.startContainer({
      runId,
      name: n.grader,
      image: images.tool,
      networks: [n.graderNet],
      env: proxyEnv(proxy, address),
      ...limitsOf(machine),
      mounts: [
        { source: resolve(jobFolder), target: '/fullshift/job', readOnly: true },
        { source: resolve(toolFolder), target: '/fullshift/tool', readOnly: true },
        { source: scratch, target: '/fullshift/scratch' },
        { source: runnerFolder, target: '/fullshift/runner', readOnly: true },
      ],
      workdir: '/fullshift/scratch',
      command: ['node', '/fullshift/runner/grade-box.mjs', '/fullshift/job', '/fullshift/tool'],
      // root, to start every test command as the user fullshift and to end its programs: no other power
      user: 'root',
      capAdd: ['KILL', 'SETGID', 'SETUID'],
    });
    graderLogs = docker.followLogs({
      name: n.grader,
      onLine: (line) => {
        if (line.startsWith(POINTS_MARK)) marked.push(line.slice(POINTS_MARK.length));
      },
    });
    let timedOut = false;
    timer = setTimeout(() => {
      timedOut = true;
      docker.kill({ name: n.grader }).catch(() => {});
    }, limitMs);
    const exitCode = await docker.waitExit({ name: n.grader });
    clearTimeout(timer);
    timer = null;
    if (aborted) return { points: null, why: 'The run was aborted during grading.' };
    if (timedOut) return { points: null, why: 'The grading ran past its time limit.' };
    // the last of the output arrives before the log ends
    await Promise.race([graderLogs.closed, new Promise((r) => setTimeout(r, LOG_WAIT_MS).unref())]);
    if (exitCode !== 0) return { points: null, why: `The grader ended with exit code ${exitCode}, so it gave no points.` };
    return takePoints(marked);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      if (graderLogs) await graderLogs.stop();
    } catch {
      // the end goes on whatever fails
    }
    signal?.removeEventListener('abort', onAbort);
    try {
      if (logs) await logs.stop();
    } catch {
      // the end goes on whatever fails
    }
    try {
      await docker.removeRun({ runId });
    } catch {
      // the end goes on whatever fails
    }
    try {
      rmSync(runFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // the end goes on whatever fails
    }
  }
}
