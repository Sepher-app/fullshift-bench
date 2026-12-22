// A stand-in connector and tool in one file (self-contained, like a real connector).
// As a connector it starts itself; as a program its request picks what it does:
// finish (writes the change), hang, spend (money through the meter, then hang), crash.
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);

export default {
  name: 'box-stand-in',
  start({ request }) {
    return { program: process.execPath, args: [here, 'run'], input: `${request}\n` };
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
      const m = /box-stand-in (\S+)/.exec(output);
      return m ? m[1] : null;
    },
  },
};

async function program() {
  if (process.argv.includes('--version')) {
    console.log('box-stand-in 1.0.0');
    return;
  }
  const rl = readline.createInterface({ input: process.stdin });
  const request = await new Promise((resolve) => rl.once('line', resolve));
  const forever = () => setInterval(() => {}, 1000);
  if (request.trim() === 'finish') {
    fs.appendFileSync('sample-sum.mjs', '\nexport function twice(n) { return n * 2; }\n');
    console.log('DONE');
    process.exit(0);
  } else if (request.trim() === 'hang') {
    forever();
  } else if (request.trim() === 'spend') {
    await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY },
      body: JSON.stringify({ model: 'claude-opus-5-6', max_tokens: 10, messages: [] }),
    }).then((r) => r.text(), () => '');
    forever();
  } else if (request.trim() === 'crash') {
    console.error('the tool broke badly');
    process.exit(1);
  } else {
    console.error(`unknown request ${request}`);
    process.exit(2);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(here)) await program();
