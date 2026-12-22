import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.argv.includes('--version')) {
  console.log('stand-in 1.2.3');
  process.exit(0);
}

const forever = () => setInterval(() => {}, 1000);
const rl = readline.createInterface({ input: process.stdin });
const lines = [];
let waiting = null;
rl.on('line', (line) => {
  if (waiting) {
    const w = waiting;
    waiting = null;
    w(line);
  } else lines.push(line);
});
const next = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => (waiting = r)));

const request = (await next()).trim();

if (request === 'finish') {
  fs.writeFileSync('done.txt', 'done');
  console.log('DONE');
  process.exit(0);
} else if (request === 'ask twice') {
  for (const n of [1, 2]) {
    console.log(`ASK question ${n}?`);
    const answer = await next();
    console.log(`GOT ${answer}`);
  }
  fs.writeFileSync('done.txt', 'done');
  console.log('DONE');
  process.exit(0);
} else if (request === 'ask forever') {
  for (;;) {
    console.log('ASK again?');
    await next();
  }
} else if (request === 'hang with child') {
  const here = fileURLToPath(import.meta.url);
  const code = `require('fs').writeFileSync('child.pid', String(process.pid)); setInterval(() => {}, 1000);`;
  spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  void here;
  forever();
} else if (request === 'crash') {
  console.error('the tool broke badly');
  process.exit(1);
} else if (request.startsWith('env ')) {
  console.log(`ENV ${process.env[request.slice(4)]}`);
  console.log('DONE');
  process.exit(0);
} else {
  console.error(`unknown request ${request}`);
  process.exit(2);
}
