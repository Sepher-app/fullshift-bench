// The guide: what `fullshift` with no arguments does in a terminal. Everything it touches is given
// to it as functions, so it can be tested with no terminal, no Docker and no child program.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { productKeyProblem, productOf } from './product.mjs';
import { readJob } from './job.mjs';
import { MONEY_STOP_USD, reviewerMaxUsd } from './round.mjs';
import { homeRound, serveResults } from './results-page.mjs';
import { paysOf, timeStopOf } from './run-once.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR_MS = 3600000;
const DEFAULT_TOOL = 'claude-code';
const DEFAULT_MODEL = 'claude-sonnet-5-6';
const DEFAULT_REVIEW_MODEL = 'claude-opus-5-6';

const TOOL_NAMES = {
  'claude-code': 'Claude Code',
  pi: 'Pi',
  opencode: 'OpenCode',
  cline: 'Cline',
  't3-code': 'T3 Code',
  'agent-orchestrator': 'Agent Orchestrator',
  sepher: 'Sepher',
};

const NODE_PAGE = 'https://nodejs.org/en/download';
const DOCKER_PAGES = [
  'Windows: https://docs.docker.com/desktop/setup/install/windows-install/',
  'Mac: https://docs.docker.com/desktop/setup/install/mac-install/',
  'Linux: https://docs.docker.com/engine/install/',
];

const major = (version) => Number.parseInt(String(version ?? '').split('.')[0], 10);

// What is missing, in plain words, each with the pages to get it.
async function missingThings({ nodeVersion, docker }) {
  const lines = [];
  if (!(major(nodeVersion) >= 22)) {
    lines.push(`Node is too old or missing. FullShift needs Node 22 or newer. Get it here: ${NODE_PAGE}`);
  }
  let state;
  try {
    state = await docker.state();
  } catch {
    state = { installed: false, running: false, version: null };
  }
  if (!state.installed) {
    lines.push('Docker is not installed. FullShift runs the tool in a closed box and needs Docker 28 or newer. Get it here:');
    lines.push(...DOCKER_PAGES.map((p) => `  ${p}`));
  } else if (!state.running) {
    lines.push('Docker is installed but not running. Start Docker, wait until it says it is running, then try again. If you need to install or update it:');
    lines.push(...DOCKER_PAGES.map((p) => `  ${p}`));
  } else if (!(major(state.version) >= 28)) {
    lines.push(`Docker is version ${state.version ?? 'unknown'}, and FullShift needs version 28 or newer for the closed network. Update it here:`);
    lines.push(...DOCKER_PAGES.map((p) => `  ${p}`));
  }
  return lines;
}

function listFolders(folder) {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
}

async function listTools(root) {
  const folder = join(root, 'runner', 'connectors');
  let files = [];
  try {
    files = readdirSync(folder).filter((n) => n.endsWith('.mjs')).sort();
  } catch {
    // none
  }
  const tools = [];
  for (const file of files) {
    const id = basename(file, '.mjs');
    const path = join(folder, file);
    let product = null;
    try {
      product = productOf(await import(pathToFileURL(path).href));
    } catch {
      // a connector that cannot be read has no product here; the run says what is wrong
    }
    tools.push({ id, name: TOOL_NAMES[id] ?? file, path, product, plan: (await paysOf(path)) === 'plan' });
  }
  // The default tool first, so a bare Enter takes it.
  tools.sort((a, b) => (a.id === DEFAULT_TOOL ? -1 : b.id === DEFAULT_TOOL ? 1 : 0));
  return tools;
}

function listJobs(root) {
  const jobs = [];
  for (const name of listFolders(join(root, 'jobs'))) {
    const folder = join(root, 'jobs', name);
    try {
      jobs.push({ name, folder, job: readJob(folder) });
    } catch {
      // not a job
    }
  }
  return jobs;
}

// One way to show dollars everywhere in the guide: two decimals, so .5 shows as $0.50.
const dollars = (n) => `$${Number(n).toFixed(2)}`;

// Asks until the answer can be used. `pick` gives the value, or a string saying why not.
async function askUntil(ask, say, question, pick) {
  for (;;) {
    const answer = String(await ask(question)).trim();
    const got = await pick(answer);
    if (!(typeof got === 'string' && got.startsWith('\u0000'))) return got;
    say(got.slice(1));
  }
}
const no = (why) => `\u0000${why}`;

// The guide ends with a plain line and a code: used for a stop, closed input, a failed run.
class Stop extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const SECRET_TRIES = 3;

async function askSecret(askHidden, question) {
  for (let i = 0; i < SECRET_TRIES; i++) {
    const answer = (await askHidden(question)).trim();
    if (answer) return answer;
  }
  throw new Stop('Nothing was typed three times, so nothing was started.', 1);
}

/**
 * Ctrl+C reaches the guide in two ways: the signal of the process, and, in a terminal that is in raw
 * mode, only the event SIGINT of the readline interface. This listens to both and gives back a function
 * that stops listening.
 */
export function listenForInterrupt({ readline, proc = process } = {}) {
  return (handler) => {
    proc.on('SIGINT', handler);
    readline?.on('SIGINT', handler);
    return () => {
      proc.off('SIGINT', handler);
      readline?.off('SIGINT', handler);
    };
  };
}

function hoursText(ms) {
  const h = ms / HOUR_MS;
  return `${h} ${h === 1 ? 'hour' : 'hours'}`;
}

/** Runs the guide and resolves to an exit code. Ctrl+C is heard from the first question to the end. */
export async function guide(options) {
  const { say, interrupts = listenForInterrupt() } = options;
  const ctx = {
    phase: 'ask',
    interrupted: false,
    controller: new AbortController(),
    secrets: [],
  };
  let cancel;
  const cancelled = new Promise((res) => { cancel = res; });
  const hide = (text) => {
    let out = String(text);
    for (const secret of ctx.secrets) if (secret) out = out.split(secret).join('[secret]');
    return out;
  };
  const stopLine = () => (ctx.phase === 'page'
    ? 'Stopped. The page is closed. The result was not sent to anyone.'
    : 'Stopped. Nothing was started and nothing was sent to anyone.');
  const listen = (fn) => async (text) => {
    const answer = await Promise.race([fn(text), cancelled]);
    if (ctx.interrupted) throw new Stop(stopLine(), 130);
    if (typeof answer !== 'string') throw new Stop('The input ended before the questions were answered, so nothing was started.', 1);
    return answer;
  };
  const dispose = interrupts(() => {
    if (ctx.phase === 'run') {
      if (ctx.controller.signal.aborted) return;
      say('Stopping the run now. Its containers and networks are being taken away.');
      ctx.controller.abort();
      return;
    }
    ctx.interrupted = true;
    cancel();
  });
  try {
    return await guideBody({
      ...options,
      ask: listen(options.ask),
      askHidden: listen(options.askHidden),
    }, ctx, hide);
  } catch (e) {
    if (e instanceof Stop) {
      say(e.message);
      return e.code;
    }
    throw e;
  } finally {
    if (typeof dispose === 'function') dispose();
  }
}

async function guideBody(options, ctx, hide) {
  const {
    ask, askHidden, say, docker, runOnce, openPage,
    env = {},
    now = Date.now,
    everyMs = 60000,
    nodeVersion = process.versions.node,
    root = packageRoot,
    outDir = resolve('fullshift-results'),
    reviewModel = DEFAULT_REVIEW_MODEL,
  } = options;

  // ONE: checks
  const missing = await missingThings({ nodeVersion, docker });
  if (missing.length) {
    say('FullShift cannot start yet:');
    for (const line of missing) say(line);
    return 1;
  }

  say('Welcome to FullShift. A few questions, each with its answer in brackets: press Enter to take it.');

  // TWO (a): tool
  const tools = await listTools(root);
  if (!tools.length) {
    say('No tools were found in this copy of FullShift.');
    return 1;
  }
  say('Tools:');
  tools.forEach((t, i) => say(`  ${i + 1}. ${t.name}${t.plan ? ' (can run on a Claude plan)' : ' (needs an API key)'}`));
  const tool = await askUntil(ask, say, `Which tool? (number or name) [${DEFAULT_TOOL}]: `, (a) => {
    if (a === '') return tools[0];
    const lower = a.toLowerCase();
    const found = /^\d+$/.test(a)
      ? tools[Number(a) - 1]
      : tools.find((t) => t.id === lower || t.name.toLowerCase() === lower);
    return found ?? no('That is not one of the tools. Type its number or name from the list.');
  });

  // a tool with a product needs its key from the environment: said in one line, before anything is built
  const productKey = tool.product ? env[tool.product.key] : undefined;
  if (tool.product) {
    const problem = productKeyProblem(tool.product, productKey);
    if (problem) {
      say(hide(problem));
      return 1;
    }
    ctx.secrets.push(productKey);
  }

  // (b): job
  const jobs = listJobs(root);
  if (jobs.length) {
    say('Jobs:');
    jobs.forEach((j, i) => say(`  ${i + 1}. ${j.name} (an example job, ${j.job.kind}, size ${j.job.size})`));
  }
  const defaultJob = jobs[0]?.name ?? 'a path to a job folder';
  const job = await askUntil(ask, say, `Which job? (number, name, or the path to a job folder) [${defaultJob}]: `, (a) => {
    if (a === '') return jobs[0] ?? no('There is no example job here. Type the path to a job folder.');
    const byNumber = /^\d+$/.test(a) ? jobs[Number(a) - 1] : undefined;
    const byName = jobs.find((j) => j.name === a || j.job.id === a);
    const found = byNumber ?? byName;
    if (found) return found;
    try {
      const read = readJob(a);
      return { name: basename(read.folder), folder: read.folder, job: read, own: true };
    } catch (e) {
      return no(`That job cannot be used: ${e.message}`);
    }
  });
  const size = job.job.size;

  // (c): what pays
  let pay = 'key';
  if (tool.plan) {
    pay = await askUntil(ask, say, 'What pays: your Claude plan, or an API key? (plan/key) [plan]: ', (a) => {
      const lower = a.toLowerCase();
      if (lower === '') return 'plan';
      if (lower === 'plan' || lower === 'key') return lower;
      return no('Type plan or key.');
    });
  }

  // (d): model
  let models = [];
  try {
    models = Object.keys(JSON.parse(readFileSync(join(root, 'runner', 'prices.json'), 'utf8')).models);
  } catch {
    // none
  }
  const model = await askUntil(ask, say, `Which model? [${DEFAULT_MODEL}]: `, (a) => {
    if (a === '') return DEFAULT_MODEL;
    return models.includes(a) ? a : no(`That model is not in the price list. Choose one of: ${models.join(', ')}.`);
  });

  // (e): most it may spend
  const stop = MONEY_STOP_USD[size];
  const moneyStopUsd = await askUntil(ask, say, `The most this run may spend, in dollars [${dollars(stop)}]: `, (a) => {
    if (a === '') return stop;
    const n = Number(a.replace(/^\$/, ''));
    if (!Number.isFinite(n) || n <= 0) return no('Type a number of dollars above 0.');
    if (n > stop) return no(`That is above the stop of ${dollars(stop)} for a job of this size. Type ${dollars(stop)} or less.`);
    return n;
  });

  // THREE: secrets, kept in memory only
  let key = env.ANTHROPIC_API_KEY || undefined;
  let planToken;
  if (pay === 'plan') {
    planToken = env.CLAUDE_CODE_OAUTH_TOKEN || undefined;
    if (!planToken) {
      say('A plan needs a plan token. Running `claude setup-token` makes one. It is kept in memory only and never saved.');
      planToken = await askSecret(askHidden, 'Plan token (nothing is shown while you type): ');
    }
    ctx.secrets.push(planToken);
    // The reviewer is paid by a key. A key found in the environment is not used without asking.
    if (key) {
      const use = await askUntil(ask, say, 'ANTHROPIC_API_KEY is set. May the reviewer use it, and so be paid by it? (yes/no) [no]: ', (a) => {
        const lower = a.toLowerCase();
        if (lower === '' || lower === 'no' || lower === 'n') return false;
        if (lower === 'yes' || lower === 'y') return true;
        return no('Type yes or no.');
      });
      if (!use) key = undefined;
    }
  } else if (!key) {
    key = await askSecret(askHidden, 'API key (nothing is shown while you type): ');
  }
  ctx.secrets.push(key);

  // FIVE: the summary
  const reviewerUsd = reviewerMaxUsd({ reviewModel }, job.job);
  say('This is what will run:');
  say(`  Tool: ${tool.name}`);
  say(`  Job: ${job.name}`);
  say(`  Model: ${model}`);
  say(`  Paid by: ${pay === 'plan' ? 'your Claude plan' : 'an API key'}`);
  say(`  Most the tool may use: ${dollars(moneyStopUsd)}, paid by ${pay === 'plan' ? 'your Claude plan' : 'your API key'}. A request already on its way when the stop is reached still finishes, so the tool can go a little over its stop.`);
  if (key) {
    say(`  Most the reviewer may use: ${dollars(reviewerUsd)}, with the model ${reviewModel}, paid by your API key.`);
    say(`  The most that can go on your API key: ${dollars((pay === 'key' ? moneyStopUsd : 0) + reviewerUsd)}.`);
  } else {
    say('  Nobody will review the change: the reviewer is paid by an API key and none is used. The result cannot be counted as finished.');
  }
  say(`  Time limit: ${hoursText(timeStopOf(size))}`);
  say(`  The result goes to: ${outDir}`);
  say('  The tool sees only the job and never your files.');
  say('  To build the box, Docker, npm, Debian and the download pages of the tools are reached.');
  say('  While the run goes, nothing is sent to anyone but the model maker and the package servers of the job.');
  const start = (await ask('Start? (yes/no) [no]: ')).trim().toLowerCase();
  if (start !== 'yes' && start !== 'y') {
    say('Nothing was started.');
    return 0;
  }

  const controller = ctx.controller;
  ctx.phase = 'run';
  const began = now();
  let usd;
  const timer = setInterval(() => {
    const minutes = Math.floor((now() - began) / 60000);
    const unit = minutes === 1 ? 'minute' : 'minutes';
    say(usd === undefined ? `Still running: ${minutes} ${unit} so far.` : `Still running: ${minutes} ${unit} so far, ${dollars(usd)} spent.`);
  }, everyMs);
  let result;
  let buildSaid = false;
  try {
    result = await runOnce({
      onBuild: () => {
        if (buildSaid) return;
        buildSaid = true;
        say('Building the box for the tool. The first time takes some minutes.');
      },
      job: job.folder,
      connector: tool.path,
      model,
      moneyStopUsd,
      pay,
      key,
      ...(productKey ? { productKey } : {}),
      ...(pay === 'plan' ? { planToken } : {}),
      outDir,
      signal: controller.signal,
      onProgress: (p) => {
        if (typeof p?.usd === 'number') usd = p.usd;
      },
    });
  } catch (e) {
    if (controller.signal.aborted) {
      say('The run was stopped. Its containers and networks are gone. The result was not sent to anyone.');
      return 130;
    }
    const line = hide(String(e?.message ?? e)).split('\n')[0].trim();
    say(`The run failed: ${line}${/[.!?]$/.test(line) ? '' : '.'} The result was not sent to anyone.`);
    return 1;
  } finally {
    clearInterval(timer);
  }
  if (controller.signal.aborted) {
    say('The run was stopped. Its containers and networks are gone. The result was not sent to anyone.');
    return 130;
  }
  ctx.phase = 'page';

  // SEVEN: the round file, and the page
  const { record } = result;
  const round = homeRound({ record, exampleJob: !job.own });
  const roundFile = join(outDir, 'home-round.json');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(roundFile, `${JSON.stringify(round, null, 1)}\n`);
  say(`The record is in: ${outDir}`);
  say(`The round file of this one run is: ${roundFile}`);
  say(record.finished ? 'The tool finished the job.' : `The tool did not finish: ${record.why}`);
  if (record.needsPerson && !key) {
    say('Nobody reviewed the change: the reviewer is paid by an API key and there was none. The run is not counted as finished, and a person must look.');
  }
  const page = await serveResults({ round });
  try {
    const opened = await openPage(page.url);
    if (!opened) say(`The page could not be opened by itself. Open this address in your browser: ${page.url}`);
    else say(`The page is open at ${page.url}`);
    say('The page says plainly: your own run, not verified, one job only.');
    await ask('Press Enter to close the page: ');
  } finally {
    await page.close();
  }
  // EIGHT
  say('Results can be sent later. The result was not sent to anyone.');
  return 0;
}
