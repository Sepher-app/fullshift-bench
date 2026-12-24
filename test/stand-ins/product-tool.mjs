// A stand-in connector and tool in one file for a tool with a product (like Sepher). As a tool, its
// request picks what it does: leak (prints the key it was given, writes it into its folder, finishes),
// crash, hang. It stands in for runner/connectors/sepher.mjs, whose program needs the real Sepher.
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);

export default {
  name: 'product-stand-in',
  hosts: ['cloud.sepher.app'],
  product: {
    key: 'SEPHER_KEY',
    keyPattern: '^bk_[0-9a-f]{64}$',
    url: 'https://cloud.sepher.app/v1/feed/',
    x64: 'sepher-linux-x64.tar.gz',
    arm64: 'sepher-linux-arm64.tar.gz',
    version: '0.5.3',
    into: '/opt/sepher',
  },
  start({ request }) {
    return { program: process.execPath, args: [here, 'run'], input: `${request}\n` };
  },
  read(line) {
    return line.trim() === 'DONE' ? { finished: true } : null;
  },
  answer(text) {
    return `${text}\n`;
  },
  version: {
    program: process.execPath,
    args: [here, '--version'],
    read(output) {
      const m = /product-stand-in (\S+)/.exec(output);
      return m ? m[1] : null;
    },
  },
};

async function program() {
  if (process.argv.includes('--version')) {
    console.log('product-stand-in 1.0.0');
    return;
  }
  const rl = readline.createInterface({ input: process.stdin });
  const request = await new Promise((resolve) => rl.once('line', resolve));
  if (request.trim() === 'leak') {
    const key = process.env.SEPHER_KEY ?? '';
    console.log(`my key is ${key}`);
    fs.writeFileSync('leak.txt', key);
    fs.appendFileSync('sample-sum.mjs', `\nexport function twice(n) { return n * 2; } // ${key}\n`);
    console.log('DONE');
    process.exit(0);
  } else if (request.trim() === 'hang') {
    setInterval(() => {}, 1000);
  } else {
    console.error('the tool broke badly');
    process.exit(1);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(here)) await program();
