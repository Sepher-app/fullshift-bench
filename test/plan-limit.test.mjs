import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planLimitOf } from '../runner/cost-meter.mjs'

const limitBody = { type: 'error', error: { type: 'rate_limit_error', message: 'Claude AI usage limit reached' } }
const shortBody = { type: 'error', error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your per-minute rate limit' } }

const cases = [
  ['header says rejected, no reset', { status: 429, headers: { 'anthropic-ratelimit-unified-status': 'rejected' }, body: shortBody }, { opensAt: null }],
  ['body says usage limit reached', { status: 429, headers: {}, body: limitBody }, { opensAt: null }],
  [
    'reset header in Unix seconds becomes an ISO time',
    { status: 429, headers: { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': '1800000000' }, body: limitBody },
    { opensAt: new Date(1800000000 * 1000).toISOString() },
  ],
  ['a plain rate limit with retry-after is short', { status: 429, headers: { 'retry-after': '30' }, body: shortBody }, null],
  ['a 200 is none', { status: 200, headers: { 'anthropic-ratelimit-unified-status': 'allowed' }, body: {} }, null],
  ['a 500 is none', { status: 500, headers: {}, body: { error: { message: 'usage limit' } } }, null],
]

for (const [title, input, expected] of cases) {
  test(`plan limit: ${title}`, () => {
    assert.deepEqual(planLimitOf(input), expected)
  })
}
