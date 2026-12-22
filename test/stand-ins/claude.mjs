// Plays `claude` for the connector test. No model, no network.
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}

const wanted = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'];
if (args.join(' ') !== wanted.join(' ')) {
  console.error('wrong args: ' + args.join(' '));
  process.exit(3);
}

const say = (text) => {
  console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text }));
};

function textOf(line) {
  const m = JSON.parse(line);
  if (m.type !== 'user' || m.message?.role !== 'user') throw new Error('not a user message');
  return m.message.content[0].text;
}

const rl = readline.createInterface({ input: process.stdin });
let step = 0;
let request = '';
rl.on('line', (line) => {
  if (!line.trim()) return;
  let text;
  try {
    text = textOf(line);
  } catch {
    console.error('bad input line');
    process.exit(4);
  }
  if (step === 0) {
    request = text;
    step = 1;
    if (request === 'crash') process.exit(2);
    if (request === 'ask') return say('Which file should I change?');
    fs.writeFileSync('done.txt', 'done');
    say('All done.');
    return;
  }
  if (text !== 'Use your best judgment and continue') process.exit(5);
  fs.writeFileSync('done.txt', 'done');
  say('Finished after the answer.');
});
