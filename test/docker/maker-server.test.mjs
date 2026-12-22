// The stand-in model maker the real-Docker tests use. It needs no Docker, so it runs everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMakerServer } from './maker-server.mjs';

test('the stand-in model maker answers a Messages request with usage, on every address', { timeout: 30000 }, async () => {
  const server = await startMakerServer({ host: '0.0.0.0', port: 0 });
  try {
    assert.ok(Number.isInteger(server.port) && server.port > 0);
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'not-a-real-key' },
      body: JSON.stringify({ model: 'stand-in', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.usage && Number.isInteger(body.usage.input_tokens), 'usage is counted');
  } finally {
    await server.close();
  }
});
