// A small stand-in for the `docker` program that remembers built image tags.
// `build` stores its --tag, `image inspect` answers by the stored tags, and every call
// is logged with its argument list, the names of the FULLSHIFT_/ANTHROPIC_/PACKAGES
// variables it got, and the value of PACKAGES. Its folder comes from FAKE_DOCKER_DIR.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_DOCKER_DIR;
const logFile = path.join(dir, 'log.jsonl');
const stateFile = path.join(dir, 'state.json');
const argv = process.argv.slice(2);

const names = Object.keys(process.env).filter((k) => /^(FULLSHIFT_|ANTHROPIC_|PACKAGES$)/.test(k));
fs.appendFileSync(logFile, JSON.stringify({ argv, env: names, packages: process.env.PACKAGES ?? null }) + '\n');

const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { images: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));

const [a, b] = argv;
if (a === 'version') {
  console.log('27.0.0');
} else if (a === 'build') {
  const i = argv.indexOf('--tag');
  state.images.push(argv[i + 1]);
  save();
} else if (a === 'image' && b === 'inspect') {
  process.exit(state.images.includes(argv[2]) ? 0 : 1);
}
process.exit(0);
