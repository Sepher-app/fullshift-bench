// A stand-in connector and tool in one file, for a run paid by a plan (like box-tool.mjs).
// As a connector it says pays: 'plan'; as a program its request picks what it does:
//   finish  one request to the model maker, then writes the change
//   send    one request, then ends without finishing (the answer decides what the run shows)
//   spend   one request, then hangs (for the money stop)
// It writes its whole environment to env-seen.json in its folder and prints it.
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);

export default {
  name: 'plan-stand-in',
  pays: 'plan',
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
      const m = /plan-stand-in (\S+)/.exec(output);
      return m ? m[1] : null;
    },
  },
};

async function ask() {
  const headers = { 'content-type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20' };
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) headers.authorization = `Bearer ${process.env.CLAUDE_CODE_OAUTH_TOKEN}`;
  if (process.env.ANTHROPIC_API_KEY) headers['x-api-key'] = process.env.ANTHROPIC_API_KEY;
  await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'claude-opus-5-6', max_tokens: 10, messages: [] }),
  }).then((r) => r.text(), () => '');
}

async function program() {
  if (process.argv.includes('--version')) {
    console.log('plan-stand-in 1.0.0');
    return;
  }
  const seen = JSON.stringify(process.env);
  fs.writeFileSync('env-seen.json', seen);
  console.log(seen);
  const rl = readline.createInterface({ input: process.stdin });
  const request = (await new Promise((resolve) => rl.once('line', resolve))).trim();
  if (request === 'finish') {
    await ask();
    fs.appendFileSync('sample-sum.mjs', '\nexport function twice(n) { return n * 2; }\n');
    console.log('DONE');
    process.exit(0);
  } else if (request === 'send') {
    await ask();
    process.exit(1);
  } else if (request === 'spend') {
    await ask();
    setInterval(() => {}, 1000);
  } else {
    console.error(`unknown request ${request}`);
    process.exit(2);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(here)) await program();
