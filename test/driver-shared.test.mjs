import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delimiter } from 'node:path';
import { parseInputLine, eventLine, readsAsQuestion, outputTail, withToolFolder } from '../runner/drivers/shared.mjs';

test('the input line is a JSON string, anything else is refused', () => {
  assert.equal(parseInputLine('"Make the file"'), 'Make the file');
  assert.equal(parseInputLine('"-x\\nline two"'), '-x\nline two');
  for (const bad of ['{"a":1}', '5', 'plain words', '', 'null', '["a"]']) {
    assert.throws(() => parseInputLine(bad), undefined, bad);
  }
});

test('each event is one JSON line', () => {
  const events = [
    { type: 'question', text: 'Which name?\nPlease' },
    { type: 'finished' },
    { type: 'crashed', why: 'it broke' },
  ];
  for (const e of events) {
    const line = eventLine(e);
    assert.deepEqual(JSON.parse(line), e);
    assert.equal(line.trimEnd().includes('\n'), false);
  }
});

test('a text reads as a question when it ends with a question mark', () => {
  const table = [
    ['Which name?', true],
    ['  Which name?  \n', true],
    ['Done.', false],
    ['Is it? No.', false],
    ['', false],
  ];
  for (const [text, want] of table) assert.equal(readsAsQuestion(text), want, JSON.stringify(text));
});

test('the output tail keeps the end of the text', () => {
  assert.equal(outputTail('short', 100), 'short');
  const text = 'START' + 'x'.repeat(500) + 'THE-END';
  const tail = outputTail(text, 20);
  assert.ok(tail.endsWith('THE-END'));
  assert.ok(!tail.includes('START'));
  assert.ok(tail.length <= 40);
});

test('the tool folder goes at the end of PATH and the environment is not changed', () => {
  const key = process.platform === 'win32' ? 'Path' : 'PATH';
  const env = { [key]: ['/first', '/second'].join(delimiter), OTHER: '1' };
  const out = withToolFolder(env, '/opt/t3');
  assert.equal(out[key], ['/first', '/second', '/opt/t3'].join(delimiter));
  assert.equal(out.OTHER, '1');
  assert.equal(env[key], ['/first', '/second'].join(delimiter));
});
