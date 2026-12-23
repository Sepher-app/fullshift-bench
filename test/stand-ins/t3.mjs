// Plays `t3` (T3 Code 0.1.17) for the driver tests. No model, no network.
// T3_STATE names a folder where it keeps its state and a log of its calls (calls.jsonl).
// The request text picks what a thread does:
//   'ask'       exit 2, waiting; thread show has the question text 'Which file should I change?'
//   'ask-blank' exit 2, waiting; thread show has no text of the question
//   'reply-q'   exit 0, completed, with a reply that ends in '?'
//   'crash'     exit 1, failed, with error 'the model is gone'
//   anything else: exit 0, completed, and the file done.txt in the working folder
// After thread send the thread is completed with the reply 'All done.'.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const state = process.env.T3_STATE;
const file = (name) => path.join(state, name);

if (args[0] === '--version') {
  console.log('t3 v0.1.17');
  process.exit(0);
}

const readStdin = () => {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
};

const say = (code, object) => {
  console.log(JSON.stringify(object));
  process.exit(code);
};

if (args[0] === 'serve') {
  fs.appendFileSync(file('calls.jsonl'), JSON.stringify({ args, cwd: process.cwd() }) + '\n');
  if (!fs.existsSync(file('project'))) {
    console.error('ServerAlreadyRunningError');
    process.exit(1);
  }
  fs.writeFileSync(file('serve.pid'), String(process.pid));
  fs.writeFileSync(file('ready'), '1');
  setInterval(() => {}, 1000);
} else {
  const sub = args.slice(0, 2).join(' ');
  const input = sub === 'thread start' || sub === 'thread send' ? readStdin() : '';
  fs.appendFileSync(file('calls.jsonl'), JSON.stringify({ args, input, cwd: process.cwd() }) + '\n');
  if (sub === 'thread list') {
    if (!fs.existsSync(file('ready'))) {
      console.error('no server');
      process.exit(1);
    }
    if (!fs.existsSync(file('project'))) {
      console.error('No T3 Code project matches');
      process.exit(1);
    }
    say(0, { threads: [] });
  } else if (sub === 'project add') {
    fs.writeFileSync(file('project'), '1');
    say(0, { ok: true });
  } else if (sub === 'thread start') {
    const mode = input.trim();
    fs.writeFileSync(file('mode'), mode);
    if (mode === 'ask') say(2, { threadId: 'th-1', status: 'waiting', reply: null, error: null });
    if (mode === 'ask-blank') say(2, { threadId: 'th-1', status: 'waiting', reply: null, error: null });
    if (mode === 'reply-q') say(0, { threadId: 'th-1', status: 'completed', reply: 'Shall I go on?', error: null });
    if (mode === 'crash') say(1, { threadId: 'th-1', status: 'failed', reply: null, error: 'the model is gone' });
    fs.writeFileSync(path.join(process.cwd(), 'done.txt'), 'done\n');
    say(0, { threadId: 'th-1', status: 'completed', reply: 'Finished.', error: null });
  } else if (sub === 'thread show') {
    const mode = fs.existsSync(file('mode')) ? fs.readFileSync(file('mode'), 'utf8') : '';
    const messages = [{ role: 'user', text: mode }];
    if (mode === 'ask') messages.push({ role: 'assistant', text: 'Which file should I change?' });
    say(0, { threadId: 'th-1', messages });
  } else if (sub === 'thread send') {
    fs.writeFileSync(path.join(process.cwd(), 'done.txt'), 'done\n');
    say(0, { threadId: 'th-1', status: 'completed', reply: 'All done.', error: null });
  } else {
    console.error('unknown call: ' + args.join(' '));
    process.exit(4);
  }
}
