import { test } from 'node:test';
import assert from 'node:assert/strict';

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
