import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Loaded inside each test so a missing module fails each test, not the whole file.
const loadConnector = async () => (await import('../runner/connectors/agent-orchestrator.mjs')).default;
const loadDriver = () => import('../runner/drivers/agent-orchestrator.mjs');

test('the Agent Orchestrator connector pays by key, has the same Claude Code package, its driver and its version read', async () => {
  const c = await loadConnector();
  const claude = (await import('../runner/connectors/claude-code.mjs')).default;
  assert.equal(c.name, 'agent-orchestrator');
  assert.equal(c.pays, 'key');
  assert.deepEqual(c.packages, claude.packages.filter((p) => p.startsWith('@anthropic-ai/claude-code')));
  assert.equal(c.driver, '../drivers/agent-orchestrator.mjs');
  assert.equal(c.version.program, '/opt/ao/resources/daemon/ao');
  assert.deepEqual(c.version.args, ['--version']);
  assert.equal(c.version.read('ao version 0.16.2 commit abc123 built today\n'), '0.16.2');
});

test('the Agent Orchestrator downloads are the two checked archives into /opt/ao', async () => {
  const c = await loadConnector();
  const { checkDownloads } = await import('../runner/images.mjs');
  const base = 'https://github.com/OrchestratorInc/agent-orchestrator/releases/download/v0.16.2/';
  assert.deepEqual(checkDownloads(c.downloads), [
    {
      into: '/opt/ao',
      strip: 0,
      x64: { url: `${base}ao-host-linux-x64.tar.gz`, sha256: 'b1cc78f9f191b2f40e95f11945d3679fb8e4aa6a9519d52898c9a2ae928b1888' },
      arm64: { url: `${base}ao-host-linux-arm64.tar.gz`, sha256: 'f1e830a1ca19e8faa8e2f10c9b0d77bbc6c9ad7fce19e3dfac0c582762f74ef8' },
    },
  ]);
});

test('the connector starts the driver with the request as a JSON line and reads and answers in the driver protocol', async () => {
  const c = await loadConnector();
  const s = c.start({ request: 'Make "a" file' });
  assert.equal(s.program, 'node');
  assert.deepEqual(s.args, ['/fullshift/driver.mjs']);
  assert.equal(s.input, JSON.stringify('Make "a" file') + '\n');
  const table = [
    [JSON.stringify({ type: 'question', text: 'Which name?' }), { question: 'Which name?' }],
    [JSON.stringify({ type: 'finished' }), { finished: true }],
    [JSON.stringify({ type: 'crashed', why: 'x' }), { crashed: true }],
    [JSON.stringify({ type: 'other' }), null],
    ['not json', null],
  ];
  for (const [line, want] of table) assert.deepEqual(s.read(line), want, line);
  assert.equal(s.answer('blue'), JSON.stringify('blue') + '\n');
});

test('the task id is read from the start output and anything without one is refused', async () => {
  const { taskIdFrom } = await loadDriver();
  assert.equal(taskIdFrom('{"taskId":"job-1","status":"started"}\n'), 'job-1');
  assert.equal(taskIdFrom('noise\n{"taskId":"job-12"}\n'), 'job-12');
  for (const bad of ['', 'not json', '{}', '{"taskId":""}', '{"taskId":5}']) {
    assert.throws(() => taskIdFrom(bad), undefined, bad);
  }
});

test('a wait result is done on exit 0, a question on exit 3, and otherwise a failure with its reason', async () => {
  const { nextStep } = await loadDriver();
  const table = [
    [0, '{"status":"done"}', { step: 'done' }],
    [3, '{"status":"needs_input"}', { step: 'question' }],
    [1, '{"status":"failed","reason":"the model broke"}', { step: 'failed', why: 'the model broke' }],
    [0, '{"status":"failed","reason":"odd"}', { step: 'failed', why: 'odd' }],
  ];
  for (const [code, out, want] of table) {
    const got = nextStep(code, out);
    assert.equal(got.step, want.step, `${code} ${out}`);
    if (want.why) assert.match(got.why, new RegExp(want.why));
  }
  const odd = nextStep(1, 'garbage');
  assert.equal(odd.step, 'failed');
  assert.ok(odd.why && odd.why.length > 0);
});

test('a wait that ends with another exit, or a status that does not fit its exit, is a failure that shows the output and the exit', async () => {
  const { nextStep } = await loadDriver();
  assert.equal(nextStep(1, '{"status":"needs_input"}').step, 'failed');
  assert.equal(nextStep(3, '{"status":"done"}').step, 'failed');
  const shown = nextStep(2, 'strange words');
  assert.match(shown.why, /exit 2/);
  assert.match(shown.why, /strange words/);
  assert.match(nextStep(2, '').why, /no output/);
});

test('a failed ao program is reported with its output and its error text, and a good one passes', async () => {
  const { mustSucceed } = await loadDriver();
  assert.doesNotThrow(() => mustSucceed('ao x', { code: 0, stdout: 'a', stderr: 'b' }));
  assert.throws(() => mustSucceed('ao x', { code: 1, stdout: 'out text ', stderr: 'err text' }), /ao x failed: out text err text/);
});

test('the question text is what follows "asks: ", or the whole output when that form is missing', async () => {
  const { questionFrom } = await loadDriver();
  const table = [
    ['job-1 asks: Which name should I use?\n', 'Which name should I use?'],
    ['job-12 asks: A: or B?', 'A: or B?'],
    ['  Which name?  \n', 'Which name?'],
  ];
  for (const [out, want] of table) assert.equal(questionFrom(out), want, out);
});

test('the whole output is read as one JSON value, also over many lines and after noise', async () => {
  const { readJson, taskIdFrom } = await loadDriver();
  const many = JSON.stringify({ taskId: 'job-1', status: 'started' }, null, 2);
  assert.equal(taskIdFrom(many + '\n'), 'job-1');
  assert.deepEqual(readJson('noise\n' + many), { taskId: 'job-1', status: 'started' });
  assert.equal(readJson('plain words'), null);
});

test('a failed wait takes its reason from the error JSON on stderr', async () => {
  const { nextStep } = await loadDriver();
  const status = JSON.stringify({ status: 'failed' }, null, 2);
  assert.match(nextStep(1, status, JSON.stringify({ error: { message: 'model broke' } }, null, 2)).why, /model broke/);
  assert.match(nextStep(1, status, JSON.stringify({ error: 'plain' })).why, /plain/);
  assert.equal(nextStep(3, JSON.stringify({ status: 'needs_input' }, null, 2), '{"error":"x"}').step, 'question');
});

const pendingJson = (...pending) => JSON.stringify({ sessionId: 'job-1', pending }, null, 2);
const ask1 = { sessionId: 'job-1', requestId: 'r1', activityKind: 'user_input', summary: 'Sum?', detail: { message: 'Which name?', schema: { properties: { name: { title: 'Name' } } } } };
const askMany = {
  requestId: 'r2',
  activityKind: 'user_input',
  summary: 'Several',
  detail: {
    schema: {
      properties: {
        color: { title: 'Color', enum: ['red', 'blue'] },
        color_custom: { title: 'Other color' },
        size: { description: 'How big' },
        size_other: {},
        note_custom: { title: 'Note' },
      },
    },
  },
};
const approval = {
  requestId: 'r3',
  activityKind: 'approval',
  summary: 'Run a command',
  detail: {
    command: 'rm -rf x',
    decisions: [
      { id: 'deny', label: 'Deny' },
      { id: 'allow_always', label: 'Allow always' },
      { id: 'allow_once', label: 'Allow once' },
    ],
  },
};

test('one waiting question is read, shown by its message, and answered once without --request', async () => {
  const { pendingFrom, questionText, answerArgs } = await loadDriver();
  const [q] = pendingFrom(pendingJson(ask1));
  assert.equal(questionText(q), 'Which name?');
  assert.deepEqual(answerArgs('job-1', q, 'blue', false), ['session', 'answer', 'job-1', '--', 'blue']);
  assert.deepEqual(answerArgs('job-1', q, '-dash', false).slice(-2), ['--', '-dash']);
});

test('entries of the waiting list that are not objects are left out', async () => {
  const { pendingFrom } = await loadDriver();
  const out = JSON.stringify({ sessionId: 'job-1', pending: ['text', 7, null, { requestId: 'r1', activityKind: 'user_input', summary: 'S' }] });
  const list = pendingFrom(out);
  assert.equal(list.length, 1);
  assert.equal(list[0].requestId, 'r1');
});

test('a question with several fields lists them with their choices and takes one answer for each, without the _custom and _other twins', async () => {
  const { pendingFrom, questionText, fieldNames, answerArgs } = await loadDriver();
  const [q] = pendingFrom(pendingJson(askMany));
  assert.deepEqual(fieldNames(q), ['color', 'size', 'note_custom']);
  const text = questionText(q);
  assert.match(text, /Several/);
  assert.match(text, /Color \(red, blue\)/);
  assert.match(text, /How big/);
  assert.deepEqual(answerArgs('job-1', q, 'x', false), ['session', 'answer', 'job-1', '--', 'x', 'x', 'x']);
});

test('an approval is answered with the id of a decision and its request id, preferring allow for this once', async () => {
  const { pendingFrom, answerArgs, chooseDecision, questionText } = await loadDriver();
  const [q] = pendingFrom(pendingJson(approval));
  assert.match(questionText(q), /rm -rf x/);
  assert.deepEqual(answerArgs('job-1', q, 'yes please', false), ['session', 'answer', 'job-1', '--request', 'r3', '--', 'allow_once']);
  assert.equal(chooseDecision(q.decisions, 'Deny'), 'deny');
  const d = (id, label = id) => ({ id, label });
  assert.equal(chooseDecision([d('reject'), d('cancel'), d('go', 'Continue')]), 'go');
  assert.equal(chooseDecision([d('Approve all'), d('x', 'Accept once')]), 'x');
  assert.equal(chooseDecision([d('deny'), d('cancel')]), null);
});

test('two waiting requests are each a question and each answer names its request', async () => {
  const { pendingFrom, answerArgs } = await loadDriver();
  const list = pendingFrom(pendingJson(ask1, askMany));
  assert.equal(list.length, 2);
  assert.deepEqual(answerArgs('job-1', list[0], 'a', true).slice(0, 5), ['session', 'answer', 'job-1', '--request', 'r1']);
  assert.deepEqual(answerArgs('job-1', list[1], 'a', true).slice(3, 5), ['--request', 'r2']);
});

test('nothing waiting any more is waited again, and five times in a row is a plain crash', async () => {
  const { pendingFrom, nextAction } = await loadDriver();
  assert.deepEqual(pendingFrom(pendingJson()), []);
  assert.equal(pendingFrom('not json'), null);
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const s = nextAction([], n);
    assert.equal(s.action, 'again');
    n = s.emptyInRow;
  }
  const last = nextAction([], n);
  assert.equal(last.action, 'crash');
  assert.match(last.why, /nothing was waiting/);
  assert.deepEqual(nextAction([{}], 3), { action: 'answer', emptyInRow: 0 });
});

// ---- bringing a worktree into the job folder, with real git in temporary folders ----
const gitRun = async (program, args, { cwd } = {}) => {
  const r = spawnSync(program, args, { cwd, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const gitIn = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function makeJob(extraWorktrees = []) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-bring-'));
  const job = path.join(base, 'job');
  fs.mkdirSync(job);
  gitIn(job, 'init', '-q', '-b', 'main');
  gitIn(job, 'config', 'core.autocrlf', 'false');
  put(job, 'a.txt', 'a\n');
  put(job, 'b.txt', 'b\n');
  gitIn(job, 'add', '.');
  gitIn(job, 'commit', '-q', '-m', 'first');
  const tree = (name) => {
    const dir = path.join(base, 'wt', name);
    gitIn(job, 'worktree', 'add', '-q', '-b', `ao/${name}`, dir);
    return dir;
  };
  const wt = tree('job-1');
  const others = extraWorktrees.map(tree);
  return { base, job, wt, others, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('the worktree named like the task id is taken and the helpers of the agent are removed too', async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob(['helper-a', 'helper-b']);
  try {
    put(t.wt, 'new.txt', 'from the task\n');
    put(t.others[0], 'helper.txt', 'not wanted\n');
    await bringWorktree(gitRun, t.job, { taskId: 'job-1' });
    assert.equal(read(t.job, 'new.txt'), 'from the task\n');
    assert.equal(fs.existsSync(path.join(t.job, 'helper.txt')), false);
    const left = gitIn(t.job, 'worktree', 'list', '--porcelain').split('worktree ').length - 1;
    assert.equal(left, 1);
  } finally {
    t.done();
  }
});

test('a worktree that cannot be removed crashes with what git said on both outputs', async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob(['helper']);
  try {
    const failing = async (program, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') return { code: 1, stdout: 'SAID-OUT', stderr: 'SAID-ERR' };
      return gitRun(program, args, opts);
    };
    await assert.rejects(bringWorktree(failing, t.job, { taskId: 'job-1' }), /git worktree remove failed: SAID-OUTSAID-ERR/);
  } finally {
    t.done();
  }
});

test('a job folder given through a link is not taken for a worktree of the tool', async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob();
  try {
    const link = path.join(t.base, 'link');
    try {
      fs.symlinkSync(t.job, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      if (e.code === 'EPERM') return; // this computer does not allow links
      throw e;
    }
    put(t.wt, 'via-link.txt', 'x\n');
    await bringWorktree(gitRun, link, { taskId: 'job-1' });
    assert.equal(read(t.job, 'via-link.txt'), 'x\n');
    const left = gitIn(t.job, 'worktree', 'list', '--porcelain').split('worktree ').length - 1;
    assert.equal(left, 1);
  } finally {
    t.done();
  }
});

test('without a worktree named like the task, the only other one is taken, and several unnamed ones crash', async () => {
  const { bringWorktree } = await loadDriver();
  const one = makeJob();
  try {
    put(one.wt, 'x.txt', 'x\n');
    await bringWorktree(gitRun, one.job, { taskId: 'job-9' });
    assert.equal(read(one.job, 'x.txt'), 'x\n');
  } finally {
    one.done();
  }
  const many = makeJob(['helper']);
  try {
    await assert.rejects(bringWorktree(gitRun, many.job, { taskId: 'job-9' }), /more than one worktree/);
  } finally {
    many.done();
  }
});

test("a file the setup left in the job folder gives way to the tool's version, but a change made during the run is a crash", async () => {
  const { bringWorktree, noteSetup } = await loadDriver();
  const t = makeJob();
  try {
    put(t.job, 'a.txt', 'setup edit\n');
    put(t.job, 'setup-new.txt', 'setup new\n');
    const noted = await noteSetup(gitRun, t.job);
    assert.deepEqual(Object.keys(noted).sort(), ['a.txt', 'setup-new.txt']);
    put(t.wt, 'a.txt', 'tool edit\n');
    gitIn(t.wt, 'add', 'a.txt');
    gitIn(t.wt, 'commit', '-q', '-m', 'tool');
    put(t.wt, 'setup-new.txt', 'tool new\n');
    const toolHead = gitIn(t.wt, 'rev-parse', 'HEAD');
    await bringWorktree(gitRun, t.job, { taskId: 'job-1', noted });
    assert.equal(read(t.job, 'a.txt'), 'tool edit\n');
    assert.equal(read(t.job, 'setup-new.txt'), 'tool new\n');
    assert.equal(gitIn(t.job, 'rev-parse', 'HEAD'), toolHead);
  } finally {
    t.done();
  }
  const u = makeJob();
  try {
    put(u.job, 'a.txt', 'setup edit\n');
    const noted = await noteSetup(gitRun, u.job);
    put(u.job, 'a.txt', 'changed again during the run\n');
    put(u.wt, 'a.txt', 'tool edit\n');
    await assert.rejects(bringWorktree(gitRun, u.job, { taskId: 'job-1', noted }), /own change in a\.txt/);
    assert.equal(read(u.job, 'a.txt'), 'changed again during the run\n');
  } finally {
    u.done();
  }
});

test('a file deleted and made again in the worktree is in the job folder with its new content', async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob();
  try {
    gitIn(t.wt, 'rm', '-q', 'a.txt');
    put(t.wt, 'a.txt', 'made again\n');
    await bringWorktree(gitRun, t.job, { taskId: 'job-1' });
    assert.equal(read(t.job, 'a.txt'), 'made again\n');
  } finally {
    t.done();
  }
});

test('a folder where the job folder has a file, and a file where it has a folder, replace them', async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob();
  try {
    put(t.job, 'dir/inner.txt', 'old inner\n');
    put(t.job, 'plain', 'a file\n');
    put(t.wt, 'dir', 'now a file\n');
    put(t.wt, 'plain/deep/inner.txt', 'now a folder\n');
    await bringWorktree(gitRun, t.job, { taskId: 'job-1' });
    assert.equal(read(t.job, 'dir'), 'now a file\n');
    assert.equal(read(t.job, 'plain/deep/inner.txt'), 'now a folder\n');
  } finally {
    t.done();
  }
});

test('a folder that is a repository of its own is copied with everything in it but its .git', async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob();
  try {
    const inner = path.join(t.wt, 'inner-repo');
    fs.mkdirSync(inner);
    gitIn(inner, 'init', '-q', '-b', 'main');
    put(inner, 'file.txt', 'inside\n');
    put(inner, 'sub/more.txt', 'deeper\n');
    gitIn(inner, 'add', '.');
    gitIn(inner, 'commit', '-q', '-m', 'inner');
    await bringWorktree(gitRun, t.job, { taskId: 'job-1' });
    assert.equal(read(t.job, 'inner-repo/file.txt'), 'inside\n');
    assert.equal(read(t.job, 'inner-repo/sub/more.txt'), 'deeper\n');
    assert.equal(fs.existsSync(path.join(t.job, 'inner-repo', '.git')), false);
  } finally {
    t.done();
  }
});

test('a link is copied as a link, also a broken one, and the right to run is kept', { skip: process.platform === 'win32' }, async () => {
  const { bringWorktree } = await loadDriver();
  const t = makeJob();
  try {
    fs.symlinkSync('a.txt', path.join(t.wt, 'good-link'));
    fs.symlinkSync('does-not-exist', path.join(t.wt, 'broken-link'));
    put(t.wt, 'run.sh', '#!/bin/sh\n');
    fs.chmodSync(path.join(t.wt, 'run.sh'), 0o755);
    await bringWorktree(gitRun, t.job, { taskId: 'job-1' });
    assert.equal(fs.readlinkSync(path.join(t.job, 'good-link')), 'a.txt');
    assert.equal(fs.readlinkSync(path.join(t.job, 'broken-link')), 'does-not-exist');
    assert.ok(fs.statSync(path.join(t.job, 'run.sh')).mode & 0o100);
  } finally {
    t.done();
  }
});

test('the worktree whose last folder is the task id is chosen from the list', async () => {
  const { readWorktrees } = await loadDriver();
  const block = (p) => `worktree ${p}\nHEAD ${'1'.repeat(40)}\ndetached\n\n`;
  const text = block('/job') + block('/x/.ao/data/worktrees/job/helper') + block('/x/.ao/data/worktrees/job/job-1');
  assert.equal(readWorktrees(text, '/job', 'job-1').worktree.path, '/x/.ao/data/worktrees/job/job-1');
  assert.equal(typeof readWorktrees(text, '/job', 'job-2').why, 'string');
});

test('when the job folder is not in the list, the first block is the main tree and the rest are the tool\'s', async () => {
  const { readWorktrees } = await loadDriver();
  const block = (p) => `worktree ${p}\nHEAD ${'1'.repeat(40)}\ndetached\n\n`;
  const text = block('/main') + block('/x/.ao/data/worktrees/job/job-1');
  assert.equal(readWorktrees(text, '/elsewhere-job', 'job-1').worktree.path, '/x/.ao/data/worktrees/job/job-1');
});
