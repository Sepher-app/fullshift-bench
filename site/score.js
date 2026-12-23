// The one place the score is made. Used by the page and by the runner.
export const POINTS = { S: 1, M: 3, L: 8 }
export const RATES = { waiting: 5, person: 60 }
export const MINUTES_PER_ASK = 3

export const costOf = (run, rates = RATES) =>
  run.modelUsd + (run.minutes / 60) * rates.waiting + ((run.asks * MINUTES_PER_ASK) / 60) * rates.person

// The score is the share of the work that came back finished, 0 to 100. Cost is never part of it.
export function totals(runs, rates = RATES) {
  let points = 0
  let possible = 0
  let cost = 0
  for (const run of runs) {
    possible += POINTS[run.size]
    if (run.finished) points += POINTS[run.size]
    cost += costOf(run, rates)
  }
  return { points, possible, cost, score: possible > 0 ? (100 * points) / possible : 0 }
}

export function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const interval = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return [at(0.025), at(0.975)]
}

const median = (values) => {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// Every tool is scored on the same drawn jobs, so two tools are compared job by job.
export function scoreRound(runs, { rates = RATES, draws = 2000, seed = 1 } = {}) {
  const tools = [...new Set(runs.map((r) => r.tool))]
  const jobs = [...new Set(runs.map((r) => r.job))]
  const cell = new Map()
  for (const tool of tools)
    for (const job of jobs) {
      const own = runs.filter((r) => r.tool === tool && r.job === job)
      if (!own.length) throw new Error(`${tool} has no run of ${job}: a round compares tools on the same jobs`)
      cell.set(`${tool}\n${job}`, totals(own, rates))
    }
  const drawn = Object.fromEntries(tools.map((t) => [t, []]))
  const next = random(seed)
  for (let d = 0; d < draws; d++) {
    const pick = jobs.map(() => jobs[Math.floor(next() * jobs.length)])
    for (const tool of tools) {
      let points = 0
      let possible = 0
      for (const job of pick) {
        const c = cell.get(`${tool}\n${job}`)
        points += c.points
        possible += c.possible
      }
      drawn[tool].push((100 * points) / possible)
    }
  }
  const above = (a, b) => interval(drawn[a].map((v, i) => v - drawn[b][i]))[0] > 0
  const table = tools
    .map((tool) => {
      const own = runs.filter((r) => r.tool === tool)
      const sum = totals(own, rates)
      const done = own.filter((r) => r.finished)
      return {
        tool,
        ...sum,
        interval: interval(drawn[tool]),
        finished: done.length,
        runs: own.length,
        costPerPoint: sum.points ? sum.cost / sum.points : null,
        medianMinutes: median(done.map((r) => r.minutes)),
        minutes: own.reduce((n, r) => n + r.minutes, 0),
        handSteps: own.reduce((n, r) => n + r.asks, 0),
      }
    })
    // more finished work is always higher; only the same share is ordered by cost
    .sort((a, b) => b.score - a.score || a.cost - b.cost || a.tool.localeCompare(b.tool))
  // Down the table, a new place starts only at a tool the first of the current place clearly beats.
  let first = 0
  table.forEach((row, i) => {
    if (i > 0 && above(table[first].tool, row.tool)) first = i
    row.place = first + 1
  })
  return table
}
