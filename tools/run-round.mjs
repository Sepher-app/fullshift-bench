#!/usr/bin/env node
// node tools/run-round.mjs <round file> --slots <list> --out <folder>
// What one round machine runs. Only FULLSHIFT_REALLY=run with ANTHROPIC_API_KEY set makes a real round;
// anything else is a stand-in round and no key is given to anything.
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { productOf } from '../runner/product.mjs';
import { imagesForRun } from '../runner/images.mjs';
import { planRound, readRound } from '../runner/round.mjs';
import { KEY_ENV, secretFrom } from '../runner/seal.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'How to use it:\n  node tools/run-round.mjs <round file> --slots <list, such as 0,1,2> --out <folder>\n';

function stop(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const argv = process.argv.slice(2);
const options = {};
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--slots' || arg === '--out') {
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) stop(`${arg} needs a value.\n${USAGE}`);
    options[arg.slice(2)] = value;
  } else if (arg.startsWith('--')) {
    stop(`Unknown option: ${arg}\n${USAGE}`);
  } else {
    rest.push(arg);
  }
}
if (rest.length !== 1) stop(`Give one round file.\n${USAGE}`);
if (!options.out) stop(`--out is missing.\n${USAGE}`);

let round;
try {
  round = readRound(rest[0]);
} catch (e) {
  stop(e.message);
}
const plan = planRound(round);

let slots;
if (options.slots !== undefined) {
  const parts = options.slots.split(',').map((s) => s.trim());
  slots = parts.map((s) => (/^\d+$/.test(s) ? Number(s) : NaN));
  if (!parts.length || slots.some((s) => !Number.isInteger(s))) {
    stop(`--slots must be a list of slot numbers such as 0,1,2, not "${options.slots}".`);
  }
  const bad = slots.find((s) => !plan.runs[s]);
  if (bad !== undefined) stop(`Slot ${bad} is not a slot of the round ${round.name}, which has slots 0 to ${plan.runs.length - 1}.`);
  if (new Set(slots).size !== slots.length) stop('--slots names a slot twice.');
}

// a real round is refused before Docker is touched when the secret that seals its files is missing or short
if (process.env.FULLSHIFT_REALLY === 'run') {
  if (!process.env.ANTHROPIC_API_KEY) {
    stop('A real round needs the secret ANTHROPIC_API_KEY, and it is missing. Nothing was started.', 2);
  }
  try {
    secretFrom();
  } catch (e) {
    stop(e.message, 2);
  }
}
const planTools = Object.entries(round.pay ?? {}).filter(([, v]) => v === 'plan').map(([t]) => t);
if (process.env.FULLSHIFT_REALLY === 'run' && planTools.length && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  stop(`A real round that pays ${planTools.join(', ')} with a Claude plan needs the secret CLAUDE_CODE_OAUTH_TOKEN (made with "claude setup-token"), and it is missing. Nothing was started.`, 2);
}
// the key of each tool that has a product: read from the environment, then taken out of it
const productKeys = {};
if (process.env.FULLSHIFT_REALLY === 'run') {
  for (const name of round.tools) {
    const product = productOf(await import(pathToFileURL(join(root, 'runner', 'connectors', `${name}.mjs`)).href).catch(() => null));
    if (product && process.env[product.key]) productKeys[product.key] = process.env[product.key];
  }
}
for (const name of round.tools) {
  const product = productOf(await import(pathToFileURL(join(root, 'runner', 'connectors', `${name}.mjs`)).href).catch(() => null));
  if (product) delete process.env[product.key];
}
// no run or tool of this process is ever given the secret of the files
delete process.env[KEY_ENV];

const really = process.env.FULLSHIFT_REALLY === 'run' && Boolean(process.env.ANTHROPIC_API_KEY);
const key = really ? process.env.ANTHROPIC_API_KEY : undefined;
const planToken = really ? process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined : undefined;
// the plan token never stays in this process's environment for anything it starts
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
// nothing of the key stays in this process's environment for anything it starts
if (!really) delete process.env.ANTHROPIC_API_KEY;

const docker = await import('../runner/docker.mjs');
if (!(await docker.isAvailable())) stop('Docker is not available. Start Docker and try again.', 1);

const scrub = (text) => [key, planToken, ...Object.values(productKeys)].reduce((s, secret) => (secret ? s.split(secret).join('[key]') : s), String(text));
// each connector has the image that holds its own tool, built once; the grader has the base image
const imageCache = new Map();
const imagesFor = (connectorFile) => {
  if (!imageCache.has(connectorFile)) {
    imageCache.set(
      connectorFile,
      imagesForRun(connectorFile, {
        docker,
        root,
        onBuild: (tag) => process.stdout.write(`Building the image ${tag} ...\n`),
      }).catch((e) => {
        imageCache.delete(connectorFile);
        throw new Error(`The images could not be built: ${scrub(e.message)}`);
      }),
    );
  }
  return imageCache.get(connectorFile);
};

const abort = new AbortController();
process.on('SIGINT', () => {
  process.stdout.write('\nStopping and taking everything away ...\n');
  abort.abort();
});

const { runRound } = await import('../runner/run-round.mjs');
const extra = really ? {} : (await import('../runner/stand-in.mjs')).standInRound();
const outDir = resolve(options.out);
try {
  await runRound({
    // a stand-in round pays every tool by key and never gets the plan token
    round: really ? round : { ...round, pay: {} },
    slots,
    key,
    planToken,
    productKeys,
    outDir,
    workDir: tmpdir(),
    docker,
    imagesFor,
    signal: abort.signal,
    ...extra,
  });
} catch (e) {
  stop(`The round failed: ${scrub(e?.message ?? e)}`, 1);
}

// a slot that did not start, or a run that was refused, makes this machine fail
import { readdirSync, readFileSync } from 'node:fs';
let refused = 0;
let missing = 0;
for (const f of readdirSync(outDir)) {
  if (!f.startsWith('round-part-') || !f.endsWith('.json')) continue;
  try {
    const part = JSON.parse(readFileSync(join(outDir, f), 'utf8'));
    refused += part.refused?.length ?? 0;
    const gone = Array.isArray(part.missing) ? part.missing : [];
    missing += gone.length;
    for (const m of gone) {
      process.stdout.write(`Missing: ${typeof m === 'string' ? m : JSON.stringify(m)}${part.planOpensAt ? ` (the plan opens ${part.planOpensAt})` : ''}\n`);
    }
  } catch {
    refused += 1;
  }
}
if (missing) stop(`${missing} slot(s) stayed missing because the plan was used up. See the round-part files in ${outDir}.`, 1);
if (refused) stop(`${refused} run(s) did not start. See the round-part files in ${outDir}.`, 1);
process.stdout.write(`${really ? 'Round' : 'Stand-in round'} ${round.name}: records are in ${outDir}\n`);
process.exit(abort.signal.aborted ? 130 : 0);
