// Like stream-maker-main.mjs, and the first streamed request that offers the tool submit_and_exit
// is answered with a call of it, so Cline ends properly. Main program of its own container.
// No real model, no key.
import { createServer } from 'node:http';

const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
let called = false;
let calledBash = false;

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method !== 'POST' || !String(req.url).startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
      return;
    }
    let model = 'stand-in';
    let stream = false;
    let offersExit = false;
    let offersBash = false;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      model = body.model || model;
      stream = body.stream === true;
      offersExit = Array.isArray(body.tools) && body.tools.some((t) => t?.name === 'submit_and_exit');
      offersBash = Array.isArray(body.tools) && body.tools.some((t) => t?.name === 'Bash');
    } catch {
      // an unreadable body still gets an answer
    }
    const message = { id: 'msg_stand_in', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    const callExit = stream && offersExit && !called;
    // the tool named exactly 'Bash' gets one call that makes a file in its working folder
    const callBash = stream && offersBash && !calledBash && !callExit;
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    sse(res, 'message_start', { message });
    if (callBash) {
      calledBash = true;
      const input = JSON.stringify({ command: 'echo made by the pretend model > made-by-model.txt', description: 'Make a file' });
      sse(res, 'content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_stand_in_bash', name: 'Bash', input: {} } });
      sse(res, 'content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: input } });
      sse(res, 'content_block_stop', { index: 0 });
      sse(res, 'message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
    } else if (callExit) {
      called = true;
      const input = JSON.stringify({ summary: 'Nothing was needed, the job is done as it is.', verified: true });
      sse(res, 'content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_stand_in', name: 'submit_and_exit', input: {} } });
      sse(res, 'content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: input } });
      sse(res, 'content_block_stop', { index: 0 });
      sse(res, 'message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
    } else {
      sse(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      sse(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
      sse(res, 'content_block_stop', { index: 0 });
      sse(res, 'message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
    }
    sse(res, 'message_stop', {});
    res.end();
  });
});

server.listen(8080, '0.0.0.0');
