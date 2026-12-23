// Driver of Agent Orchestrator, run in the tool's box as /fullshift/driver.mjs.
import { pathToFileURL } from 'node:url';
import { runDriver, outputTail } from './shared.mjs';

const TOOL_FOLDER = '/opt/ao/resources/daemon';
const SERVE_WAIT_MS = 120000;

function lastJson(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === 'object') return v;
    } catch {
      // not JSON: look at the line before
    }
  }
  return null;
}

/** The task id in the output of `ao task start`; throws when there is none. */
export function taskIdFrom(output) {
  const v = lastJson(output);
  if (!v || typeof v.taskId !== 'string' || !v.taskId) throw new Error(`ao task start gave no task id: ${outputTail(output, 300)}`);
  return v.taskId;
}

/** What the result of `ao task wait` means: { step: 'done' | 'question' | 'failed', why? }. */
export function nextStep(code, output) {
  const v = lastJson(output);
  if (code === 0 && v?.status === 'done') return { step: 'done' };
  if (code === 3 && v?.status === 'needs_input') return { step: 'question' };
  const reason = typeof v?.reason === 'string' && v.reason ? v.reason : null;
  return { step: 'failed', why: reason ?? `ao task wait ended with exit ${code}: ${outputTail(output, 300) || 'no output'}` };
}

/** The question in the output of `ao session answer <id>`. */
export function questionFrom(output) {
  const text = String(output ?? '').trim();
  const i = text.indexOf('asks: ');
  return i >= 0 ? text.slice(i + 'asks: '.length).trim() : text;
}

async function main({ request, ask, run, start }) {
  const server = start('ao', ['serve', '--json']);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ao serve did not become ready')), SERVE_WAIT_MS);
    let buffer = '';
    server.stdout?.on('data', (d) => {
      buffer += d;
      if (buffer.includes('\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.on('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`ao serve ended early with exit ${code}`));
    });
    server.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim() || 'main';
  const added = await run('ao', ['project', 'add', '--path', process.cwd(), '--default-branch', branch, '--id', 'job', '--json']);
  if (added.code !== 0) throw new Error(`ao project add failed: ${outputTail(added.stdout + added.stderr, 500)}`);

  const started = await run('ao', ['task', 'start', '--project', 'job', '--worker', '--json', '--', request]);
  if (started.code !== 0) throw new Error(`ao task start failed: ${outputTail(started.stdout + started.stderr, 500)}`);
  const id = taskIdFrom(started.stdout);

  for (;;) {
    const waited = await run('ao', ['task', 'wait', id, '--until', 'done', '--timeout', '24h', '--json']);
    const next = nextStep(waited.code, waited.stdout);
    if (next.step === 'done') return;
    if (next.step === 'failed') throw new Error(next.why);
    const shown = await run('ao', ['session', 'answer', id]);
    const answer = await ask(questionFrom(shown.stdout));
    const sent = await run('ao', ['session', 'answer', id, answer]);
    if (sent.code !== 0) throw new Error(`ao session answer failed: ${outputTail(sent.stdout + sent.stderr, 500)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDriver(main, { toolFolder: TOOL_FOLDER });
}
