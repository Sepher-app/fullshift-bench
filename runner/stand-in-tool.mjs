// A stand-in tool, connector and program in one file (it is mounted alone as the connector,
// so it imports only node: modules). It never calls a model or the network.
// It can finish exactly one kind of job: add twice(n) to sample-sum.mjs. Anything else it leaves alone.
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);

export default {
  name: 'stand-in',
  start({ request }) {
    return { program: process.execPath, args: [here, 'run'], input: `${String(request).replace(/\r?\n/g, ' ')}\n` };
  },
  read(line) {
    if (line.trim() === 'DONE') return { finished: true };
    return null;
  },
  answer(text) {
    return `${text}\n`;
  },
  version: {
    program: process.execPath,
    args: [here, '--version'],
    read(output) {
      const m = /stand-in (\S+)/.exec(output);
      return m ? m[1] : null;
    },
  },
};

async function program() {
  if (process.argv.includes('--version')) {
    console.log('stand-in 1.0.0');
    return;
  }
  const rl = readline.createInterface({ input: process.stdin });
  const request = await new Promise((resolve) => {
    rl.once('line', resolve);
    rl.once('close', () => resolve(''));
  });
  if (fs.existsSync('sample-sum.mjs') && /twice\s*\(\s*n\s*\)/.test(request)) {
    fs.appendFileSync('sample-sum.mjs', '\nexport function twice(n) {\n  return n * 2;\n}\n');
  }
  console.log('DONE');
  process.exit(0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(here)) await program();
