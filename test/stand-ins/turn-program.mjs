// Stand-in for a program that ends after each turn. It does nothing until its
// stdin ends, then acts on what it read and on its arguments:
//   node turn-program.mjs <mode> [session] [ms]
// It writes turn-<mode>.json in its folder: what it read, its arguments and
// the value of the env name TURN_MARK.
import fs from 'node:fs';

const [mode, session, ms] = process.argv.slice(2);
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (text += d));
process.stdin.on('end', async () => {
  fs.writeFileSync(
    `turn-${mode}.json`,
    JSON.stringify({ stdin: text, argv: process.argv.slice(2), mark: process.env.TURN_MARK ?? null }),
  );
  const say = (o) => console.log(JSON.stringify(o));
  const sleep = (t) => new Promise((r) => setTimeout(r, t));
  if (mode === 'ask') {
    say({ session: 'sess-1' });
    say({ question: 'Shall I go on?' });
  } else if (mode === 'ask-exit1') {
    say({ session: 'sess-1' });
    say({ question: 'Shall I go on?' });
    process.exitCode = 1;
  } else if (mode === 'ask-sleep') {
    say({ session: 'sess-1' });
    say({ question: 'Shall I go on?' });
    await sleep(Number(ms));
  } else if (mode === 'answer') {
    say({ done: session });
  } else if (mode === 'hang') {
    await sleep(60000);
  } else if (mode === 'exit1') {
    say({ done: 'bad' });
    process.exit(1);
  } else if (mode === 'plain') {
    say({ done: 'plain' });
  }
});
