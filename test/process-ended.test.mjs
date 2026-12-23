import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { endTree } from '../runner/process.mjs';

const cases = [
  ['a program that ended with an exit code', { exitCode: 0, signalCode: null }],
  ['a program that ended by a signal', { exitCode: null, signalCode: 'SIGTERM' }],
];

for (const [title, state] of cases) {
  test(`endTree leaves another program alone when the child is ${title}`, async () => {
    const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      await endTree({ pid: live.pid, ...state });
      await new Promise((r) => setTimeout(r, 300));
      assert.doesNotThrow(() => process.kill(live.pid, 0), 'the live program was ended');
    } finally {
      live.kill('SIGKILL');
    }
  });
}
