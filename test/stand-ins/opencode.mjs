// Plays `opencode run --standalone --auto --format json -m anthropic/MODEL` for the connector test.
// It does nothing until its stdin ends, ends after each turn, and writes one JSON object a line.
// No model, no network.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('opencode v9.9.9');
  process.exit(0);
}

const SESSION = 'ses_stand_in_1';
const head = ['run', '--standalone', '--auto', '--format', 'json'];
if (head.some((a, i) => args[i] !== a)) {
  console.error('wrong args: ' + args.join(' '));
  process.exit(3);
}
const modelAt = args.indexOf('-m');
if (modelAt >= 0 && !String(args[modelAt + 1]).startsWith('anthropic/')) {
  console.error('wrong model: ' + args[modelAt + 1]);
  process.exit(3);
}
const sessionAt = args.indexOf('--session');
const session = sessionAt >= 0 ? args[sessionAt + 1] : null;
if (session !== null && session !== SESSION) {
  console.error('unknown session: ' + session);
  process.exit(4);
}

const emit = (o) => process.stdout.write(JSON.stringify({ sessionID: SESSION, ...o }) + '\n');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  // begins only now: stdin has been closed
  fs.writeFileSync(session ? 'seen-second.json' : 'seen.json', JSON.stringify({ args, input, key: process.env.ANTHROPIC_API_KEY ?? null }));
  emit({ type: 'step_start', part: { type: 'step-start' } });
  if (!session && input === 'crash') {
    emit({ type: 'error', error: { message: 'boom' } });
    process.exit(1);
  }
  if (!session && input === 'ask') {
    emit({ type: 'text', part: { type: 'text', text: 'Which file should I change?' } });
    emit({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop' } });
    process.exit(0);
  }
  if (session && input !== 'Use your best judgment and continue') process.exit(5);
  fs.writeFileSync('done.txt', 'done');
  emit({ type: 'text', part: { type: 'text', text: 'All done.' } });
  emit({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop' } });
  process.exit(0);
});
