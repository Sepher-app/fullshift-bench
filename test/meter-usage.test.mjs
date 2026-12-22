import test from 'node:test'
import assert from 'node:assert/strict'
import { KINDS, usageOf, addUsage, usdOf } from '../runner/meter-usage.mjs'

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }
const only = (o) => ({ ...zero, ...o })
const counts = (u) => Object.fromEntries(KINDS.map((k) => [k, u[k]]))
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
const STREAM = 'text/event-stream; charset=utf-8'

test('kinds are the five the price table uses', () => {
  assert.deepEqual(KINDS, ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'])
})

const reads = [
  ['a JSON reply', JSON.stringify({ model: 'm1', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 } }), 'application/json',
    only({ input: 10, output: 20, cacheRead: 5 }), 'm1'],
  ['a streamed reply: output comes from message_delta and is not doubled',
    sse([
      { type: 'message_start', message: { model: 'm2', usage: { input_tokens: 100, output_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 40 } },
    ]), STREAM, only({ input: 100, output: 40 }), 'm2'],
  ['a streamed reply whose message_start has no message: later counts still count',
    sse([
      { type: 'message_start' },
      { type: 'message_delta', usage: { output_tokens: 8 } },
    ]), STREAM, only({ output: 8 }), null],
  ['a cache write with no split counts as 5 minutes',
    JSON.stringify({ usage: { cache_creation_input_tokens: 7 } }), 'application/json', only({ cacheWrite5m: 7 }), null],
  ['a cache write split into 5 minutes and 1 hour',
    JSON.stringify({ usage: { cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 } } }),
    'application/json', only({ cacheWrite5m: 4, cacheWrite1h: 5 }), null],
]
for (const [name, text, type, want, model] of reads) {
  test(`usageOf reads ${name}`, () => {
    const got = usageOf(text, type)
    assert.deepEqual(counts(got), want)
    assert.equal(got.model, model)
  })
}

test('garbage gives zeros and does not throw', () => {
  for (const [t, c] of [['not json', 'application/json'], ['', 'application/json'], ['data: {oops\n\ndata: [DONE]\n', STREAM], ['{}', 'application/json']]) {
    const got = usageOf(t, c)
    assert.deepEqual(counts(got), zero)
    assert.equal(got.model, null)
  }
})

test('addUsage sums per kind into a new object', () => {
  const a = only({ input: 1, output: 2 })
  const sum = addUsage(a, only({ input: 3, cacheWrite1h: 4 }))
  assert.deepEqual(counts(sum), only({ input: 4, output: 2, cacheWrite1h: 4 }))
  assert.equal(a.input, 1)
})

test('usdOf prices each kind, 1 hour writes at their own rate', () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 }
  const usd = usdOf(only({ cacheWrite1h: 1_000_000, input: 1_000_000 }), price)
  assert.ok(Math.abs(usd - 9) < 1e-9)
})

test('usdOf throws naming a kind with tokens and no price', () => {
  assert.throws(() => usdOf(only({ cacheWrite1h: 5 }), { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75 }), /cacheWrite1h/)
  assert.equal(usdOf(zero, { input: 3 }), 0)
})
