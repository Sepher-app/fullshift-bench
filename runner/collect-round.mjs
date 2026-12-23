// The records of a round put together into the round file the page reads. Computes no score and no place.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planRound } from './round.mjs';
import { scoreRound } from '../site/score.js';

/** How many different jobs make a whole round. The only place this number lives. */
export const JOBS_NEEDED = 40;

const PAGE_FIELDS = ['tool', 'job', 'kind', 'size', 'n', 'finished', 'why', 'modelUsd', 'minutes', 'asks'];

function jsonFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...jsonFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.json')) found.push(path);
  }
  return found.sort();
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`The file cannot be read as JSON: ${file}`);
  }
}

const money = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0);

/** What the records of an earlier run of a round spent, and which slots they scored. */
export function readEarlier({ round, dir }) {
  let spentUsd = 0;
  let planUsd = 0;
  const scoredSlots = new Set();
  for (const file of jsonFiles(dir)) {
    const name = file.split(/[\\/]/).pop();
    const data = readJson(file);
    const isPart = name.startsWith('round-part-');
    if (!isPart && !(data && typeof data === 'object' && 'runId' in data && 'slot' in data)) continue;
    if (data?.round !== round.name) throw new Error(`The earlier file ${file} is from another round (${data?.round}), not ${round.name}.`);
    if (isPart) {
      spentUsd += money(data.reviewerUsd);
    } else {
      if (data.paidBy === 'plan') planUsd += money(data.modelUsd);
      else spentUsd += money(data.modelUsd);
      if (data.scored === true) scoredSlots.add(data.slot);
    }
  }
  return { spentUsd, planUsd, scoredSlots };
}

/** Reads the records and parts in a folder and gives the round file. Refuses a round that is not whole. */
export function collectRound({ round, recordsDir, really }) {
  const plan = planRound(round);
  const bySlot = new Map(plan.runs.map((run) => [run.slot, run]));
  const records = [];
  const parts = [];
  for (const file of jsonFiles(recordsDir)) {
    const name = file.split(/[\\/]/).pop();
    const data = readJson(file);
    if (name.startsWith('round-part-')) {
      if (data?.round !== round.name) throw new Error(`The part ${file} is from another round (${data?.round}), not ${round.name}.`);
      parts.push(data);
    } else if (data && typeof data === 'object' && 'runId' in data && 'slot' in data) {
      if (data.round !== round.name) throw new Error(`The record of slot ${data.slot} (${file}) is from another round (${data.round}), not ${round.name}.`);
      records.push({ ...data, file });
    }
  }

  const scoredBySlot = new Map();
  const unscored = [];
  for (const record of records) {
    const planned = bySlot.get(record.slot);
    if (!planned) throw new Error(`The record ${record.file} is for slot ${record.slot}, which is not in the plan of round ${round.name}.`);
    // a stand-in record is labelled "stand-in <round tool name>"
    const toolMatches = record.tool === planned.tool || (record.standIn === true && record.tool === `stand-in ${planned.tool}`);
    if (!toolMatches || record.job !== planned.job || record.n !== planned.n) {
      throw new Error(`The record for slot ${record.slot} (${record.file}) is of ${record.tool} / ${record.job} / ${record.n}, but the plan has ${planned.tool} / ${planned.job} / ${planned.n} there.`);
    }
    // when told which kind of round this is, a record of the other kind is refused
    if (really === true && record.standIn !== false) {
      throw new Error(`The record for slot ${record.slot} (${record.file}) is from a stand-in, but this is a real round.`);
    }
    if (really === false && record.standIn === false) {
      throw new Error(`The record for slot ${record.slot} (${record.file}) is from a real tool, but this is a stand-in round.`);
    }
    if (record.scored !== true) {
      unscored.push(record);
      continue;
    }
    if (scoredBySlot.has(record.slot)) throw new Error(`Slot ${record.slot} has two scored records: ${scoredBySlot.get(record.slot).file} and ${record.file}.`);
    scoredBySlot.set(record.slot, record);
  }
  for (const run of plan.runs) {
    if (!scoredBySlot.has(run.slot)) {
      const left = unscored.filter((r) => r.slot === run.slot);
      const reasons = left.map((r) => (r.brokenBy === 'missing tool'
        ? (r.why || 'The program of the tool was not found.')
        : (r.brokenBy ?? r.why))).filter(Boolean);
      const reason = reasons.length ? ` Its record is not scored: ${[...new Set(reasons)].join('; ')}.` : '';
      throw new Error(`Slot ${run.slot} (${run.tool}, ${run.job}, try ${run.n}) has no scored record: it is missing.${reason}`);
    }
  }

  const scored = plan.runs.map((run) => scoredBySlot.get(run.slot));
  const versionOf = new Map();
  for (const r of scored) {
    const version = r.version ?? null;
    if (!versionOf.has(r.tool)) versionOf.set(r.tool, version);
    else if (versionOf.get(r.tool) !== version) {
      throw new Error(`The tool ${r.tool} has two versions in round ${round.name}: ${versionOf.get(r.tool)} and ${version}.`);
    }
  }
  const paidByOf = (r) => (r.paidBy === 'plan' ? 'plan' : 'key');
  const runs = scored.map((r) => ({
    ...Object.fromEntries(PAGE_FIELDS.map((k) => [k, r[k] ?? null])),
    version: r.version ?? null,
    paidBy: paidByOf(r),
  }));
  try {
    scoreRound(runs);
  } catch (e) {
    throw new Error(`The runs of round ${round.name} cannot be drawn: ${e.message}`);
  }

  const reviewerUsd = parts.reduce((sum, p) => sum + money(p.reviewerUsd), 0);
  const toolUsd = [...scored, ...unscored].reduce((sum, r) => sum + money(r.modelUsd), 0);
  const all = [...scored, ...unscored];
  const spentPlanUsd = all.filter((r) => paidByOf(r) === 'plan').reduce((sum, r) => sum + money(r.modelUsd), 0);
  const spentKeyUsd = all.filter((r) => paidByOf(r) === 'key').reduce((sum, r) => sum + money(r.modelUsd), 0) + reviewerUsd;
  const jobsIn = new Set(runs.map((r) => r.job)).size;
  const ends = scored.map((r) => r.end).filter((e) => typeof e === 'string').sort();
  return {
    example: ![...scored, ...unscored].every((r) => r.standIn === false),
    name: round.name,
    model: round.model,
    reviewModel: round.reviewModel,
    jobsIn,
    jobsNeeded: JOBS_NEEDED,
    early: jobsIn < JOBS_NEEDED,
    spentKeyUsd,
    spentPlanUsd,
    date: ends.length ? ends[ends.length - 1] : null,
    baseline: round.baseline,
    moneyStopUsd: round.moneyStopUsd,
    runs,
    reviewerUsd,
    spentUsd: toolUsd + reviewerUsd,
    needsPerson: scored.filter((r) => r.needsPerson).length,
    unscored: unscored.length,
    unscoredRuns: unscored.map(({ file, ...r }) => r),
  };
}
