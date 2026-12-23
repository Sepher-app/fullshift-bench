import { startProgram, endTree } from './process.mjs';
import { endProgramsOf } from './end-programs.mjs';

const KEEP = 4000;

/**
 * Runs a test command (program first, then its arguments, no shell) in a folder.
 * It is ended with all its children at the limit and after it closes.
 */
export function runTests(command, { cwd, env, limitMs = 600000, user }) {
  const began = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = startProgram(command[0], command.slice(1), { cwd, env, ...user });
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
      clearTimeout(afterExit);
      await endTree(child);
      // as another user: nothing of that user stays, also a program that left the group
      if (user?.uid !== undefined) await endProgramsOf(user.uid);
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
    // a program left behind may hold the pipes open: do not wait long after the test program itself ended
    let afterExit = null;
    child.on('exit', (code) => {
      afterExit = setTimeout(() => {
        if (!timedOut) finish(code === 0 ? 'passed' : 'failed', code);
      }, 1500);
    });
    child.on('close', (code) => {
      if (timedOut) return;
      finish(code === 0 ? 'passed' : 'failed', code);
    });
  });
}
