import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startCostMeter } from '../runner/cost-meter.mjs'
import { startGate } from '../runner/gate.mjs'
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs'

const REAL = 'sk-ant-oat01-' + 'r'.repeat(30)
const prices = { 'model-a': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 } }
const ok = { status: 200, json: { type: 'message', model: 'model-a', usage: { input_tokens: 1000, output_tokens: 200 } } }

async function ask(url, headers) {
  const res = await fetch(url + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'model-a' }),
  })
  return { status: res.status, headers: Object.fromEntries(res.headers), text: await res.text() }
}

async function withMeter(pay, opts, fn) {
  const maker = await startFakeModelMaker(ok)
  const meter = await startCostMeter({ upstream: maker.url, key: REAL, pay, prices, moneyStopUsd: Infinity, ...opts })
  try {
    return await fn({ maker, meter })
  } finally {
    await meter.close()
    await maker.close()
  }
}

test('on a plan the maker gets the real token in Authorization, no x-api-key, and the other headers as sent', async () => {
  await withMeter('plan', {}, async ({ maker, meter }) => {
    const res = await ask(meter.url, {
      authorization: `Bearer ${meter.token}`,
      'x-api-key': 'something-the-tool-sent',
      'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219',
      'user-agent': 'claude-cli/9.9.9 (external, cli)',
      'x-app': 'cli',
    })
    assert.equal(res.status, 200)
    const h = maker.received[0].headers
    assert.equal(h.authorization, `Bearer ${REAL}`)
    assert.equal(h['x-api-key'], undefined)
    assert.equal(h['anthropic-beta'], 'oauth-2025-04-20,claude-code-20250219')
    assert.equal(h['user-agent'], 'claude-cli/9.9.9 (external, cli)')
    assert.equal(h['x-app'], 'cli')
    assert.ok(!JSON.stringify(maker.received).includes(meter.token), 'made-up token reached the maker')
  })
})

test('on a plan a request with the made-up token only in x-api-key is refused with 401', async () => {
  await withMeter('plan', {}, async ({ maker, meter }) => {
    const res = await ask(meter.url, { 'x-api-key': meter.token })
    assert.equal(res.status, 401)
    assert.equal(maker.received.length, 0)
  })
})

test('the same answer costs the same on a plan as on a key', async () => {
  const spent = {}
  for (const pay of ['key', 'plan']) {
    await withMeter(pay, {}, async ({ meter }) => {
      const headers = pay === 'plan' ? { authorization: `Bearer ${meter.token}` } : { 'x-api-key': meter.token }
      await ask(meter.url, headers)
      spent[pay] = meter.spentUsd()
    })
  }
  assert.ok(Math.abs(spent.plan - 0.006) < 1e-9, String(spent.plan))
  assert.equal(spent.plan, spent.key)
})

test('on a plan the money stop refuses with 402', async () => {
  await withMeter('plan', { moneyStopUsd: 0.001 }, async ({ maker, meter }) => {
    const headers = { authorization: `Bearer ${meter.token}` }
    assert.equal((await ask(meter.url, headers)).status, 200)
    assert.equal((await ask(meter.url, headers)).status, 402)
    assert.equal(maker.received.length, 1)
  })
})

test('on a plan an answer that echoes the real token reaches the tool cleaned', async () => {
  await withMeter('plan', {}, async ({ maker, meter }) => {
    maker.reply({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: `invalid bearer ${REAL}` } } })
    const res = await ask(meter.url, { authorization: `Bearer ${meter.token}` })
    assert.equal(res.status, 401)
    assert.ok(!res.text.includes(REAL))
    assert.ok(!JSON.stringify(res.headers).includes(REAL))
  })
})

test('a plan-limit 429 gives planLimit with the opening time and is not counted as a short limit', async () => {
  const maker = await startFakeModelMaker(ok)
  const meter = await startCostMeter({ upstream: maker.url, key: REAL, pay: 'plan', prices, moneyStopUsd: Infinity })
  maker.reply({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'Claude AI usage limit reached' } } })
  await ask(meter.url, { authorization: `Bearer ${meter.token}` })
  const rec = await meter.close()
  await maker.close()
  assert.ok(rec.planLimit, 'no planLimit in the record')
  assert.ok('opensAt' in rec.planLimit)
  assert.equal(rec.makerFailures.rateLimited, 0)
})

test('a short 429 counts as rateLimited and leaves planLimit empty', async () => {
  const maker = await startFakeModelMaker(ok)
  const meter = await startCostMeter({ upstream: maker.url, key: REAL, pay: 'plan', prices, moneyStopUsd: Infinity })
  maker.reply({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } })
  await ask(meter.url, { authorization: `Bearer ${meter.token}` })
  const rec = await meter.close()
  await maker.close()
  assert.equal(rec.makerFailures.rateLimited, 1)
  assert.equal(rec.planLimit, null)
})

test('startGate with pay plan forwards the real token in Authorization through the meter door', async () => {
  const maker = await startFakeModelMaker(ok)
  const gate = await startGate({ upstream: maker.url, key: REAL, pay: 'plan', prices, moneyStopUsd: Infinity })
  try {
    const res = await ask(gate.meterAddress, { authorization: `Bearer ${gate.token}`, 'anthropic-beta': 'oauth-2025-04-20' })
    assert.equal(res.status, 200)
    const h = maker.received[0].headers
    assert.equal(h.authorization, `Bearer ${REAL}`)
    assert.equal(h['x-api-key'], undefined)
    assert.equal(h['anthropic-beta'], 'oauth-2025-04-20')
  } finally {
    await gate.close()
    await maker.close()
  }
})

test('the key path stays: pay left out sends the real key in x-api-key', async () => {
  const maker = await startFakeModelMaker(ok)
  const meter = await startCostMeter({ upstream: maker.url, key: REAL, prices, moneyStopUsd: Infinity })
  try {
    await ask(meter.url, { 'x-api-key': meter.token })
    assert.equal(maker.received[0].headers['x-api-key'], REAL)
  } finally {
    await meter.close()
    await maker.close()
  }
})
