// The stand-in `ao` with a git worktree. On `task start` it first makes a real worktree outside the job
// folder on a branch of its own, with one commit and work not committed, then plays test/stand-ins/ao.mjs.
// AO_STATE/mode.txt: 'worktree', or 'diverge' (the job folder's branch also moves apart, no fast-forward).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const state = process.env.AO_STATE;
if (args[0] === 'task' && args[1] === 'start') {
  const modeFile = path.join(state, 'mode.txt');
  const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : '';
  if (mode === 'worktree' || mode === 'diverge') {
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, stdio: 'ignore' });
    const wt = path.join(state, 'wt');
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
}
await import('./ao.mjs');
