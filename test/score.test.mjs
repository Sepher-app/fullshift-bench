import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { costOf, scoreRound, totals } from '../site/score.js'

const run = (tool, job, finished, more = {}) => ({ tool, job, size: 'S', finished, modelUsd: 1, minutes: 60, asks: 0, ...more })

test('cost is model money, waiting and attention', () => {
  assert.equal(costOf(run('a', 'j', true, { modelUsd: 2, minutes: 30, asks: 2 })), 2 + 2.5 + 6)
})

test('an unfinished run earns nothing and its cost counts', () => {
  assert.deepEqual(totals([run('a', 'j', true), run('a', 'k', false)]), { points: 1, possible: 2, cost: 12, score: 50 })
})

test('more finished work is higher, however cheap the other tool is', () => {
  const runs = ['j', 'k', 'l', 'm'].flatMap((j) => [run('good', j, true, { modelUsd: 50 }), run('cheap', j, j === 'j', { modelUsd: 0.01 })])
  assert.deepEqual(scoreRound(runs).map((r) => [r.tool, r.score, r.place]), [['good', 100, 1], ['cheap', 25, 2]])
})

test('cost orders only tools that finished the same share', () => {
  const runs = ['j', 'k', 'l'].flatMap((j) => [run('a', j, true, { modelUsd: 9 }), run('b', j, true)])
  assert.deepEqual(scoreRound(runs).map((r) => [r.tool, r.place]), [['b', 1], ['a', 1]])
})

test('the prices of a reader change the cost and never a score', () => {
  const { runs } = JSON.parse(readFileSync(new URL('../site/data/round.json', import.meta.url)))
  const scores = (rates) => scoreRound(runs, { rates }).map((r) => [r.tool, r.score]).sort()
  assert.deepEqual(scores({ waiting: 0, person: 0 }), scores({ waiting: 60, person: 200 }))
})

test('hand steps are counted over every run, finished or not', () => {
  assert.equal(scoreRound([run('a', 'j', true, { asks: 2 }), run('a', 'k', false, { asks: 1 })])[0].handSteps, 3)
})

test('sizes are worth 1, 3 and 8 points', () => {
  assert.equal(totals(['S', 'M', 'L'].map((size) => run('a', size, true, { size }))).points, 12)
})

test('tools with the same results share a place', () => {
  const runs = ['j', 'k', 'l'].flatMap((j) => [run('a', j, true), run('b', j, true)])
  assert.deepEqual(scoreRound(runs).map((r) => r.place), [1, 1])
})

test('a tool that is better on every job ranks above', () => {
  const runs = ['j', 'k', 'l'].flatMap((j) => [run('a', j, true), run('b', j, false)])
  assert.deepEqual(scoreRound(runs).map((r) => [r.tool, r.place]), [['a', 1], ['b', 2]])
})

test('one lucky job is not enough to rank above', () => {
  const runs = ['j', 'k', 'l', 'm'].flatMap((j) => [run('a', j, true), run('b', j, j !== 'm')])
  assert.deepEqual(scoreRound(runs).map((r) => r.place), [1, 1])
})

test('the same runs always give the same intervals', () => {
  const runs = ['j', 'k', 'l'].map((j, i) => run('a', j, i > 0, { modelUsd: i + 1 }))
  assert.deepEqual(scoreRound(runs), scoreRound(runs))
})

test('a missing job is refused, never scored as if it ran', () => {
  assert.throws(() => scoreRound([run('a', 'j', true), run('b', 'k', true)]), /no run of/)
})

test('a lower score never has a better place', () => {
  const round = JSON.parse(readFileSync(new URL('../site/data/round.json', import.meta.url)))
  for (const waiting of [0, 5, 60]) {
    const places = scoreRound(round.runs, { rates: { waiting, person: 60 } }).map((r) => r.place)
    assert.deepEqual(places, [...places].sort((a, b) => a - b))
  }
})
