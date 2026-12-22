import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { startCostMeter } from '../runner/cost-meter.mjs'
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs'

const KEY = 'test-key-' + 'k'.repeat(12)
const prices = {
  'model-a': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, webSearch: 0.01 },
}
const cleanups = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
})

async function setup(moneyStopUsd = 5) {
  const maker = await startFakeModelMaker()
  const meter = await startCostMeter({ upstream: maker.url, key: KEY, prices, moneyStopUsd })
  cleanups.push(() => meter.close(), () => maker.close())
  return { maker, meter }
}

const post = (meter, path, body, headers = {}) =>
  fetch(meter.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': meter.token, ...headers },
    body: JSON.stringify(body),
  })

const jsonReply = (usage) => ({ status: 200, json: { type: 'message', model: 'model-a', usage } })

test('counts tokens by kind and money after a JSON and a streamed request', async () => {
  const { maker, meter } = await setup()
  maker.reply(jsonReply({ input_tokens: 1000, output_tokens: 200 }))
  const r1 = await post(meter, '/v1/messages', { model: 'model-a' })
  assert.equal(r1.status, 200)
  await r1.text()
  maker.reply({
    status: 200,
    stream: [
      { type: 'message_start', message: { model: 'model-a', usage: { input_tokens: 500, output_tokens: 1, cache_read_input_tokens: 100 } } },
      { type: 'message_delta', usage: { output_tokens: 300 } },
    ],
  })
  const r2 = await post(meter, '/v1/messages', { model: 'model-a', stream: true })
  assert.match(r2.headers.get('content-type'), /text\/event-stream/)
  assert.match(await r2.text(), /message_delta/)
  const u = meter.usage()
  assert.equal(u.input, 1500)
  assert.equal(u.output, 500)
  assert.equal(u.cacheRead, 100)
  const expected = (1500 * 3 + 500 * 15 + 100 * 0.3) / 1e6
  assert.ok(Math.abs(meter.spentUsd() - expected) < 1e-9)
  const reqs = meter.requests()
  assert.equal(reqs.length, 2)
  assert.equal(reqs[0].model, 'model-a')
  assert.equal(reqs[0].refused, null)
})

test('the maker gets the real key and never the tool token', async () => {
  const { maker, meter } = await setup()
  maker.reply(jsonReply({ input_tokens: 1, output_tokens: 1 }))
  await (await post(meter, '/v1/messages?beta=1', { model: 'model-a' }, { authorization: `Bearer ${meter.token}` })).text()
  assert.equal(maker.received.length, 1)
  const got = maker.received[0]
  assert.equal(got.url, '/v1/messages?beta=1')
  assert.equal(got.headers['x-api-key'], KEY)
  assert.ok(!JSON.stringify(got.headers).includes(meter.token))
  assert.notEqual(meter.token, KEY)
})

test('a request without the token gets 401 and is not forwarded', async () => {
  const { maker, meter } = await setup()
  const res = await fetch(meter.url + '/v1/messages', { method: 'POST', body: '{"model":"model-a"}' })
  assert.equal(res.status, 401)
  assert.equal((await res.json()).type, 'error')
  assert.equal(maker.received.length, 0)
  assert.equal(meter.requests()[0].refused, 'no token')
})

test('an unpriced model is refused with 400 and costs nothing', async () => {
  const { maker, meter } = await setup()
  const res = await post(meter, '/v1/messages', { model: 'mystery' })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).type, 'error')
  assert.equal(maker.received.length, 0)
  assert.equal(meter.spentUsd(), 0)
  assert.equal(meter.requests()[0].refused, 'no price')
})

test('count_tokens costs nothing', async () => {
  const { maker, meter } = await setup()
  maker.reply({ status: 200, json: { input_tokens: 5000 } })
  const res = await post(meter, '/v1/messages/count_tokens', { model: 'model-a' })
  assert.equal(res.status, 200)
  await res.text()
  assert.equal(meter.spentUsd(), 0)
  assert.equal(meter.usage().input, 0)
})

test('after the money stop a request gets 402 and nothing is forwarded', async () => {
  const { maker, meter } = await setup(0.001)
  maker.reply(jsonReply({ input_tokens: 1000, output_tokens: 1000 }))
  await (await post(meter, '/v1/messages', { model: 'model-a' })).text()
  assert.ok(meter.spentUsd() >= 0.001)
  const res = await post(meter, '/v1/messages', { model: 'model-a' })
  assert.equal(res.status, 402)
  const body = await res.json()
  assert.equal(body.type, 'error')
  assert.match(body.error.message, /money stop/)
  assert.equal(maker.received.length, 1)
  assert.equal(meter.requests().at(-1).refused, 'money stop')
})

test('an answer the tool asked to be compressed is still counted, because the maker is asked for plain answers', async () => {
  const { maker, meter } = await setup()
  maker.reply({ ...jsonReply({ input_tokens: 1000, output_tokens: 200 }), gzipIfAsked: true })
  const res = await post(meter, '/v1/messages', { model: 'model-a' }, { 'accept-encoding': 'gzip, br' })
  assert.equal((await res.json()).usage.output_tokens, 200)
  assert.equal(maker.received[0].headers['accept-encoding'], 'identity')
  assert.equal(meter.usage().input, 1000)
  assert.ok(Math.abs(meter.spentUsd() - 0.006) < 1e-9)
})

const waitFor = async (f) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10))
}
const halfStream = [
  { type: 'message_start', message: { model: 'model-a', usage: { input_tokens: 1000, output_tokens: 1 } } },
  { type: 'message_delta', usage: { output_tokens: 200 } },
]

test('an answer cut off by the model maker counts what was seen and is marked', async () => {
  const { maker, meter } = await setup()
  maker.reply({ status: 200, stream: halfStream, cutOff: true })
  const res = await post(meter, '/v1/messages', { model: 'model-a', stream: true })
  await res.text().catch(() => {})
  await waitFor(() => meter.requests()[0].cutOff)
  const r = meter.requests()[0]
  assert.equal(r.cutOff, true)
  assert.equal(r.usage.input, 1000)
  assert.ok(Math.abs(meter.spentUsd() - 0.006) < 1e-9)
  assert.equal(meter.requests().length, 1)
})

test('an answer cut off by the tool leaving counts what was seen and is marked', async () => {
  const { maker, meter } = await setup()
  maker.reply({ status: 200, stream: halfStream, hold: true })
  const ctl = new AbortController()
  const res = await fetch(meter.url + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': meter.token },
    body: JSON.stringify({ model: 'model-a', stream: true }),
    signal: ctl.signal,
  })
  await res.body.getReader().read()
  ctl.abort()
  await waitFor(() => meter.requests()[0].cutOff)
  assert.equal(meter.requests()[0].cutOff, true)
  assert.equal(meter.usage().input, 1000)
  assert.ok(Math.abs(meter.spentUsd() - 0.006) < 1e-9)
})

test('a model whose price lacks a kind or web searches is refused before it is sent', async () => {
  const maker = await startFakeModelMaker()
  const { webSearch, ...noSearch } = prices['model-a']
  const { cacheWrite1h, ...noWrite } = prices['model-a']
  const meter = await startCostMeter({
    upstream: maker.url, key: KEY, moneyStopUsd: 5,
    prices: { 'no-search': noSearch, 'no-write': noWrite },
  })
  cleanups.push(() => meter.close(), () => maker.close())
  for (const model of ['no-search', 'no-write']) {
    const res = await post(meter, '/v1/messages', { model })
    assert.equal(res.status, 400, model)
    await res.text()
  }
  assert.equal(maker.received.length, 0)
  assert.deepEqual(meter.requests().map((r) => r.refused), ['no price', 'no price'])
})

test('web searches are counted at 0.01 dollars each', async () => {
  const { maker, meter } = await setup()
  maker.reply(jsonReply({ input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }))
  await (await post(meter, '/v1/messages', { model: 'model-a' })).text()
  assert.ok(Math.abs(meter.spentUsd() - 0.03) < 1e-9)
  assert.equal(meter.requests()[0].usage.webSearch, 3)
})

test('the model maker failing is written down apart from the tool’s own faults', async () => {
  const maker = await startFakeModelMaker()
  const dead = await startFakeModelMaker()
  const deadUrl = dead.url
  await dead.close()
  const meter = await startCostMeter({ upstream: maker.url, key: KEY, prices, moneyStopUsd: 5 })
  const down = await startCostMeter({ upstream: deadUrl, key: KEY, prices, moneyStopUsd: 5 })
  cleanups.push(() => meter.close(), () => down.close(), () => maker.close())
  maker.reply({ status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } })
  maker.reply({ status: 503, json: { type: 'error', error: { type: 'api_error', message: 'busy' } } })
  maker.reply({ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } } })
  for (const m of [meter, meter, meter, down]) await (await post(m, '/v1/messages', { model: 'model-a' })).text()
  assert.deepEqual(meter.requests().map((r) => r.makerFailure), ['429', '5xx', null])
  assert.equal(down.requests()[0].makerFailure, 'no connection')
  assert.deepEqual((await meter.close()).makerFailures, { noConnection: 0, rateLimited: 1, serverError: 1 })
  assert.deepEqual((await down.close()).makerFailures, { noConnection: 1, rateLimited: 0, serverError: 0 })
})

test('close gives the record: by model, requests, refused, cut off, maker failures, and no text', async () => {
  const { maker, meter } = await setup()
  maker.reply(jsonReply({ input_tokens: 1000, output_tokens: 200 }))
  await (await post(meter, '/v1/messages', { model: 'model-a', messages: [{ content: 'secret request words' }] })).text()
  await post(meter, '/v1/messages', { model: 'mystery' }).then((r) => r.text())
  maker.reply({ status: 200, stream: halfStream, cutOff: true })
  await (await post(meter, '/v1/messages', { model: 'model-a', stream: true })).text().catch(() => {})
  await waitFor(() => meter.requests()[2].cutOff)
  const rec = await meter.close()
  assert.equal(rec.requests, 3)
  assert.equal(rec.refused, 1)
  assert.equal(rec.cutOff, 1)
  assert.deepEqual(Object.keys(rec.models), ['model-a'])
  assert.equal(rec.models['model-a'].usage.input, 2000)
  assert.equal(rec.models['model-a'].usage.output, 400)
  assert.ok(Math.abs(rec.models['model-a'].usd - 0.012) < 1e-9)
  assert.ok(Math.abs(rec.spentUsd - 0.012) < 1e-9)
  assert.ok(!JSON.stringify(rec).includes('secret request words'))
  assert.ok(!JSON.stringify(rec).includes(KEY))
})
