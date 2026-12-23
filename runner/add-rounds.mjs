// Several finished round files put into one round file of the same form. Computes no score and no place.
import { JOBS_NEEDED } from './collect-round.mjs';
import { scoreRound } from '../site/score.js';

const sum = (files, key) => files.reduce((total, f) => total + (typeof f[key] === 'number' && Number.isFinite(f[key]) ? f[key] : 0), 0);

function sameValue(files, key, label) {
  for (const f of files.slice(1)) {
    if (f[key] !== files[0][key]) {
      throw new Error(`The rounds ${files[0].name} and ${f.name} have another ${label}: ${files[0][key]} and ${f[key]}.`);
    }
  }
}

// The money stops are an object of sizes (S, M, L), compared by value whatever the order of the names.
function sameMoneyStop(files) {
  const stops = (f) => (f.moneyStopUsd !== null && typeof f.moneyStopUsd === 'object' ? f.moneyStopUsd : null);
  const first = stops(files[0]);
  if (!first) return sameValue(files, 'moneyStopUsd', 'money stop (moneyStopUsd)');
  for (const f of files.slice(1)) {
    const other = stops(f);
    if (!other) throw new Error(`The rounds ${files[0].name} and ${f.name} have another money stop (moneyStopUsd): ${JSON.stringify(first)} and ${JSON.stringify(f.moneyStopUsd)}.`);
    for (const size of new Set([...Object.keys(first), ...Object.keys(other)])) {
      if (first[size] !== other[size]) {
        throw new Error(`The rounds ${files[0].name} and ${f.name} have another money stop (moneyStopUsd) for size ${size}: ${first[size]} and ${other[size]}.`);
      }
    }
  }
}

/** Puts finished round files (as collect writes them) into one. Refuses what does not add up. */
export function addRounds(files) {
  if (!Array.isArray(files) || files.length < 2) throw new Error('Give two or more round files to add.');

  for (const f of files) {
    if (typeof f?.name !== 'string') throw new Error('A round file has no name.');
    if (f.reviewModel === undefined) throw new Error(`The round ${f.name} has no reviewModel, so it cannot be checked.`);
    for (const field of ['version', 'paidBy']) {
      if (!Array.isArray(f.runs) || f.runs.some((r) => !(field in r) || r[field] === undefined)) {
        throw new Error(`The round ${f.name} has runs without ${field}, so it cannot be checked.`);
      }
    }
  }

  const seen = new Map();
  for (const f of files) {
    const names = Array.isArray(f.rounds) && f.rounds.length ? f.rounds.map((r) => r.name) : [f.name];
    for (const name of names) {
      if (seen.has(name)) throw new Error(`Two rounds have the same name: ${name}.`);
      seen.set(name, f);
    }
  }

  sameValue(files, 'example', 'kind (example true or false; an example round cannot be mixed with a real one)');
  sameValue(files, 'model', 'model');
  sameValue(files, 'reviewModel', 'review model');
  sameMoneyStop(files);
  sameValue(files, 'baseline', 'baseline');

  const jobRound = new Map();
  for (const f of files) {
    for (const job of new Set(f.runs.map((r) => r.job))) {
      if (jobRound.has(job)) throw new Error(`The job ${job} is in two rounds: ${jobRound.get(job)} and ${f.name}.`);
      jobRound.set(job, f.name);
    }
  }

  const allTools = new Set(files.flatMap((f) => f.runs.map((r) => r.tool)));
  for (const f of files) {
    const has = new Set(f.runs.map((r) => r.tool));
    for (const tool of allTools) {
      if (!has.has(tool)) throw new Error(`The tool ${tool} is missing in round ${f.name}.`);
    }
  }

  for (const tool of allTools) {
    const versions = [...new Set(files.flatMap((f) => f.runs.filter((r) => r.tool === tool).map((r) => r.version)))];
    if (versions.length > 1) throw new Error(`The tool ${tool} has more than one version: ${versions.join(' and ')}.`);
    const paid = [...new Set(files.flatMap((f) => f.runs.filter((r) => r.tool === tool).map((r) => r.paidBy)))];
    if (paid.length > 1) throw new Error(`The tool ${tool} is paid another way in one round (paidBy ${paid.join(' and ')}).`);
  }

  const runs = files.flatMap((f) => f.runs);
  try {
    scoreRound(runs);
  } catch (e) {
    throw new Error(`The runs of the rounds cannot be drawn: ${e.message}`);
  }
  const jobsIn = jobRound.size;
  const dates = files.map((f) => f.date).filter((d) => typeof d === 'string').sort();
  return {
    example: files[0].example,
    name: files.map((f) => f.name).join(' + '),
    model: files[0].model,
    reviewModel: files[0].reviewModel,
    jobsIn,
    jobsNeeded: JOBS_NEEDED,
    early: jobsIn < JOBS_NEEDED,
    spentKeyUsd: sum(files, 'spentKeyUsd'),
    spentPlanUsd: sum(files, 'spentPlanUsd'),
    date: dates.length ? dates[dates.length - 1] : null,
    baseline: files[0].baseline,
    moneyStopUsd: files[0].moneyStopUsd,
    rounds: files.flatMap((f) => (Array.isArray(f.rounds) && f.rounds.length ? f.rounds : [{ name: f.name, date: f.date ?? null }])),
    runs,
    reviewerUsd: sum(files, 'reviewerUsd'),
    spentUsd: sum(files, 'spentUsd'),
    needsPerson: sum(files, 'needsPerson'),
    unscored: sum(files, 'unscored'),
    unscoredRuns: files.flatMap((f) => f.unscoredRuns ?? []),
  };
}
