// A driver built on shared.mjs for tests: starts a sleeping server child,
// asks one question and finishes; a request 'fail' throws after the server started.
// ECHO_STATE names a file where it writes the server's pid, the request and the answer.
import { writeFileSync } from 'node:fs';
import { runDriver } from '../../runner/drivers/shared.mjs';

runDriver(async ({ request, ask, start, run }) => {
  const server = start('node', ['-e', 'setInterval(function(){},1000)']);
  const state = { pid: server.pid, request };
  writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
  if (request === 'run') {
    // A program that prints its stdin, run with input and without.
    const echo = ['-e', "process.stdin.on('data',d=>process.stdout.write(d))"];
    state.withInput = (await run('node', echo, { input: 'hello there' })).stdout;
    state.withoutInput = (await run('node', echo)).stdout;
    writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
    return;
  }
  if (request === 'fail') throw new Error('the server broke');
  state.answer = await ask(`you said ${request}`);
  writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
});
