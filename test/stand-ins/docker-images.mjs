// A stand-in for the `docker` program that remembers built tags. Its folder comes from FAKE_DOCKER_DIR.
// It logs the arguments and the value of PACKAGES (a build argument travels in the environment).
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_DOCKER_DIR;
const logFile = path.join(dir, 'log.jsonl');
const stateFile = path.join(dir, 'state.json');
const argv = process.argv.slice(2);

const env = Object.keys(process.env).filter((k) => /^(FULLSHIFT_|ANTHROPIC_|PACKAGES)/.test(k));
fs.appendFileSync(logFile, JSON.stringify({ argv, env, packages: process.env.PACKAGES }) + '\n');

const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { images: [] };
const tag = () => {
  const i = argv.indexOf('--tag');
  return i >= 0 ? argv[i + 1] : undefined;
};

if (argv[0] === 'version') {
  console.log('27.0.0');
} else if (argv[0] === 'build') {
  state.images.push(tag());
  fs.writeFileSync(stateFile, JSON.stringify(state));
} else if (argv[0] === 'image' && argv[1] === 'inspect') {
  process.exit(state.images.includes(argv[2]) ? 0 : 1);
}
process.exit(0);
