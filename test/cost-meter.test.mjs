import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { startCostMeter } from '../runner/cost-meter.mjs'
import { startFakeModelMaker } from './helpers/fake-model-maker.mjs'

const KEY = 'test-key-' + 'k'.repeat(12)
const prices = {
  'model-a': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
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
