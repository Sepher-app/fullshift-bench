#!/usr/bin/env node
// fullshift run <job folder> --connector <name or file> [--money <usd>] [--model <id>] [--out <folder>]
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { productKeyProblem, productOf } from '../runner/product.mjs';
import * as docker from '../runner/docker.mjs';
import { runOnce, paysOf } from '../runner/run-once.mjs';
import { imagesForRun } from '../runner/images.mjs';
import { makeReviewer } from '../runner/reviewer.mjs';
import { parseSlotList, planRound, readRound, runMaxUsd, stopOf } from '../runner/round.mjs';
import { readEarlier } from '../runner/collect-round.mjs';
import { openFile, sealFolder, secretFrom } from '../runner/seal.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM = 'https://api.anthropic.com';
const REVIEW_MODEL = 'claude-opus-5-6';

const USAGE = `How to use it:
  fullshift run <job folder> --connector <name or file> [--money <usd>] [--model <id>] [--out <folder>]
  fullshift plan <round file> [--json] [--slots <list>] [--before <records folder>]
  fullshift collect <round file> <records folder> --out <file>
  fullshift add <round file> <round file> ... --out <file>
  fullshift seal <folder> <file>
  fullshift open <encrypted file> <target folder>

  <job folder>   a job made by collect-job
  --connector    a name from runner/connectors (such as claude-code) or the path of a connector file
  --money        a money stop in dollars, lower than the one of the job's size
  --model        the model the tool is to use
  --out          where the record goes (default: fullshift-results here)

  --pay          key or plan: what pays the tool. Needed when both secrets are set.

The key is read from ANTHROPIC_API_KEY and is always needed: the reviewer is paid by it.
To pay the tool with a Claude plan, set CLAUDE_CODE_OAUTH_TOKEN (from claude setup-token)
and use --pay plan; only a connector that starts the unchanged Claude Code may run on a plan.
Neither secret is ever taken as an argument. Docker must be running.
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
  const flags = { '--connector': 'connector', '--money': 'money', '--model': 'model', '--out': 'out', '--pay': 'pay' };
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
  if (options.pay !== undefined && options.pay !== 'key' && options.pay !== 'plan') usageError('--pay must be key or plan.');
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

// fullshift plan <round file> [--json]: no key, no Docker, starts nothing.
// --slots <list> plans only those slots; --before <folder> counts what the records of an earlier run spent.
function planCommand(argv) {
  const json = argv.includes('--json');
  const flags = {};
  const rest = [];
  const args = argv.filter((a) => a !== '--json');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--slots' || args[i] === '--before') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) usageError(`${args[i - 1]} needs a value.`);
      flags[args[i - 1].slice(2)] = value;
    } else {
      rest.push(args[i]);
    }
  }
  if (rest.length !== 1 || rest[0].startsWith('--')) usageError('Give one round file.');
  const bad = (message) => {
    process.stderr.write(`${message}\n`);
    process.exit(2);
  };
  let round;
  try {
    round = readRound(rest[0]);
  } catch (e) {
    return bad(e.message);
  }
  // a real round is refused before anything starts when the secret for its files is missing or short
  if (process.env.FULLSHIFT_REALLY === 'run') {
    // the plan job never sees the key: it is told yes or no in FULLSHIFT_HAS_KEY
    if (process.env.FULLSHIFT_HAS_KEY !== 'yes') {
      process.stderr.write('A real round needs the secret ANTHROPIC_API_KEY, and it is missing (FULLSHIFT_HAS_KEY is not yes). Nothing was started.\n');
      process.exit(1);
    }
    // likewise the plan token, only when a tool of this round is paid by a plan
    if (Object.values(round.pay ?? {}).includes('plan') && process.env.FULLSHIFT_HAS_PLAN !== 'yes') {
      process.stderr.write('A real round with a tool on a Claude plan needs the secret CLAUDE_CODE_OAUTH_TOKEN, and it is missing (FULLSHIFT_HAS_PLAN is not yes). Nothing was started.\n');
      process.exit(1);
    }
    try {
      secretFrom();
    } catch (e) {
      process.stderr.write(`${e.message} Nothing was started.\n`);
      process.exit(1);
    }
  }
  const plan = planRound(round);
  let slots = plan.runs.map((r) => r.slot);
  if (flags.slots !== undefined && flags.slots !== '') {
    try {
      slots = parseSlotList(flags.slots, plan, round.name);
    } catch (e) {
      return bad(e.message);
    }
  }
  const dollars = (n) => `$${n.toFixed(2)}`;
  let earlierUsd = 0;
  if (flags.before !== undefined) {
    try {
      const earlier = readEarlier({ round, dir: resolve(flags.before) });
      earlierUsd = earlier.spentUsd;
      const again = slots.find((s) => earlier.scoredSlots.has(s));
      if (again !== undefined) return bad(`Slot ${again} already has a scored record in the earlier run; it is not run again.`);
    } catch (e) {
      return bad(e.message);
    }
  }
  const jobOfSlot = (s) => round.jobs.find((j) => j.id === plan.runs[s].job);
  const maxUsd = earlierUsd + slots.reduce((sum, s) => sum + runMaxUsd(round, jobOfSlot(s), plan.runs[s].tool), 0);
  const planSlots = slots.filter((s) => round.pay?.[plan.runs[s].tool] === 'plan');
  const planRuns = planSlots.length;
  const planMaxUsd = planSlots.reduce((sum, s) => sum + stopOf(round, jobOfSlot(s).size), 0);
  const fits = maxUsd <= plan.limitUsd;
  const usedSizes = ['S', 'M', 'L'].filter((s) => round.jobs.some((j) => j.size === s));
  const stops = Object.fromEntries(usedSizes.map((s) => [s, stopOf(round, s)]));
  if (json) {
    process.stdout.write(`${JSON.stringify({
      name: round.name,
      moneyStopUsd: stops,
      runs: slots.length,
      earlierUsd,
      maxUsd,
      planRuns,
      planMaxUsd,
      limitUsd: plan.limitUsd,
      fits,
      slots,
    })}\n`);
  } else {
    process.stdout.write(`Money stop per run: ${usedSizes.map((s) => `${s} ${dollars(stops[s])}`).join(', ')}\n`);
    if (earlierUsd) process.stdout.write(`Already spent by the earlier run: ${dollars(earlierUsd)}\n`);
    process.stdout.write(`Round ${round.name}: ${slots.length} runs. Paid by the key: at most ${dollars(maxUsd)}, limit ${dollars(plan.limitUsd)}: ${fits ? 'it fits.' : 'it does not fit.'}\n`);
    if (planRuns) process.stdout.write(`On a Claude plan: ${planRuns} runs, up to ${dollars(planMaxUsd)} at list price, not counted against the limit.\n`);
  }
  if (!fits) {
    process.stderr.write(`The round can cost up to ${dollars(maxUsd)}, more than its limit of ${dollars(plan.limitUsd)}. Nothing was started.\n`);
    process.exit(1);
  }
  process.exit(0);
}

// fullshift seal <folder> <file> and fullshift open <file> <folder>: the key is read from FULLSHIFT_RECORDS_KEY.
function sealCommand(argv, opening) {
  if (argv.length !== 2 || argv.some((a) => a.startsWith('--'))) {
    usageError(opening ? 'Give one encrypted file and one target folder.' : 'Give one folder and one file to write.');
  }
  try {
    const secret = secretFrom();
    const count = opening ? openFile(resolve(argv[0]), resolve(argv[1]), secret) : sealFolder(resolve(argv[0]), resolve(argv[1]), secret);
    process.stdout.write(`${opening ? 'Opened' : 'Sealed'} ${count} file(s).\n`);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}

// fullshift collect <round file> <records folder> --out <file>: no key, no Docker, writes only --out.
async function collectCommand(argv) {
  const i = argv.indexOf('--out');
  const out = i >= 0 ? argv[i + 1] : undefined;
  const rest = i >= 0 ? [...argv.slice(0, i), ...argv.slice(i + 2)] : argv;
  if (!out || out.startsWith('--')) usageError('--out needs a file.');
  if (rest.length !== 2 || rest.some((a) => a.startsWith('--'))) usageError('Give one round file and one records folder.');
  let round;
  try {
    round = readRound(rest[0]);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  const { collectRound } = await import('../runner/collect-round.mjs');
  try {
    const file = collectRound({
      round,
      recordsDir: resolve(rest[1]),
      really: process.env.FULLSHIFT_REALLY === undefined ? undefined : process.env.FULLSHIFT_REALLY === 'run',
    });
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), `${JSON.stringify(file, null, 1)}\n`);
    process.stdout.write(`Round file: ${resolve(out)}${file.example ? ' (an example: not every run is from a real tool)' : ''}\n`);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}

// fullshift add <round file> <round file> ... --out <file>: no key, no Docker, writes only --out.
async function addCommand(argv) {
  const i = argv.indexOf('--out');
  const out = i >= 0 ? argv[i + 1] : undefined;
  const rest = i >= 0 ? [...argv.slice(0, i), ...argv.slice(i + 2)] : argv;
  if (!out || out.startsWith('--')) usageError('--out needs a file.');
  if (rest.length < 2 || rest.some((a) => a.startsWith('--'))) usageError('Give two or more round files.');
  const { addRounds } = await import('../runner/add-rounds.mjs');
  try {
    const files = rest.map((f) => {
      try {
        return JSON.parse(readFileSync(resolve(f), 'utf8'));
      } catch {
        throw new Error(`The file cannot be read as JSON: ${f}`);
      }
    });
    const file = addRounds(files);
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), `${JSON.stringify(file, null, 1)}\n`);
    process.stdout.write(`Round file: ${resolve(out)}${file.example ? ' (an example: not every run is from a real tool)' : ''}\n`);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}

if (process.argv[2] === 'add') await addCommand(process.argv.slice(3));
if (process.argv[2] === 'plan') planCommand(process.argv.slice(3));
if (process.argv[2] === 'open') sealCommand(process.argv.slice(3), true);
if (process.argv[2] === 'seal') sealCommand(process.argv.slice(3), false);
if (process.argv[2] === 'collect') await collectCommand(process.argv.slice(3));

// fullshift with no arguments, in a terminal: the guide.
async function guideCommand() {
  const { spawn } = await import('node:child_process');
  const { guide, listenForInterrupt } = await import('../runner/guide.mjs');
  const { terminalAsk } = await import('../runner/terminal-ask.mjs');
  const asker = terminalAsk({ input: process.stdin, output: process.stdout });
  const openPage = (url) =>
    new Promise((res) => {
      const [program, ...rest] = process.platform === 'win32' ? ['explorer.exe', url]
        : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
      try {
        const child = spawn(program, rest, { stdio: 'ignore', detached: true });
        child.on('error', () => res(false));
        child.on('spawn', () => {
          child.unref();
          res(true);
        });
      } catch {
        res(false);
      }
    });
  const runOnceHere = async (o) => {
    const connector = o.connector;
    const images = await imagesForRun(connector, {
      docker,
      root,
      signal: o.signal,
      onBuild: (tag) => {
        process.stdout.write(`Building the image ${tag} ...\n`);
        o.onBuild?.(tag);
      },
    });
    return runOnce({
      ...o,
      upstream: UPSTREAM,
      workDir: tmpdir(),
      docker,
      images,
      reviewer: o.key ? makeReviewer({ address: UPSTREAM, key: o.key, model: REVIEW_MODEL }) : undefined,
    });
  };
  const code = await guide({
    ask: asker.ask,
    askHidden: asker.askHidden,
    say: (t) => process.stdout.write(`${t}\n`),
    docker: { state: docker.state },
    runOnce: runOnceHere,
    openPage,
    env: process.env,
    now: Date.now,
    reviewModel: REVIEW_MODEL,
    // in a terminal Ctrl+C comes as the event SIGINT of the readline interface, not of the process
    interrupts: listenForInterrupt({ readline: asker.readline }),
  });
  asker.close();
  process.exit(code);
}
if (process.argv.length === 2 && process.stdin.isTTY && process.stdout.isTTY) await guideCommand();

const args = parse(process.argv.slice(2));
const jobFolder = resolve(args.job);
if (!existsSync(jobFolder) || !statSync(jobFolder).isDirectory()) usageError(`The job folder does not exist: ${args.job}`);
const connector = connectorFile(args.connector);
if (!existsSync(connector)) usageError(`No connector found for: ${args.connector}`);

const key = process.env.ANTHROPIC_API_KEY;
const planToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
let productKeyValue;
const hide = (text) => {
  let out = String(text);
  for (const [secret, word] of [[key, '[key]'], [planToken, '[token]'], [productKeyValue, '[key]']]) if (secret) out = out.split(secret).join(word);
  return out;
};
if (!key) {
  fail(planToken
    ? 'There is no key. Set ANTHROPIC_API_KEY in the environment: the reviewer is always paid by the key, also on a plan. To try a job on a Claude plan with nobody reviewing it, start `fullshift` with no arguments in a terminal.'
    : 'There is no key. Set ANTHROPIC_API_KEY in the environment; it is never taken as an argument.');
}
let pay = args.pay;
if (!pay) {
  if (planToken) usageError('A key and a plan token are both set. Say which pays the run: --pay key or --pay plan.');
  pay = 'key';
}
if (pay === 'plan') {
  if (!planToken) fail('There is no plan token. Set CLAUDE_CODE_OAUTH_TOKEN (from claude setup-token) in the environment; it is never taken as an argument.');
  if ((await paysOf(connector)) !== 'plan') {
    fail(`The connector ${args.connector} cannot run on a plan: only a connector that starts the unchanged Claude Code may run on a plan. Use --pay key.`);
  }
}
// a tool with a product needs its key; it is read from the environment and refused in one line when it is not good
const product = productOf(await import(pathToFileURL(connector).href));
const productKey = product ? process.env[product.key] : undefined;
productKeyValue = productKey;
if (product) {
  const problem = productKeyProblem(product, productKey);
  if (problem) fail(hide(problem));
  delete process.env[product.key];
}
if (!(await docker.isAvailable())) fail('Docker is not available. Start Docker and try again.');

const abort = new AbortController();
process.on('SIGINT', () => {
  process.stdout.write('\nStopping and taking everything away ...\n');
  abort.abort();
});

let images;
try {
  images = await imagesForRun(connector, {
    docker,
    root,
    signal: abort.signal,
    onBuild: (tag) => process.stdout.write(`Building the image ${tag} ...\n`),
  });
} catch (e) {
  if (abort.signal.aborted) process.exit(130);
  fail(`The images could not be built: ${hide(e.message)}`);
}

const outDir = resolve(args.out ?? 'fullshift-results');
try {
  const result = await runOnce({
    job: jobFolder,
    connector,
    moneyStopUsd: args.money,
    key,
    pay,
    planToken: pay === 'plan' ? planToken : undefined,
    ...(productKey ? { productKey } : {}),
    upstream: UPSTREAM,
    model: args.model,
    outDir,
    workDir: tmpdir(),
    docker,
    images,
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
  fail(`The run failed: ${hide(e?.message ?? e)}`);
}
