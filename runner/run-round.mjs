// The runs of one round on one machine, under the round's one money limit.
// The reviewer's money is counted through a meter of its own and kept apart from every run.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { productKeyProblem, productOf } from './product.mjs';
import { startCostMeter } from './cost-meter.mjs';
import { KINDS, loadPrices } from './meter-usage.mjs';
import { makeReviewer } from './reviewer.mjs';
import { planRound, runMaxUsd, stopOf } from './round.mjs';
import { runOnce, timeStopOf } from './run-once.mjs';
import { DEFAULT_LIMIT_MS } from './grader-container.mjs';

// a sleep that ends early when the signal aborts
function sleep(ms, signal) {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
  });
}

const runnerFolder = dirname(fileURLToPath(import.meta.url));
const MIN_RESTART_WAIT_MS = 60000;
const MAX_LIMIT_STARTS = 3;
const DEFAULT_UPSTREAM = 'https://api.anthropic.com';

const defaultConnectorOf = (name) => join(runnerFolder, 'connectors', `${name}.mjs`);

export async function runRound({
  round,
  slots,
  key,
  planToken,
  productKeys = {},
  runOne = runOnce,
  upstream = DEFAULT_UPSTREAM,
  outDir,
  workDir,
  docker,
  images,
  imagesFor,
  signal,
  connectorOf = defaultConnectorOf,
  reviewer,
  standIn = false,
  toolLabel,
  timeLimitMs,
  gradeLimitMs,
  machineMs = 340 * 60000,
  now = Date.now,
  wait = sleep,
}) {
  const plan = planRound(round);
  const order = slots === undefined ? plan.runs.map((r) => r.slot) : [...slots];
  for (const s of order) {
    if (!plan.runs[s]) throw new Error(`Slot ${s} is not a slot of the round ${round.name}.`);
  }
  const connectors = {};
  for (const name of round.tools) {
    connectors[name] = resolve(connectorOf(name));
    if (!existsSync(connectors[name])) throw new Error(`The tool "${name}" has no connector file: ${connectors[name]}`);
  }
  // a connector with a product needs its key; a real round without a good one is refused before any run
  const products = {};
  for (const name of round.tools) {
    const product = productOf(await import(pathToFileURL(connectors[name]).href));
    products[name] = product;
    if (product && !standIn) {
      const problem = productKeyProblem(product, productKeys[product.key]);
      if (problem) throw new Error(problem);
    }
  }
  const scrub = (text) => [key, planToken, ...Object.values(productKeys)].reduce((s, secret) => (secret ? s.split(secret).join('[key]') : s), String(text));
  const jobOf = (slot) => round.jobs.find((j) => j.id === plan.runs[slot].job);
  const maxOf = (slot) => runMaxUsd(round, jobOf(slot), plan.runs[slot].tool);

  mkdirSync(outDir, { recursive: true });
  let meter = null;
  if (!reviewer) {
    meter = await startCostMeter({ upstream, key, prices: loadPrices(), moneyStopUsd: Infinity });
    reviewer = makeReviewer({ address: meter.url, key: meter.token, model: round.reviewModel });
  }

  let toolUsd = 0;
  let planUsd = 0;
  const refused = [];
  const missing = [];
  let planClosed = null;
  const machineStart = now();
  const missingSlot = (slot, opensAt) => ({
    slot,
    why: `Slot ${slot} was not run: the Claude plan is at its limit and ${opensAt ? `opens again at ${opensAt}, too late for this machine's time` : 'the time it opens is not known'}.`,
    planOpensAt: opensAt,
  });
  let closed = null;
  const stillToCome = (index) => order.slice(index).reduce((sum, s) => sum + maxOf(s), 0);
  const spent = () => toolUsd + (meter ? meter.spentUsd() : 0);
  // a machine that runs only a part of the round cannot see what the others spend: it tries a second time
  // only when the whole round with every run tried twice fits in the limit
  const partial = order.length < plan.runs.length;
  const wholeRoundTwiceFits = 2 * plan.maxUsd <= round.limitUsd;

  try {
    for (let i = 0; i < order.length; i++) {
      if (signal?.aborted) break;
      const slot = order[i];
      const run = plan.runs[slot];
      const job = jobOf(slot);
      const pay = round.pay?.[run.tool] ?? 'key';
      if (pay === 'plan' && planClosed) {
        missing.push(missingSlot(slot, planClosed.opensAt));
        continue;
      }
      // each run has the image that holds its own tool; the grader has the base image
      const slotImages = imagesFor ? await imagesFor(connectors[run.tool]) : images;
      let limitStarts = 0;
      for (;;) {
      if (signal?.aborted) break;
      if (spent() + stillToCome(i) > round.limitUsd) {
        for (const s of order.slice(i)) {
          refused.push({
            slot: s,
            why: `Slot ${s} did not start: what was spent and the most the runs still to come may cost would pass the round's limit of $${round.limitUsd}.`,
          });
        }
        i = order.length;
        break;
      }
      const result = await runOne({
        job: job.folder,
        connector: connectors[run.tool],
        moneyStopUsd: stopOf(round, job.size),
        key,
        pay,
        ...(pay === 'plan' ? { planToken } : {}),
        ...(products[run.tool] && productKeys[products[run.tool].key] ? { productKey: productKeys[products[run.tool].key] } : {}),
        upstream,
        model: round.model,
        outDir,
        workDir,
        docker,
        images: slotImages,
        signal,
        timeLimitMs,
        gradeLimitMs,
        reviewer,
        n: run.n,
        label: { round: round.name, slot, standIn, ...(toolLabel ? { tool: toolLabel(run.tool) } : {}) },
        // a second try costs as much as a run: it starts only when it fits as well
        mayRetry: (first) =>
          (!partial || wholeRoundTwiceFits) &&
          spent() + (first?.paidBy === 'plan' ? 0 : (first?.modelUsd ?? 0)) + maxOf(slot) + stillToCome(i + 1) <= round.limitUsd,
      });
      for (const r of result.records) {
        if (r.paidBy === 'plan') planUsd += r.modelUsd ?? 0;
        else toolUsd += r.modelUsd ?? 0;
      }
      const last = result.records.at(-1);
      if (last?.brokenBy !== 'plan limit') break;
      const opensAt = last.planOpensAt ?? null;
      const opensMs = opensAt ? Date.parse(opensAt) : NaN;
      limitStarts += 1;
      if (limitStarts >= MAX_LIMIT_STARTS) {
        planClosed = { opensAt };
        missing.push({
          slot,
          why: `Slot ${slot} was not run: the plan limit ended three starts in a row.`,
          planOpensAt: opensAt,
        });
        break;
      }
      const waitMs = Math.max(opensMs - now(), MIN_RESTART_WAIT_MS);
      const needMs = waitMs + timeStopOf(job.size, timeLimitMs) + (gradeLimitMs ?? DEFAULT_LIMIT_MS);
      if (Number.isNaN(opensMs) || needMs > machineStart + machineMs - now()) {
        planClosed = { opensAt };
        missing.push(missingSlot(slot, opensAt));
        break;
      }
      await wait(waitMs, signal);
      }
    }
  } finally {
    if (meter) closed = await meter.close();
    const models = Object.values(closed?.models ?? {});
    const reviewerTokens = models.reduce((a, m) => a + KINDS.reduce((b, k) => b + (m.usage?.[k] ?? 0), 0), 0);
    const reviewerFailures = Object.values(closed?.makerFailures ?? {}).reduce((a, b) => a + b, 0);
    const reviewerUsd = closed?.spentUsd ?? 0;
    const part = {
      round: round.name,
      slots: order,
      reviewerUsd,
      reviewerTokens,
      reviewerFailures,
      spentUsd: toolUsd + reviewerUsd,
      keyUsd: toolUsd,
      planUsd,
      refused,
      missing,
    };
    const first = order.length ? order[0] : 0;
    writeFileSync(join(outDir, `round-part-${first}-${randomBytes(4).toString('hex')}.json`), scrub(JSON.stringify(part, null, 2)) + '\n');
  }
}
