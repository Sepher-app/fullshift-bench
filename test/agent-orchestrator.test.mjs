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
