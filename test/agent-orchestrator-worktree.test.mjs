import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readWorktrees, readStatus } from '../runner/drivers/agent-orchestrator.mjs';

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const H3 = '3'.repeat(40);
const block = (p, h, b) => `worktree ${p}\nHEAD ${h}\n${b ? `branch refs/heads/${b}` : 'detached'}\n\n`;

test('the worktree to use is the only one that is not the job folder', () => {
  const rows = [
    ['job folder alone: nothing to bring', block('/job', H1, 'main'), { worktree: null }],
    ['one more worktree: that one', block('/job', H1, 'main') + block('/tmp/wt', H2, 'ao/job-1'), { worktree: { path: '/tmp/wt', head: H2 } }],
    ['it may come first', block('/tmp/wt', H2, 'ao/job-1') + block('/job', H1, 'main'), { worktree: { path: '/tmp/wt', head: H2 } }],
    ['a detached one counts too', block('/job', H1, 'main') + block('/tmp/wt', H2), { worktree: { path: '/tmp/wt', head: H2 } }],
  ];
  for (const [name, text, want] of rows) assert.deepEqual(readWorktrees(text, '/job'), want, name);
});

test('more than one other worktree is a reason that names them', () => {
  const text = block('/job', H1, 'main') + block('/tmp/one', H2, 'a') + block('/tmp/two', H3, 'b');
  const got = readWorktrees(text, '/job');
  assert.equal(got.worktree, undefined);
  assert.match(got.why, /\/tmp\/one/);
  assert.match(got.why, /\/tmp\/two/);
});

const z = (...parts) => parts.join('\0') + '\0';

test('status -z becomes copies and deletes', () => {
  const rows = [
    ['nothing', '', { copies: [], deletes: [] }],
    ['changed, new and deleted', z(' M a.txt', '?? new.txt', ' D gone.txt'), { copies: ['a.txt', 'new.txt'], deletes: ['gone.txt'] }],
    ['staged ones the same', z('M  a.txt', 'A  b.txt', 'D  c.txt'), { copies: ['a.txt', 'b.txt'], deletes: ['c.txt'] }],
    ['a rename is a delete and a new file', z('R  to.txt', 'from.txt'), { copies: ['to.txt'], deletes: ['from.txt'] }],
    ['a copy deletes nothing', z('C  to.txt', 'from.txt'), { copies: ['to.txt'], deletes: [] }],
    ['a rename without its old name deletes nothing', z('R  to.txt'), { copies: ['to.txt'], deletes: [] }],
    ['a path with spaces and folders', z('?? dir/my file.txt'), { copies: ['dir/my file.txt'], deletes: [] }],
  ];
  for (const [name, text, want] of rows) assert.deepEqual(readStatus(text), want, name);
});

test('a path that would leave the job folder is a reason, not a copy', () => {
  for (const bad of ['../outside.txt', 'a/../../outside.txt', '/etc/passwd']) {
    for (const code of ['??', ' M', ' D']) {
      const got = readStatus(z(`${code} ${bad}`));
      assert.equal(typeof got.why, 'string', `${code} ${bad}`);
      assert.match(got.why, /outside\.txt|passwd/);
      assert.equal(got.copies, undefined);
    }
  }
});
