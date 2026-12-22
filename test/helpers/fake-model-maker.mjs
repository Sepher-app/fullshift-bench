// A stand-in for the model maker: records each request, answers scripted replies.
import http from 'node:http'
import { gzipSync } from 'node:zlib'

// reply: { status, json } or { status, stream: [events] } ; events are objects sent as SSE data lines.
export async function startFakeModelMaker(defaultReply) {
  const received = []
  const queue = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      received.push({ method: req.method, url: req.url, headers: req.headers, body })
      const reply = queue.shift() ?? defaultReply ?? { status: 200, json: {} }
      const status = reply.status ?? 200
      if (reply.stream) {
        res.writeHead(status, { 'content-type': 'text/event-stream' })
        for (const e of reply.stream) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        // cutOff: the maker's side dies halfway; hold: the answer stays open until the other side leaves
        if (reply.cutOff) setTimeout(() => req.socket.destroy(), 20)
        else if (!reply.hold) res.end()
      } else if (reply.gzipIfAsked && String(req.headers['accept-encoding'] ?? '').includes('gzip')) {
        // like a real maker: compresses when the caller says it can read it
        res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(gzipSync(JSON.stringify(reply.json ?? {})))
      } else {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply.json ?? {}))
      }
    })
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    received,
    reply: (r) => queue.push(r),
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy()
        server.close(() => r())
      }),
  }
}
