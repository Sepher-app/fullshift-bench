// Plays `pi --mode rpc --no-session` for the connector test, from the events the
// package documentation names (rpc.md, rpc-commands.md, json.md, rpc-extension-ui.md).
// No model, no network.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') {
  console.log('9.9.9');
  process.exit(0);
}

const modeAt = args.indexOf('--mode');
if (modeAt < 0 || args[modeAt + 1] !== 'rpc' || !args.includes('--no-session')) {
  console.error('wrong args: ' + args.join(' '));
  process.exit(3);
}

fs.writeFileSync(
  'seen.json',
  JSON.stringify({ args, offline: process.env.PI_OFFLINE ?? null, model: process.env.ANTHROPIC_MODEL ?? null }),
);

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ANSWER = 'Use your best judgment and continue';

const assistant = (text, extra = {}) =>
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra } });

async function turn(message, wait) {
  emit({ type: 'agent_start' });
  emit({ type: 'message_end', message: { role: 'user', content: message, timestamp: 1 } });
}

async function settle(text, { slow = false } = {}) {
  assistant(text);
  emit({ type: 'agent_end' });
  if (slow) await sleep(300);
  if (text.endsWith('.')) fs.writeFileSync('done.txt', 'done');
  emit({ type: 'agent_settled', aborted: false });
}

const dialogs = {
  select: { title: 'Allow?', options: ['Allow', 'Block'] },
  confirm: { title: 'Clear?', message: 'Sure?' },
  input: { title: 'Enter a value' },
  editor: { title: 'Edit', prefill: 'a' },
};
const quiet = ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'];

let waiting = null; // the dialog request waiting for its response
let first = true;

async function onPrompt(c) {
  emit({ id: c.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
  const message = c.message;
  await turn(message);
  if (!first) {
    if (message !== ANSWER) process.exit(5);
    return settle('Finished after the answer.');
  }
  first = false;
  if (message === 'ask') return settle('Which file should I change?');
  if (message === 'slow') return settle('All done.', { slow: true });
  if (message === 'modelerror') {
    assistant('', { stopReason: 'error', errorMessage: '529 overloaded' });
    emit({ type: 'auto_retry_end', success: false, attempt: 3, finalError: '529 overloaded' });
    emit({ type: 'agent_end' });
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  if (message.startsWith('ui:')) {
    const method = message.slice(3);
    if (quiet.includes(method)) {
      emit({ type: 'extension_ui_request', id: 'ui-1', method, message: 'hello', title: 'hello', text: 'x' });
      return settle('All done.');
    }
    if (method === 'selectnone') {
      waiting = { id: 'ui-1', method };
      emit({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: [] });
      return;
    }
    waiting = { id: 'ui-1', method };
    emit({ type: 'extension_ui_request', id: 'ui-1', method, ...dialogs[method] });
    return;
  }
  return settle('All done.');
}

function onResponse(c) {
  if (!waiting || c.id !== waiting.id) process.exit(6);
  const { method } = waiting;
  const good =
    (method === 'select' && ['Allow', 'Block'].includes(c.value)) ||
    (method === 'selectnone' && c.cancelled === true && !('value' in c)) ||
    (method === 'confirm' && c.confirmed === true) ||
    ((method === 'input' || method === 'editor') && c.value === ANSWER);
  if (!good) process.exit(7);
  waiting = null;
  fs.writeFileSync(`ui-${method}.json`, JSON.stringify(c));
  return settle('All done.');
}

let buffer = '';
let chain = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buffer += d;
  const parts = buffer.split('\n');
  buffer = parts.pop();
  for (const p of parts) {
    if (!p.trim()) continue;
    let c;
    try {
      c = JSON.parse(p);
    } catch {
      process.exit(4);
    }
    chain = chain.then(() => {
      if (c.type === 'prompt') return onPrompt(c);
      if (c.type === 'extension_ui_response') return onResponse(c);
      process.exit(8);
    });
  }
});
// A tool that is still working when its input closes is ended at once here.
process.stdin.on('end', () => process.exit(0));
