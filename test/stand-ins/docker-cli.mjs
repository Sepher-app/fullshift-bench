// A small stand-in for the `docker` program. It writes every call to a log and keeps
// containers and networks in a state file. Its folder comes from FAKE_DOCKER_DIR.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_DOCKER_DIR;
const logFile = path.join(dir, 'log.jsonl');
const stateFile = path.join(dir, 'state.json');
const argv = process.argv.slice(2);

const names = Object.keys(process.env).filter((k) => /^(FULLSHIFT_|ANTHROPIC_)/.test(k));
fs.appendFileSync(logFile, JSON.stringify({ argv, env: names }) + '\n');

const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { containers: [], networks: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));

function option(name) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) out.push(argv[i + 1]);
    else if (argv[i].startsWith(name + '=')) out.push(argv[i].slice(name.length + 1));
  }
  return out;
}
const listed = (kind) => {
  const wanted = option('--filter').filter((f) => f.startsWith('label=')).map((f) => f.slice(6));
  return state[kind].filter((x) => wanted.every((w) => x.labels.includes(w))).map((x) => x.name);
};
const positional = (from) => argv.slice(from).filter((a) => !a.startsWith('-'));

const [a, b] = argv;
if (a === 'version') {
  console.log('27.0.0');
} else if (a === 'create') {
  const name = option('--name')[0];
  state.containers.push({ name, labels: option('--label') });
  save();
  console.log(name);
} else if (a === 'network' && b === 'create') {
  state.networks.push({ name: argv[argv.length - 1], labels: option('--label') });
  save();
} else if (a === 'exec') {
  console.log('exec-output');
} else if (a === 'wait') {
  console.log('7');
} else if (a === 'ps') {
  console.log(listed('containers').join('\n'));
} else if (a === 'network' && b === 'ls') {
  console.log(listed('networks').join('\n'));
} else if (a === 'rm') {
  const gone = positional(1);
  state.containers = state.containers.filter((c) => !gone.includes(c.name));
  save();
} else if (a === 'network' && b === 'rm') {
  const gone = positional(2);
  state.networks = state.networks.filter((n) => !gone.includes(n.name));
  save();
}
process.exit(0);
