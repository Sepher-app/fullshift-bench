// Driver of T3 Code, run in the tool's box as /fullshift/driver.mjs.
import { pathToFileURL } from 'node:url';
import { runDriver, outputTail, readsAsQuestion } from './shared.mjs';

const TOOL_FOLDER = '/opt/t3';
const SERVE_WAIT_MS = 120000;
const RETRY_MS = 500;
const FALLBACK_QUESTION = 'T3 Code asked a question';

function parseObject(text) {
  try {
    const v = JSON.parse(String(text ?? '').trim());
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/**
 * What the result of `t3 thread start` or `t3 thread send` means:
 * { kind: 'finished' | 'question' | 'waiting' | 'crashed', threadId?, text?, why? }.
 */
export function nextStep({ code, stdout }) {
  const v = parseObject(stdout);
  if (!v) return { kind: 'crashed', why: `t3 gave no JSON (exit ${code}): ${outputTail(stdout, 300) || 'no output'}` };
  const threadId = typeof v.threadId === 'string' ? v.threadId : undefined;
  if (code === 0 && v.status === 'completed') {
    if (readsAsQuestion(v.reply)) return { kind: 'question', threadId, text: v.reply };
    return { kind: 'finished', threadId };
  }
  if (code === 2 && v.status === 'waiting') return { kind: 'waiting', threadId };
  const why = typeof v.error === 'string' && v.error ? v.error : `t3 ended with exit ${code} and status ${v.status ?? 'unknown'}`;
  return { kind: 'crashed', why };
}

/** The text of the last assistant message in the JSON of `t3 thread show`, or null. */
export function questionFromThread(json) {
  const messages = Array.isArray(json?.messages) ? json.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'assistant') {
      return typeof m.text === 'string' && m.text.trim() ? m.text : null;
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main({ request, ask, run, start }) {
  const until = Date.now() + SERVE_WAIT_MS;
  const giveUp = (label, tried) =>
    new Error(`t3 ${label} did not work within ${SERVE_WAIT_MS / 1000} seconds: stdout ${outputTail(tried.stdout, 300) || 'empty'}; stderr ${outputTail(tried.stderr, 300) || 'empty'}`);

  // project add works without a server and holds the data folder's lock for a moment: finish it before serve starts.
  for (;;) {
    const tried = await run('t3', ['project', 'add', '.']);
    if (tried.code === 0) break;
    if (Date.now() > until) throw giveUp('project add', tried);
    await sleep(RETRY_MS);
  }

  const server = start('t3', ['serve', '--host', '127.0.0.1'], { cwd: process.cwd() });
  let serverOutput = '';
  let serverEnded = null;
  server.stdout?.on('data', (d) => (serverOutput = outputTail(serverOutput + d, 1000)));
  server.stderr?.on('data', (d) => (serverOutput = outputTail(serverOutput + d, 1000)));
  server.on('close', (code) => (serverEnded = { code }));

  for (;;) {
    if (serverEnded) throw new Error(`t3 serve ended by itself with exit ${serverEnded.code}: ${outputTail(serverOutput, 300) || 'no output'}`);
    const tried = await run('t3', ['thread', 'list', '--json']);
    if (tried.code === 0) break;
    if (serverEnded) throw new Error(`t3 serve ended by itself with exit ${serverEnded.code}: ${outputTail(serverOutput, 300) || 'no output'}`);
    if (Date.now() > until) throw giveUp('thread list', tried);
    await sleep(RETRY_MS);
  }

  const model = process.env.ANTHROPIC_MODEL;
  const startArgs = ['thread', 'start', '.', '-', '--provider', 'claudeAgent'];
  if (model) startArgs.push('--model', model);
  startArgs.push('--wait', '--json');
  let result = await run('t3', startArgs, { input: request });

  for (;;) {
    const next = nextStep(result);
    if (next.kind === 'finished') return;
    if (next.kind === 'crashed') throw new Error(next.why);
    let text = next.text;
    if (next.kind === 'waiting') {
      const shown = await run('t3', ['thread', 'show', next.threadId, '--json']);
      text = questionFromThread(parseObject(shown.stdout)) ?? FALLBACK_QUESTION;
    }
    const answer = await ask(text);
    result = await run('t3', ['thread', 'send', next.threadId, '-', '--wait', '--json'], { input: answer });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDriver(main, { toolFolder: TOOL_FOLDER });
}
