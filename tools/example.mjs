// Writes made-up results so the page can be drawn before a round exists. No real tool is named here on purpose.
import { writeFileSync } from 'node:fs'
import { random } from '../site/score.js'

const jobs = [
  ['fix-1', 'Fix a bug', 'S'], ['fix-2', 'Fix a bug', 'M'],
  ['build-1', 'Build', 'S'], ['build-2', 'Build', 'M'],
  ['refactor-1', 'Refactor', 'S'], ['tests-1', 'Write tests', 'S'], ['tests-2', 'Write tests', 'S'],
  ['big-1', 'Big job', 'L'],
]
const tools = [
  ['Baseline', 0.72, 1, 1], ['Tool A', 0.85, 1.5, 1.7], ['Tool B', 0.75, 0.8, 1.1], ['Tool C', 0.68, 1.2, 0.8],
  ['Tool D', 0.6, 0.7, 0.9], ['Tool E', 0.5, 1.1, 1.3], ['Tool F', 0.35, 1.6, 1.2],
]
const usd = { S: 1, M: 3, L: 10 }
const minutes = { S: 14, M: 38, L: 120 }
const hard = { S: 0.1, M: 0, L: -0.25 }
const next = random(20261222)
const runs = []
for (const [tool, skill, price, pace] of tools)
  for (const [job, kind, size] of jobs)
    for (const n of [1, 2]) {
      const finished = next() < skill + hard[size]
      runs.push({
        tool, job, kind, size, n, finished,
        why: finished ? null : ['hidden tests failed', 'broke an old test', 'reviewer said no', 'ran out of time'][Math.floor(next() * 4)],
        modelUsd: +(usd[size] * price * (0.7 + next() * 0.7)).toFixed(2),
        minutes: Math.round(minutes[size] * pace * (0.7 + next() * 0.7)),
        asks: next() < 0.12 ? 1 : 0,
      })
    }
const round = { example: true, name: 'Example round', model: 'none', date: null, baseline: 'Baseline', runs }
writeFileSync(new URL('../site/data/round.json', import.meta.url), JSON.stringify(round, null, 1) + '\n')
