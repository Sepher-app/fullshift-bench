// A round: rounds/<name>.json read, checked and planned. Starts nothing.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJob } from './job.mjs';
import { loadPrices, usdOf } from './meter-usage.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MONEY_STOP_USD = { S: 5, M: 20, L: 60 };
const MAX_CHANGE_CHARS = 150000;
const REVIEW_REQUEST_EXTRA_TOKENS = 2000;
const REVIEW_OUTPUT_TOKENS = 8000;

function refuse(field, why) {
  throw new Error(`The round file field "${field}" ${why}`);
}

const require = createRequire(import.meta.url);

/** What a connector says pays its runs, read synchronously; a connector that cannot be read counts as key. */
function connectorPays(tool, connectorOf) {
  const file = connectorOf ? connectorOf(tool) : resolve(repoRoot, 'runner', 'connectors', `${tool}.mjs`);
  try {
    const mod = require(file);
    return (mod.default ?? mod)?.pays === 'plan' ? 'plan' : 'key';
  } catch {
    return 'key';
  }
}

/** Reads a round file and refuses a missing or wrong field by its name. */
export function readRound(file, { connectorOf } = {}) {
  const path = resolve(file);
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`The round file is missing or cannot be read: ${file}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('The round file must hold one object');
  }
  const prices = loadPrices();
  const fileName = basename(path).replace(/\.json$/, '');
  if (typeof data.name !== 'string' || !/^[\w-]+$/.test(data.name)) refuse('name', 'must be letters, digits, _ or -');
  if (data.name !== fileName) refuse('name', `must equal the file name without .json (${fileName})`);
  if (typeof data.model !== 'string' || !Object.hasOwn(prices, data.model)) refuse('model', 'must be a model with a price in runner/prices.json');
  const reviewModel = data.reviewModel === undefined ? data.model : data.reviewModel;
  if (typeof reviewModel !== 'string' || !Object.hasOwn(prices, reviewModel)) refuse('reviewModel', 'must be a model with a price in runner/prices.json');
  if (!Array.isArray(data.jobs) || data.jobs.length === 0 || !data.jobs.every((j) => typeof j === 'string' && j !== '')) {
    refuse('jobs', 'must be a non-empty list of job folders');
  }
  const jobs = data.jobs.map((folder) => {
    try {
      const job = readJob(resolve(repoRoot, folder));
      return { folder: job.folder, id: job.id, size: job.size, request: job.request };
    } catch (e) {
      return refuse('jobs', `has a job that cannot be read (${folder}): ${e.message}`);
    }
  });
  if (!Array.isArray(data.tools) || data.tools.length === 0 || !data.tools.every((t) => typeof t === 'string' && /^[\w-]+$/.test(t))) {
    refuse('tools', 'must be a non-empty list of connector names (letters, digits, _ or -)');
  }
  if (new Set(data.tools).size !== data.tools.length) refuse('tools', 'must not name a tool twice');
  if (!Number.isInteger(data.tries) || data.tries < 1) refuse('tries', 'must be a whole number of 1 or more');
  if (typeof data.limitUsd !== 'number' || !Number.isFinite(data.limitUsd) || data.limitUsd <= 0) refuse('limitUsd', 'must be a number above zero');
  const baseline = data.baseline === undefined ? data.tools[0] : data.baseline;
  if (!data.tools.includes(baseline)) refuse('baseline', 'must be one of the tools');
  const moneyStopUsd = { ...MONEY_STOP_USD };
  if (data.moneyStopUsd !== undefined) {
    const given = data.moneyStopUsd;
    if (given === null || typeof given !== 'object' || Array.isArray(given) || Object.keys(given).length === 0) {
      refuse('moneyStopUsd', 'must be an object with one or more of S, M and L');
    }
    for (const [size, value] of Object.entries(given)) {
      if (!Object.hasOwn(MONEY_STOP_USD, size)) refuse('moneyStopUsd', `has an unknown size "${size}" (only S, M and L)`);
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) refuse('moneyStopUsd', `must be a number above zero for size ${size}`);
      if (value > MONEY_STOP_USD[size]) refuse('moneyStopUsd', `must not be above the stop of size ${size} in RULES.md ($${MONEY_STOP_USD[size]})`);
      moneyStopUsd[size] = value;
    }
  }
  const pay = Object.fromEntries(data.tools.map((t) => [t, 'key']));
  if (data.pay !== undefined) {
    const given = data.pay;
    if (given === null || typeof given !== 'object' || Array.isArray(given)) refuse('pay', 'must be an object from tool name to key or plan');
    for (const [tool, value] of Object.entries(given)) {
      if (!data.tools.includes(tool)) refuse('pay', `names a tool that is not in tools (${tool})`);
      if (value !== 'key' && value !== 'plan') refuse('pay', `must be key or plan for the tool ${tool}`);
      if (value === 'plan' && connectorPays(tool, connectorOf) !== 'plan') {
        refuse('pay', `gives a plan to the tool ${tool}, whose connector pays key only`);
      }
      pay[tool] = value;
    }
  }
  return {
    pay,
    moneyStopUsd,
    name: data.name,
    model: data.model,
    reviewModel,
    jobs,
    tools: [...data.tools],
    tries: data.tries,
    limitUsd: data.limitUsd,
    baseline,
  };
}

/** The most one review can cost: the largest change plus the request in, 8000 tokens out. */
export function reviewerMaxUsd(round, job) {
  const price = loadPrices()[round.reviewModel];
  const usage = { input: MAX_CHANGE_CHARS + String(job.request ?? '').length + REVIEW_REQUEST_EXTRA_TOKENS, output: REVIEW_OUTPUT_TOKENS };
  return usdOf(usage, price);
}

/** The money stop of a size in this round: its own, or the one in RULES.md. */
export function stopOf(round, size) {
  return round.moneyStopUsd?.[size] ?? MONEY_STOP_USD[size];
}

/** The most one run can cost: the money stop of its size plus the reviewer's most. */
export function runMaxUsd(round, job, tool) {
  if (tool !== undefined && round.pay?.[tool] === 'plan') return reviewerMaxUsd(round, job);
  return stopOf(round, job.size) + reviewerMaxUsd(round, job);
}

/** A list of slot numbers such as "3,7", checked against the plan. */
export function parseSlotList(text, plan, name) {
  const parts = String(text).split(',').map((s) => s.trim());
  if (!parts.every((s) => /^\d+$/.test(s))) throw new Error(`The slots must be a list of numbers such as 3,7, not "${text}".`);
  const slots = parts.map(Number);
  const bad = slots.find((s) => !plan.runs[s]);
  if (bad !== undefined) throw new Error(`Slot ${bad} is not a slot of the round ${name}, which has slots 0 to ${plan.runs.length - 1}.`);
  if (new Set(slots).size !== slots.length) throw new Error('The slots name a slot twice.');
  return slots;
}

/** The slots of a round and the most they can cost. Starts nothing. */
export function planRound(round) {
  const T = round.tools.length;
  const count = round.jobs.length * T * round.tries;
  const runs = [];
  let maxUsd = 0;
  let planMaxUsd = 0;
  for (let slot = 0; slot < count; slot++) {
    const k = Math.floor(slot / T);
    const job = round.jobs[Math.floor(k / round.tries)];
    const tool = round.tools[slot % T];
    runs.push({ slot, tool, job: job.id, size: job.size, n: (k % round.tries) + 1 });
    maxUsd += runMaxUsd(round, job, tool);
    if (round.pay?.[tool] === 'plan') planMaxUsd += stopOf(round, job.size);
  }
  return { runs, maxUsd, planMaxUsd, limitUsd: round.limitUsd, fits: maxUsd <= round.limitUsd };
}
