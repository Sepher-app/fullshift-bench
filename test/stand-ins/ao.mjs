// A stand-in for the `ao` program. State and call log live in the folder named by AO_STATE.
// The request text picks the behaviour: 'ask' asks one question first, 'fail' fails, else done.
import fs from 'node:fs';
import path from 'node:path';

const state = process.env.AO_STATE;
const args = process.argv.slice(2);
const file = (name) => path.join(state, name);
const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '');
fs.appendFileSync(file('calls.jsonl'), JSON.stringify(args) + '\n');
const out = (o) => console.log(JSON.stringify(o));

const [a, b] = args;
if (a === '--version') {
  console.log('ao version 0.16.2 commit test');
} else if (a === 'serve') {
  fs.writeFileSync(file('serve.pid'), String(process.pid));
  out({ status: 'ready' });
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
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
    out({ status: 'failed', reason: 'the model broke' });
    process.exit(1);
  } else if (request === 'ask' && !read('answered.txt')) {
    out({ status: 'needs_input' });
    process.exit(3);
  } else {
    out({ status: 'done' });
  }
} else if (a === 'session' && b === 'answer') {
  if (args[3] === undefined) {
    console.log('job-1 asks: Which name should I use?');
  } else {
    fs.writeFileSync(file('answered.txt'), args[3]);
    console.log('ok');
  }
} else {
  console.error(`unknown call ${args.join(' ')}`);
  process.exit(9);
}
