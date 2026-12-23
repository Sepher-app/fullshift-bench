// A stand-in for the `ao` program. State and call log live in the folder named by AO_STATE.
// The request text picks the behaviour: 'ask' asks one question first, 'fail' fails, else done.
// Like the real ao, it prints its JSON over many lines with two spaces of indent, `serve` ends by itself
// once its server (a child of its own) is ready, and a failed wait puts its error JSON on stderr.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const state = process.env.AO_STATE;
const args = process.argv.slice(2);
const file = (name) => path.join(state, name);
const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '');
const out = (o) => console.log(JSON.stringify(o, null, 2));

const [a, b] = args;
if (a === '__server') {
  fs.writeFileSync(file('serve.pid'), String(process.pid));
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  fs.appendFileSync(file('calls.jsonl'), JSON.stringify(args) + '\n');
  if (a === '--version') {
    console.log('ao version 0.16.2 commit test');
  } else if (a === 'serve') {
    const self = fileURLToPath(import.meta.url);
    spawn(process.execPath, [self, '__server'], { detached: true, stdio: 'ignore', env: process.env, windowsHide: true }).unref();
    for (let i = 0; i < 200 && !read('serve.pid'); i++) await new Promise((r) => setTimeout(r, 50));
    out({ status: 'ready', pid: Number(read('serve.pid')) });
  } else if (a === 'stop') {
    const pid = Number(read('serve.pid'));
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    out({ status: 'stopped' });
  } else if (a === 'project' && b === 'add') {
    out({ id: 'job' });
  } else if (a === 'task' && b === 'start') {
    const dash = args.indexOf('--');
    const request = dash >= 0 ? args.slice(dash + 1).join(' ') : '';
    fs.writeFileSync(file('request.txt'), request);
    out({ taskId: 'job-1', status: 'started' });
  } else if (a === 'task' && b === 'wait') {
    const request = read('request.txt');
    if (request === 'fail') {
      out({ status: 'failed' });
      console.error(JSON.stringify({ error: { message: 'the model broke' } }, null, 2));
      process.exit(1);
    } else if (request === 'ask' && !read('answered.txt')) {
      out({ status: 'needs_input' });
      console.error(JSON.stringify({ error: 'needs input' }, null, 2));
      process.exit(3);
    } else {
      out({ status: 'done' });
    }
  } else if (a === 'session' && b === 'answer') {
    const dash = args.indexOf('--');
    if (dash < 0) {
      const waiting = read('request.txt') === 'ask' && !read('answered.txt');
      out({
        sessionId: 'job-1',
        pending: waiting
          ? [
              {
                sessionId: 'job-1',
                requestId: 'req-1',
                activityKind: 'user_input',
                summary: 'Which name should I use?',
                detail: { message: 'Which name should I use?', schema: { properties: { name: { title: 'Name' } } } },
              },
            ]
          : [],
      });
    } else {
      fs.writeFileSync(file('answered.txt'), args.slice(dash + 1).join(' '));
      console.log('ok');
    }
  } else {
    console.error(`unknown call ${args.join(' ')}`);
    process.exit(9);
  }
}
