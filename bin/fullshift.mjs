#!/usr/bin/env node
// fullshift run <job folder> --connector <name or file> [--money <usd>] [--model <id>] [--out <folder>]
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as docker from '../runner/docker.mjs';
import { runOnce } from '../runner/run-once.mjs';
import { makeReviewer } from '../runner/reviewer.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGES = { tool: 'fullshift-tool:latest', gate: 'fullshift-gate:latest' };
const UPSTREAM = 'https://api.anthropic.com';
const REVIEW_MODEL = 'claude-opus-5-5';

const USAGE = `How to use it:
  fullshift run <job folder> --connector <name or file> [--money <usd>] [--model <id>] [--out <folder>]

  <job folder>   a job made by collect-job
  --connector    a name from runner/connectors (such as claude-code) or the path of a connector file
  --money        a money stop in dollars, lower than the one of the job's size
  --model        the model the tool is to use
  --out          where the record goes (default: fullshift-results here)

The key is read from ANTHROPIC_API_KEY. Docker must be running.
`;

function usageError(message) {
  if (message) process.stderr.write(`${message}\n\n`);
  process.stderr.write(USAGE);
  process.exit(2);
}

function parse(argv) {
  if (argv[0] !== 'run') usageError(argv.length ? `Unknown command: ${argv[0]}` : '');
  const options = {};
  const rest = [];
  const flags = { '--connector': 'connector', '--money': 'money', '--model': 'model', '--out': 'out' };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (Object.hasOwn(flags, arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) usageError(`${arg} needs a value.`);
      options[flags[arg]] = value;
    } else if (arg.startsWith('--')) {
      usageError(`Unknown option: ${arg}`);
    } else {
      rest.push(arg);
    }
  }
  if (rest.length !== 1) usageError('Give one job folder.');
  if (!options.connector) usageError('--connector is missing.');
  if (options.money !== undefined) {
    const money = Number(options.money);
    if (!Number.isFinite(money) || money <= 0) usageError('--money must be a number above zero.');
    options.money = money;
  }
  return { job: rest[0], ...options };
}

function connectorFile(name) {
  const named = join(root, 'runner', 'connectors', `${name}.mjs`);
  if (/^[\w-]+$/.test(name) && existsSync(named)) return named;
  return resolve(name);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const args = parse(process.argv.slice(2));
const jobFolder = resolve(args.job);
if (!existsSync(jobFolder) || !statSync(jobFolder).isDirectory()) usageError(`The job folder does not exist: ${args.job}`);
const connector = connectorFile(args.connector);
if (!existsSync(connector)) usageError(`No connector found for: ${args.connector}`);

const key = process.env.ANTHROPIC_API_KEY;
if (!key) fail('There is no key. Set ANTHROPIC_API_KEY in the environment; it is never taken as an argument.');
if (!(await docker.isAvailable())) fail('Docker is not available. Start Docker and try again.');

try {
  for (const [tag, file] of [[IMAGES.tool, 'tool.Dockerfile'], [IMAGES.gate, 'gate.Dockerfile']]) {
    if (!(await docker.hasImage({ tag }))) {
      process.stdout.write(`Building the image ${tag} ...\n`);
      await docker.buildImage({ file: join(root, 'docker', file), tag, context: root });
    }
  }
} catch (e) {
  fail(`The images could not be built: ${String(e.message).split(key).join('[key]')}`);
}

const abort = new AbortController();
process.on('SIGINT', () => {
  process.stdout.write('\nStopping and taking everything away ...\n');
  abort.abort();
});

const outDir = resolve(args.out ?? 'fullshift-results');
try {
  const result = await runOnce({
    job: jobFolder,
    connector,
    moneyStopUsd: args.money,
    key,
    upstream: UPSTREAM,
    model: args.model,
    outDir,
    workDir: tmpdir(),
    docker,
    signal: abort.signal,
    reviewer: makeReviewer({ address: UPSTREAM, key, model: REVIEW_MODEL }),
  });
  for (const record of result.records) {
    process.stdout.write(`Record: ${join(outDir, `${record.runId}.json`)}${record.scored ? '' : ' (broken by the model maker, not scored)'}\n`);
  }
  const { record } = result;
  process.stdout.write(record.finished ? 'The tool finished the job.\n' : `The tool did not finish: ${record.why}\n`);
  process.exit(abort.signal.aborted ? 130 : 0);
} catch (e) {
  fail(`The run failed: ${String(e?.message ?? e).split(key).join('[key]')}`);
}
