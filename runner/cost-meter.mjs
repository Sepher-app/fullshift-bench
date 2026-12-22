// A small local server between the tool and the model maker.
// It holds the real key, counts tokens by kind and refuses requests past the money stop.
import http from 'node:http'
import https from 'node:https'
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { KINDS, usageOf, addUsage, usdOf } from './meter-usage.mjs'

const DROP = new Set(['host', 'connection', 'content-length', 'x-api-key', 'authorization'])

export async function startCostMeter({ upstream, key, prices, moneyStopUsd, logFile }) {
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
      const entry = { path, model: null, status: 0, usage: addUsage({}, {}), usd: 0, refused: null }
      log.push(entry)
      res.once('close', () => writeLog(entry))

      const given = req.headers['x-api-key'] ?? (/^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '') || [])[1]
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
      if (isMessages && !price) {
        return refuse(res, entry, 400, 'invalid_request_error', `No price is known for model "${entry.model}", so it cannot be counted.`, 'no price')
      }

      const headers = {}
      for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k)) headers[k] = v
      headers['x-api-key'] = key
      headers['content-length'] = bodyBuf.length

      const out = client.request(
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
          const ok = up.statusCode >= 200 && up.statusCode < 300
          const upHeaders = {}
          for (const [k, v] of Object.entries(up.headers)) {
            if (k === 'content-length' || k === 'transfer-encoding' || k === 'connection') continue
            upHeaders[k] = Array.isArray(v) ? v.map(clean) : clean(v)
          }
          // A successful answer streams through as it comes; any other answer is held and cleaned whole.
          if (ok) res.writeHead(up.statusCode, upHeaders)
          up.on('data', (c) => {
            copy.push(c)
            if (ok) res.write(key && c.includes(key) ? clean(c.toString('utf8')) : c)
          })
          up.on('error', () => res.destroy())
          up.on('end', () => {
            entry.status = up.statusCode
            if (!ok) {
              const text = clean(Buffer.concat(copy).toString('utf8'))
              res.writeHead(up.statusCode, { ...upHeaders, 'content-length': Buffer.byteLength(text) })
              return res.end(text)
            }
            if (isMessages && up.statusCode >= 200 && up.statusCode < 300) {
              try {
                const u = usageOf(Buffer.concat(copy).toString('utf8'), up.headers['content-type'])
                const usd = usdOf(u, price)
                entry.usage = addUsage(u, {})
                entry.usd = usd
                total = addUsage(total, u)
                spent += usd
              } catch {
                // an unpriced kind: counted tokens only
                const u = usageOf(Buffer.concat(copy).toString('utf8'), up.headers['content-type'])
                entry.usage = addUsage(u, {})
                total = addUsage(total, u)
              }
            }
            res.end()
          })
        },
      )
      out.on('error', () => {
        if (res.headersSent) return res.destroy()
        entry.status = 502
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

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    token,
    spentUsd: () => spent,
    usage: () => Object.fromEntries(KINDS.map((k) => [k, total[k]])),
    requests: () => log.map((e) => ({ ...e, usage: { ...e.usage } })),
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy()
        server.close(() => r())
      }),
  }
}
