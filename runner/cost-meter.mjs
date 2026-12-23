// A small local server between the tool and the model maker.
// It holds the real key, counts tokens by kind and refuses requests past the money stop.
import http from 'node:http'
import https from 'node:https'
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { KINDS, usageOf, addUsage, usdOf, priceComplete } from './meter-usage.mjs'

const DROP = new Set(['host', 'connection', 'content-length', 'x-api-key', 'authorization'])
const PLAN_DROP = new Set(['host', 'connection', 'content-length', 'x-api-key'])

// ASSUMPTION: the form of a "plan usage limit reached" answer is not documented. It is taken to be
// status 429 with either the header anthropic-ratelimit-unified-status set to "rejected" or an error
// message that says "usage limit". The opening time is read from anthropic-ratelimit-unified-reset
// (Unix seconds) when present. A 429 with only retry-after or a plain rate_limit_error is a short limit.
export function planLimitOf({ status, headers = {}, body } = {}) {
  if (status !== 429) return null
  const h = {}
  for (const [k, v] of Object.entries(headers ?? {})) h[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
  let message = ''
  try {
    const b = typeof body === 'string' ? JSON.parse(body) : body
    if (typeof b?.error?.message === 'string') message = b.error.message
  } catch {
    if (typeof body === 'string') message = body
  }
  const rejected = String(h['anthropic-ratelimit-unified-status'] ?? '').toLowerCase() === 'rejected'
  if (!rejected && !/usage limit/i.test(message)) return null
  const secs = Number(h['anthropic-ratelimit-unified-reset'])
  const opensAt = h['anthropic-ratelimit-unified-reset'] !== undefined && Number.isFinite(secs) && secs > 0 ? new Date(secs * 1000).toISOString() : null
  return { opensAt }
}

export async function startCostMeter({ upstream, key, pay = 'key', prices, moneyStopUsd, logFile }) {
  const plan = pay === 'plan'
  let planLimit = null
  const target = new URL(upstream)
  const client = target.protocol === 'https:' ? https : http
  const token = randomBytes(24).toString('hex')
  const sockets = new Set()
  let spent = 0
  let total = addUsage({}, {})
  const log = []

  const clean = (s) => (key ? String(s).split(key).join('[key]') : String(s))

  function writeLog(entry) {
    if (!logFile) return
    const line = JSON.stringify({
      at: new Date().toISOString(),
      path: entry.path,
      model: entry.model,
      status: entry.status,
      refused: entry.refused,
      usage: entry.usage,
      usd: entry.usd,
      spentUsd: spent,
    })
    try {
      appendFileSync(logFile, clean(line) + '\n')
    } catch {
      // a log that cannot be written must not stop the run
    }
  }
  const errorBody = (type, message) =>
    JSON.stringify({ type: 'error', error: { type, message: clean(message) } })

  function refuse(res, entry, status, type, message, refused) {
    const body = errorBody(type, message)
    entry.status = status
    entry.refused = refused
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('error', () => res.destroy())
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks)
      const path = (req.url || '/').split('?')[0]
      const entry = { path, model: null, status: 0, usage: addUsage({}, {}), usd: 0, refused: null, cutOff: false, makerFailure: null }
      log.push(entry)
      // set once the request is on its way: counts what was seen, cut off or not (once only)
      let settle = null
      let upstreamReq = null
      res.once('close', () => {
        const cut = !res.writableFinished
        if (cut) upstreamReq?.destroy()
        settle?.(cut)
        writeLog(entry)
      })

      const bearer = (/^\S+\s+(.+)$/.exec(req.headers.authorization ?? '') || [])[1]
      const given = plan ? bearer : req.headers['x-api-key'] ?? (/^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '') || [])[1]
      if (given !== token) {
        return refuse(res, entry, 401, 'authentication_error', 'Missing or wrong key for the cost meter.', 'no token')
      }

      const isMessages = req.method === 'POST' && path === '/v1/messages'
      let price = null
      if (isMessages) {
        try {
          const m = JSON.parse(bodyBuf.toString('utf8')).model
          if (typeof m === 'string') entry.model = clean(m)
        } catch {
          // no model readable
        }
        price = entry.model !== null && Object.hasOwn(prices, entry.model) ? prices[entry.model] : null
      }

      if (spent >= moneyStopUsd) {
        return refuse(res, entry, 402, 'billing_error', `The run reached its money stop of $${moneyStopUsd}.`, 'money stop')
      }
      // a price with a kind or web searches missing would let some of the money pass uncounted
      if (isMessages && !priceComplete(price)) {
        return refuse(res, entry, 400, 'invalid_request_error', `No price is known for model "${entry.model}", so it cannot be counted.`, 'no price')
      }

      const headers = {}
      for (const [k, v] of Object.entries(req.headers)) if (!(plan ? PLAN_DROP : DROP).has(k)) headers[k] = v
      if (plan) headers.authorization = String(req.headers.authorization).split(token).join(key)
      else headers['x-api-key'] = key
      // a compressed answer cannot be counted: ask for plain ones whatever the tool asks for
      headers['accept-encoding'] = 'identity'
      headers['content-length'] = bodyBuf.length

      const out = (upstreamReq = client.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || undefined,
          method: req.method,
          path: target.pathname.replace(/\/$/, '') + req.url,
          headers,
        },
        (up) => {
          const copy = []
          const ok = Math.trunc(up.statusCode / 100) === 2
          const upHeaders = {}
          for (const [k, v] of Object.entries(up.headers)) {
            if (k === 'content-length' || k === 'transfer-encoding' || k === 'connection') continue
            upHeaders[k] = Array.isArray(v) ? v.map(clean) : clean(v)
          }
          // A successful answer streams through as it comes; any other answer is held and cleaned whole.
          if (ok) res.writeHead(up.statusCode, upHeaders)
          up.on('data', (c) => {
            copy.push(c)
            if (ok) res.write(c.includes(key) ? clean(c.toString('utf8')) : c)
          })
          entry.status = up.statusCode
          // a 429 is told apart (plan limit or short) once the body is whole
          if (up.statusCode === 429) entry.makerFailure = '429'
          else if (up.statusCode >= 500) entry.makerFailure = '5xx'
          let settled = false
          settle = (cut) => {
            if (settled) return
            settled = true
            entry.cutOff = cut
            if (!(isMessages && ok)) return
            // the price was checked whole before sending, so this cannot fail for a missing price
            const u = usageOf(Buffer.concat(copy).toString('utf8'), up.headers['content-type'])
            const usd = usdOf(u, price)
            entry.usage = addUsage(u, {})
            entry.usd = usd
            total = addUsage(total, u)
            spent += usd
          }
          up.on('error', () => {})
          // the maker's side ended before the answer was whole
          up.on('close', () => {
            if (up.complete) return
            settle(true)
            res.destroy()
          })
          up.on('end', () => {
            if (!ok) {
              const raw = Buffer.concat(copy).toString('utf8')
              const text = clean(raw)
              if (plan) {
                const found = planLimitOf({ status: up.statusCode, headers: up.headers, body: raw })
                if (found) {
                  planLimit = found
                  entry.makerFailure = 'plan limit'
                }
              }
              res.writeHead(up.statusCode, { ...upHeaders, 'content-length': Buffer.byteLength(text) })
              return res.end(text)
            }
            settle(false)
            res.end()
          })
        },
      ))
      out.on('error', () => {
        if (res.headersSent) {
          settle?.(true)
          return res.destroy()
        }
        entry.status = 502
        entry.makerFailure = 'no connection'
        const body = errorBody('api_error', 'The model maker could not be reached.')
        res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
        res.end(body)
      })
      out.end(bodyBuf)
    })
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))

  function record() {
    const models = {}
    for (const e of log) {
      if (e.refused !== null || e.model === null || !Object.hasOwn(prices, e.model)) continue
      const m = (models[e.model] ??= { usage: addUsage({}, {}), usd: 0 })
      m.usage = addUsage(m.usage, e.usage)
      m.usd += e.usd
    }
    const failures = (kind) => log.filter((e) => e.makerFailure === kind).length
    return {
      models,
      spentUsd: spent,
      requests: log.length,
      refused: log.filter((e) => e.refused !== null).length,
      cutOff: log.filter((e) => e.cutOff).length,
      makerFailures: { noConnection: failures('no connection'), rateLimited: failures('429'), serverError: failures('5xx') },
      planLimit,
    }
  }

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    token,
    spentUsd: () => spent,
    usage: () => Object.fromEntries(KINDS.map((k) => [k, total[k]])),
    requests: () => log.map((e) => ({ ...e, usage: { ...e.usage } })),
    // stops the server and gives the record: numbers only, never a key, request text or answer text
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy()
        server.close(() => r(record()))
      }),
  }
}
