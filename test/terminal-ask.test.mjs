import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { terminalAsk } from '../runner/terminal-ask.mjs';

const COLUMNS = 20;

// A small screen: plays carriage return, line feed, cursor moves, clear line,
// clear down, and wraps at the last column.
function makeScreen(columns) {
  const rows = [[]];
  let row = 0;
  let col = 0;
  let raw = '';
  const put = (ch) => {
    if (col >= columns) { row += 1; col = 0; }
    while (rows.length <= row) rows.push([]);
    rows[row][col] = ch;
    col += 1;
  };
  const play = (text) => {
    raw += text;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\x1b') {
        const m = /^\x1b\[(\d*)(?:;(\d*))?([A-Za-z])/.exec(text.slice(i));
        if (!m) continue;
        i += m[0].length - 1;
        const n = m[1] === '' ? null : Number(m[1]);
        const k = m[3];
        if (k === 'G') col = Math.max(0, (n ?? 1) - 1);
        else if (k === 'A') row = Math.max(0, row - (n ?? 1));
        else if (k === 'B') { row += n ?? 1; while (rows.length <= row) rows.push([]); }
        else if (k === 'C') col += n ?? 1;
        else if (k === 'D') col = Math.max(0, col - (n ?? 1));
        else if (k === 'K') {
          if (n === 2) rows[row] = [];
          else if (n === 1) { for (let c = 0; c <= col; c += 1) rows[row][c] = ' '; }
          else rows[row].length = Math.min(rows[row].length, col);
        } else if (k === 'J') {
          rows[row].length = Math.min(rows[row].length, col);
          rows.length = row + 1;
        }
      } else if (ch === '\r') col = 0;
      else if (ch === '\n') { row += 1; col = 0; while (rows.length <= row) rows.push([]); }
      else put(ch);
    }
  };
  const lines = () => rows.map((r) => Array.from(r, (c) => c ?? ' ').join('').replace(/\s+$/, ''));
  return { play, lines, text: () => lines().join('\n'), raw: () => raw, row: () => row };
}

function setup() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const screen = makeScreen(COLUMNS);
  const output = new Writable({
    write(chunk, _enc, done) { screen.play(chunk.toString()); done(); },
  });
  output.columns = COLUMNS;
  output.rows = 24;
  output.isTTY = true;
  const asker = terminalAsk({ input, output });
  return { input, screen, asker };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const typeEach = async (input, text) => {
  for (const ch of text) { input.write(ch); await tick(); }
};

test('the question is on the screen the moment it is asked', async () => {
  const { input, screen, asker } = setup();
  const answer = asker.ask('Your name? ');
  await tick();
  assert.match(screen.text(), /Your name\?/);
  input.write('\r');
  assert.equal(await answer, '');
  asker.close();
});

test('the question stays on the screen while typing and after a backspace', async () => {
  const { input, screen, asker } = setup();
  const answer = asker.ask('Name? ');
  await tick();
  await typeEach(input, 'abc');
  assert.match(screen.lines()[0], /^Name\? abc$/);
  input.write('\x7f');
  await tick();
  await typeEach(input, 'd');
  assert.match(screen.lines()[0], /^Name\? abd$/);
  input.write('\r');
  assert.equal(await answer, 'abd');
  asker.close();
});

test('the question stays on the screen when the answer is longer than the line', async () => {
  const { input, screen, asker } = setup();
  const long = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const answer = asker.ask('Name? ');
  await tick();
  await typeEach(input, long);
  assert.equal(screen.lines().join(''), `Name? ${long}`);
  input.write('\x7f');
  await tick();
  assert.equal(screen.lines().join(''), `Name? ${long.slice(0, -1)}`);
  input.write('\r');
  assert.equal(await answer, long.slice(0, -1));
  asker.close();
});

test('a hidden answer shows the question, no letter, no star, and a new line after it', async () => {
  const { input, screen, asker } = setup();
  const answer = asker.askHidden('Key: ');
  await tick();
  assert.match(screen.text(), /Key:/);
  await typeEach(input, 'zq7w');
  input.write('\x7f');
  await tick();
  await typeEach(input, 'x');
  input.write('\r');
  assert.equal(await answer, 'zq7x');
  const raw = screen.raw();
  for (const ch of ['z', 'q', '7', 'w', 'x', '*']) {
    assert.ok(!raw.includes(ch), `output must not hold "${ch}"`);
  }
  assert.match(screen.text(), /Key:/);
  assert.ok(screen.row() >= 1, 'a new line comes after the hidden answer');
  asker.close();
});

test('a hidden question is written once, not again for every typed letter', async () => {
  const { input, screen, asker } = setup();
  const answer = asker.askHidden('Key: ');
  await tick();
  await typeEach(input, 'abc');
  input.write('\r');
  await answer;
  assert.equal(screen.raw().split('Key:').length - 1, 1);
  asker.close();
});

test('typing after a hidden answer is shown again', async () => {
  const { input, screen, asker } = setup();
  const answer = asker.askHidden('Key: ');
  await tick();
  input.write('s\r');
  await answer;
  await typeEach(input, 'hey');
  assert.match(screen.raw(), /hey/);
  asker.close();
});

test('a pasted hidden answer is not shown anywhere', async () => {
  const { input, screen, asker } = setup();
  const answer = asker.askHidden('Key: ');
  await tick();
  input.write('pw9vjk');
  await tick();
  input.write('\r');
  assert.equal(await answer, 'pw9vjk');
  const raw = screen.raw();
  for (const ch of ['p', 'w', '9', 'v', 'j', '*']) {
    assert.ok(!raw.includes(ch), `output must not hold "${ch}"`);
  }
  asker.close();
});

test('after a hidden answer, history, undo and kill-ring keys bring back nothing of it', async () => {
  const { input, screen, asker } = setup();
  const hidden = asker.askHidden('Key: ');
  await tick();
  await typeEach(input, 'sec7ret one two');
  input.write('\x17'); // Ctrl+W
  await tick();
  input.write('\x15'); // Ctrl+U
  await tick();
  await typeEach(input, 'kv8mn');
  input.write('\r');
  assert.equal(await hidden, 'kv8mn');
  const next = asker.ask('Next? ');
  await tick();
  for (const key of ['\x1b[A', '\x1b[B', '\x10', '\x12', '\x19', '\x1b\x19', '\x1f']) {
    input.write(key);
    await tick();
  }
  input.write('\r');
  assert.equal(await next, '');
  const raw = screen.raw();
  for (const part of ['sec7', 'ret', 'one', 'two', 'kv8', 'mn']) {
    assert.ok(!raw.includes(part), `output must not hold "${part}"`);
  }
  asker.close();
});

test('Ctrl+C is heard before, during and after a hidden question', async () => {
  const { input, asker } = setup();
  let heard = 0;
  asker.readline.on('SIGINT', () => { heard += 1; });
  await tick();
  input.write('\x03');
  await tick();
  assert.equal(heard, 1, 'before');
  const hidden = asker.askHidden('Key: ');
  await tick();
  input.write('\x03');
  await tick();
  assert.equal(heard, 2, 'during');
  input.write('k\r');
  await hidden;
  input.write('\x03');
  await tick();
  assert.equal(heard, 3, 'after');
  const next = asker.ask('Next? ');
  await tick();
  input.write('\x03');
  await tick();
  assert.equal(heard, 4, 'at the next question');
  input.write('\r');
  await next;
  asker.close();
});

test('when the input ends before an answer, the question resolves to undefined', async () => {
  const { input, asker } = setup();
  const answer = asker.ask('Name? ');
  await tick();
  input.end();
  assert.equal(await answer, undefined);
  asker.close();
});
