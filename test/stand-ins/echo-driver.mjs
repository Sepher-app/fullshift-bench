// A driver built on shared.mjs for tests: starts a sleeping server child,
// asks one question and finishes; a request 'fail' throws after the server started.
// ECHO_STATE names a file where it writes the server's pid, the request and the answer.
import { writeFileSync } from 'node:fs';
import { runDriver } from '../../runner/drivers/shared.mjs';

runDriver(async ({ request, ask, start }) => {
  const server = start('node', ['-e', 'setInterval(function(){},1000)']);
  const state = { pid: server.pid, request };
  writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
  if (request === 'fail') throw new Error('the server broke');
  state.answer = await ask(`you said ${request}`);
  writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
});
