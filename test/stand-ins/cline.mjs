// Stand-in for the Cline program (3.0.77): behaves as the real one was seen to.
import fs from 'node:fs';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('9.9.9');
  process.exit(0);
}

const fail = (text) => {
  console.error(text);
  process.exit(2);
};

// Options end at '--'. Before it, an argument that begins with a dash must be a known option.
let json = false;
let provider = null;
let model = null;
const positional = [];
let optionsEnded = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (optionsEnded || !a.startsWith('-')) {
    positional.push(a);
  } else if (a === '--') {
    optionsEnded = true;
  } else if (a === '--json') {
    json = true;
  } else if (a === '-P') {
    provider = argv[++i];
  } else if (a === '-m') {
    model = argv[++i];
  } else {
    fail(`error: unknown option '${a}'`);
  }
}

const prompt = positional.length ? positional[positional.length - 1] : '';
if (json && !prompt) fail('error: --json does not take a prompt on stdin');

const names = ['CLINE_TELEMETRY_DISABLED', 'DO_NOT_TRACK', 'CLINE_TRUST_WORKSPACE'];
const env = {};
for (const n of names) env[n] = process.env[n] ?? null;
fs.writeFileSync('seen.json', JSON.stringify({ args: argv, prompt, provider, model, env }));

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
out({ type: 'run_start' });
if (prompt === 'crash') {
  out({ type: 'run_result', finishReason: 'error' });
  out({ type: 'error', message: 'the model refused' });
  process.exit(1);
}
fs.writeFileSync('done.txt', 'done');
out({ type: 'run_result', finishReason: 'completed' });
