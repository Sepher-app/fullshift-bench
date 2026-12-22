// Runs in a child process. Starts the meter with a made-up key and a log file,
// makes six requests, prints what the tool saw as one JSON document.
// The 502 comes from a second meter whose maker is already shut down; both meters share the log file.
import path from 'node:path'
import { startCostMeter } from '../../runner/cost-meter.mjs'
import { startFakeModelMaker } from './fake-model-maker.mjs'

const key = process.env.LEAK_TEST_KEY
const dir = process.env.LEAK_TEST_DIR
const logFile = path.join(dir, 'meter.log')
const prices = { 'model-a': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, webSearch: 0.01 } }

const maker = await startFakeModelMaker()
const deadMaker = await startFakeModelMaker()
const deadUrl = deadMaker.url
await deadMaker.close()

const meter = await startCostMeter({ upstream: maker.url, key, prices, moneyStopUsd: 0.01, logFile })
const downMeter = await startCostMeter({ upstream: deadUrl, key, prices, moneyStopUsd: 0.01, logFile })

const answers = []
async function ask(m, label, { stream = false, token = m.token } = {}) {
  const res = await fetch(m.url + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-api-key': token } : {}) },
    body: JSON.stringify({ model: 'model-a', stream }),
  })
  const body = await res.text()
  answers.push({ label, status: res.status, headers: Object.fromEntries(res.headers), body })
}

maker.reply({ status: 200, json: { type: 'message', model: 'model-a', usage: { input_tokens: 1000, output_tokens: 200 } } })
await ask(meter, 'json')
// the maker's error text echoes the key it was given, as some real makers do
maker.reply({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key: ${key}` } } })
await ask(meter, 'maker 401')
maker.reply({
  status: 200,
  stream: [
    { type: 'message_start', message: { model: 'model-a', usage: { input_tokens: 2000, output_tokens: 1 } } },
    { type: 'message_delta', usage: { output_tokens: 600 } },
  ],
})
await ask(meter, 'stream', { stream: true })
await ask(meter, 'no token', { token: null })
await ask(meter, 'past stop')
await ask(downMeter, 'maker down')

const out = { answers, requests: [...meter.requests(), ...downMeter.requests()], spentUsd: meter.spentUsd() }
await meter.close()
await downMeter.close()
await maker.close()
process.stdout.write(JSON.stringify(out))
