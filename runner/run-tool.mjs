import { startProgram, endTree } from './process.mjs';

const MAX_ANSWERS = 10;
const ANSWER_TEXT = 'Use your best judgment and continue';
const VERSION_LIMIT_MS = 30000;
const OUTPUT_END = 4000;
const GRACE_MS = 2000;

function safeWrite(child, text) {
  if (!child.stdin.writable) return;
  child.stdin.write(text);
}

async function readVersion(connector, folder, env, user) {
  if (!connector.version || typeof connector.version.program !== 'string') return null;
  const { program, args, read } = connector.version;
  let child;
  try {
    child = startProgram(program, args, { cwd: folder, env, ...user });
  } catch {
    return null;
  }
  let output = '';
  const timer = setTimeout(() => endTree(child), VERSION_LIMIT_MS);
  child.stdin.on('error', () => {});
  child.stdin.end();
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  await new Promise((resolve) => {
    child.on('error', resolve);
    child.on('close', resolve);
  });
  clearTimeout(timer);
  await endTree(child);
  try {
    const v = read(output);
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

// `user` ({ uid, gid }) starts the tool's programs as that user.
export async function runTool({ connector, folder, request, limitMs, env, user }) {
  const startMs = Date.now();
  const version = await readVersion(connector, folder, env, user);

  const questions = [];
  let answered = 0;
  let ending = null;
  let output = '';
  let exitCode = null;
  let child = null;
  let crashed = false;
  let notFound = false;
  let readLine = null;
  let answerText = null;
  let restartFor = null;
  let pendingRestart = null;
  let toolEnv = {};
  let closeInput; // set from the connector's start before any program runs

  let markStopped;
  const stopped = new Promise((r) => (markStopped = r));
  const stop = (why) => {
    if (ending) return;
    ending = why;
    if (child) endTree(child);
    markStopped();
  };

  const timer = setTimeout(() => stop('time limit'), Math.max(0, limitMs - (Date.now() - startMs)));

  // Starts one program and waits until it is closed (or the run is stopped).
  const runOne = async (program, args, input) => {
    let spawned;
    try {
      spawned = startProgram(program, args, { cwd: folder, env: toolEnv, ...user });
    } catch (e) {
      const message = String(e?.message ?? e);
      if (message.includes('Program not found')) {
        notFound = true;
        output += `The tool's program was not found: ${program}. ${message}`;
        return;
      }
      throw e;
    }
    child = spawned;
    exitCode = null;
    spawned.stdin.on('error', () => {});

    const handleLine = (line) => {
      if (ending) return;
      let verdict = null;
      try {
        verdict = readLine(line);
      } catch {
        verdict = null;
      }
      if (!verdict) return;
      if (verdict.crashed) {
        // the tool gave up (for example the model maker failed for good)
        crashed = true;
        output += '\nThe tool gave up: its run ended with an error.';
        spawned.stdin.end();
      } else if (verdict.finished) {
        spawned.stdin.end();
      } else if (typeof verdict.question === 'string') {
        questions.push(verdict.question);
        if (questions.length > MAX_ANSWERS) {
          stop('too many questions');
        } else {
          answered += 1;
          // a program that ends after each turn gets its answer in a second start
          if (restartFor) pendingRestart = restartFor(ANSWER_TEXT);
          else safeWrite(spawned, answerText(ANSWER_TEXT));
        }
      }
    };

    let pending = '';
    spawned.stdout.on('data', (d) => {
      const text = String(d);
      output += text;
      pending += text;
      const parts = pending.split('\n');
      pending = parts.pop();
      for (const p of parts) handleLine(p.replace(/\r$/, ''));
    });
    spawned.stderr.on('data', (d) => {
      output += String(d);
    });

    const closed = new Promise((resolve) => {
      spawned.on('error', (e) => {
        crashed = true;
        output += String(e?.message ?? e);
        resolve();
      });
      spawned.on('close', (code) => {
        exitCode = code;
        resolve();
      });
    });

    safeWrite(spawned, input);
    if (closeInput) spawned.stdin.end();

    // children may hold the pipes a moment after the end; do not wait long for them
    await Promise.race([closed, stopped.then(() => new Promise((r) => setTimeout(r, GRACE_MS)))]);
    if (pending) handleLine(pending.replace(/\r$/, ''));
    await endTree(spawned);
  };

  try {
    const started = connector.start({ request, env });
    readLine = typeof started.read === 'function' ? started.read : (l) => connector.read(l);
    answerText = typeof started.answer === 'function' ? started.answer : (t) => connector.answer(t);
    restartFor = typeof started.restart === 'function' ? started.restart : null;
    closeInput = started.closeInput === true;
    // names the caller gave are never replaced by the connector
    toolEnv = { ...(started.env ?? {}), ...env };
    let next = { program: started.program, args: started.args, input: started.input };
    while (next) {
      pendingRestart = null;
      await runOne(next.program, next.args, next.input);
      const again = pendingRestart;
      next = again && !ending && !notFound && !crashed && exitCode === 0 ? again : null;
      // (a question while the first program is still running, then exit 1: no second start)
    }
  } catch (e) {
    crashed = true;
    output += String(e?.message ?? e);
  }

  clearTimeout(timer);

  let ended;
  if (ending) ended = ending;
  else if (notFound) ended = 'not found';
  else if (!crashed && exitCode === 0) ended = 'finished';
  else ended = 'crashed';

  const end = Date.now();
  return {
    ended,
    start: new Date(startMs).toISOString(),
    end: new Date(end).toISOString(),
    minutes: Math.round(((end - startMs) / 60000) * 100) / 100,
    questions,
    answered,
    version,
    exitCode: ending ? null : exitCode,
    outputEnd: output.slice(-OUTPUT_END),
  };
}
