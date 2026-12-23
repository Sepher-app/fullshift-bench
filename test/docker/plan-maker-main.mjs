// Like tool-call-maker-main.mjs, and every request is also noted: its authorization and x-api-key
// headers go as JSON lines to /seen/requests.jsonl, a folder mounted from the test.
// Main program of its own container. No real model, no key.
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
let called = false;

const server = createServer((req, res) => {
  const chunks = [];
  try {
    appendFileSync('/seen/requests.jsonl', JSON.stringify({ method: req.method, url: String(req.url), authorization: req.headers.authorization ?? null, xApiKey: req.headers['x-api-key'] ?? null }) + '\n');
  } catch {
    // a missing folder must not stop the answer
  }
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method !== 'POST' || !String(req.url).startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
      return;
    }
    let model = 'stand-in';
    let stream = false;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      model = body.model || model;
      stream = body.stream === true;
    } catch {
      // an unreadable body still gets an answer
    }
    const message = { id: 'msg_stand_in', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    sse(res, 'message_start', { message });
    sse(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
    sse(res, 'content_block_stop', { index: 0 });
    sse(res, 'message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
    sse(res, 'message_stop', {});
    res.end();
  });
});

server.listen(8080, '0.0.0.0');
