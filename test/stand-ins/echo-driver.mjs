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
  if (request === 'big') {
    // A JSON reply of 200000 letters of more than one byte, written in odd-sized pieces.
    const code =
      "const s=JSON.stringify({reply:'é€😀'.repeat(50000).slice(0,200000)});" +
      'const b=Buffer.from(s);for(let i=0;i<b.length;i+=7001)process.stdout.write(b.subarray(i,i+7001));';
    const out = (await run('node', ['-e', code])).stdout;
    state.big = JSON.parse(out).reply === 'é€😀'.repeat(50000).slice(0, 200000);
    writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
    return;
  }
  if (request === 'edge' || request === 'huge') {
    // Exactly 16 MB of letters is read whole; one letter more is refused with a plain error.
    const n = 16 * 1024 * 1024 + (request === 'huge' ? 1 : 0);
    const code = `process.stdout.write('x'.repeat(${n}))`;
    try {
      state.length = (await run('node', ['-e', code])).stdout.length;
    } catch (e) {
      state.error = e.message;
    }
    writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
    return;
  }
  if (request === 'fail') throw new Error('the server broke');
  state.answer = await ask(`you said ${request}`);
  writeFileSync(process.env.ECHO_STATE, JSON.stringify(state));
});
