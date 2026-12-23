import test from 'node:test';
import assert from 'node:assert/strict';
import { proxyEnv } from '../runner/grader-container.mjs';

test('a program in the box reaches a server of its own on the same machine without the proxy', () => {
  const env = proxyEnv('http://10.0.0.2:3128', '10.0.0.2');
  assert.equal(env.NO_PROXY, '10.0.0.2,127.0.0.1,localhost,::1');
  assert.equal(env.no_proxy, env.NO_PROXY);
});
