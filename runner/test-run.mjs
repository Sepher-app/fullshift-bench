import { startProgram, endTree } from './process.mjs';

const KEEP = 4000;

/**
 * Runs a test command (program first, then its arguments, no shell) in a folder.
 * It is ended with all its children at the limit and after it closes.
 */
export function runTests(command, { cwd, env, limitMs = 600000 }) {
  const began = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = startProgram(command[0], command.slice(1), { cwd, env });
    } catch (error) {
      resolve({ ended: 'could not start', exitCode: null, minutes: 0, outputEnd: String(error.message) });
      return;
    }
    let output = '';
    let done = false;
    let timedOut = false;
    const take = (chunk) => {
      output = (output + chunk.toString()).slice(-KEEP * 2);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.stdin?.on('error', () => {});
    child.stdin?.end();

    const finish = async (ended, exitCode) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      await endTree(child);
      resolve({
        ended,
        exitCode,
        minutes: (Date.now() - began) / 60000,
        outputEnd: output.slice(-KEEP),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish('time limit', null);
    }, limitMs);

    child.on('error', (error) => {
      output += String(error.message);
      finish('could not start', null);
    });
    child.on('close', (code) => {
      if (timedOut) return;
      finish(code === 0 ? 'passed' : 'failed', code);
    });
  });
}
