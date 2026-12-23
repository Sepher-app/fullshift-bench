// A stand-in for the `ao` program. State and call log live in the folder named by AO_STATE.
// The request text picks the behaviour: 'ask' asks one question first, 'fail' fails, else done.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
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
  // AO_STATE/mode.txt: 'worktree' makes a git worktree with work in it; 'diverge' also moves the job folder's branch apart.
  const mode = read('mode.txt').trim();
  if (mode === 'worktree' || mode === 'diverge') {
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, stdio: 'ignore' });
    const wt = file('wt');
    git(process.cwd(), 'worktree', 'add', '-b', 'ao/job-1', wt);
    fs.writeFileSync(path.join(wt, 'committed.txt'), 'from the tool commit\n');
    git(wt, 'add', 'committed.txt');
    git(wt, 'commit', '-m', 'tool commit');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed by the tool\n');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'new by the tool\n');
    fs.rmSync(path.join(wt, 'gone.txt'));
    fs.writeFileSync(path.join(wt, 'tool.log'), 'ignored in the worktree\n');
    if (mode === 'diverge') {
      fs.writeFileSync(path.join(process.cwd(), 'other.txt'), 'job folder moved\n');
      git(process.cwd(), 'add', 'other.txt');
      git(process.cwd(), 'commit', '-m', 'job folder moves apart');
    }
  }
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
