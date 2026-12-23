// Shared code of the drivers that run inside a tool's box.
// Imports only node: modules and ./process.mjs; takes nothing from outside the box.
import { createInterface } from 'node:readline';
import { delimiter } from 'node:path';
import { startProgram, endTree } from './process.mjs';

const TAIL_CHARS = 2000;
const KEEP_CHARS = 20000;
const MAX_STDOUT_CHARS = 16 * 1024 * 1024;

export const STDOUT_LIMIT = MAX_STDOUT_CHARS;

/** Keeps a program's whole stdout up to `limit` characters; past that it keeps nothing and says so. */
export function stdoutCollector(limit = MAX_STDOUT_CHARS) {
  const pieces = [];
  let size = 0;
  let tooLong = false;
  return {
    add(d) {
      if (tooLong) return;
      size += d.length;
      if (size > limit) {
        tooLong = true;
        pieces.length = 0;
        return;
      }
      pieces.push(d);
    },
    get tooLong() {
      return tooLong;
    },
    text: () => pieces.join(''),
  };
}

/** The input line is a JSON string: gives its text, throws for anything else. */
export function parseInputLine(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error('The input line is not a JSON string');
  }
  if (typeof value !== 'string') throw new Error('The input line is not a JSON string');
  return value;
}

/** One JSON line for an event. */
export function eventLine(event) {
  if (event?.type === 'question') return JSON.stringify({ type: 'question', text: String(event.text) }) + '\n';
  if (event?.type === 'finished') return JSON.stringify({ type: 'finished' }) + '\n';
  if (event?.type === 'crashed') return JSON.stringify({ type: 'crashed', why: String(event.why) }) + '\n';
  throw new Error('Unknown event type');
}

/** The same test the other connectors use: the trimmed text ends with a question mark. */
export function readsAsQuestion(text) {
  return typeof text === 'string' && text.trim().endsWith('?');
}

/** The last n characters of the text. */
export function outputTail(text, n) {
  const s = String(text ?? '');
  return s.length <= n ? s : s.slice(s.length - n);
}

/** A copy of env with the folder at the END of PATH, so stand-ins first in PATH win. */
export function withToolFolder(env, folder) {
  const out = { ...env };
  const key = Object.keys(out).find((k) => (process.platform === 'win32' ? k.toLowerCase() === 'path' : k === 'PATH')) ?? 'PATH';
  const old = out[key];
  out[key] = old ? `${old}${delimiter}${folder}` : folder;
  return out;
}

/**
 * Runs main({ request, ask, run, start }) as a driver.
 * `toolFolder` is added at the end of PATH for the children.
 */
export function runDriver(main, { toolFolder } = {}) {
  const env = toolFolder ? withToolFolder(process.env, toolFolder) : { ...process.env };
  const children = new Set();
  const answers = [];
  const waiters = [];
  let request;
  let gotRequest;
  const requestP = new Promise((r) => (gotRequest = r));
  let ending = false;

  const endAll = async () => {
    const all = [...children];
    children.clear();
    await Promise.all(all.map((c) => endTree(c).catch(() => {})));
  };
  const write = (text) => new Promise((r) => process.stdout.write(text, () => r()));
  const finish = async (code) => {
    if (ending) return;
    ending = true;
    await endAll();
    process.exit(code);
  };

  const spawnChild = (program, args, cwd) => startProgram(program, args, { cwd: cwd ?? process.cwd(), env });
  const track = (child) => {
    children.add(child);
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
  };

  const ask = async (text) => {
    await write(eventLine({ type: 'question', text }));
    if (answers.length) return answers.shift();
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };

  const run = (program, args = [], { input, cwd } = {}) =>
    new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnChild(program, args, cwd);
        track(child);
      } catch (e) {
        reject(e);
        return;
      }
      const out = stdoutCollector();
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        const was = out.tooLong;
        out.add(d);
        if (out.tooLong && !was) endTree(child).catch(() => {});
      });
      child.stderr.on('data', (d) => (stderr = outputTail(stderr + d, KEEP_CHARS)));
      child.on('error', (e) => reject(e));
      child.on('close', (code) => {
        children.delete(child);
        if (out.tooLong) {
          reject(new Error(`${program} printed more than 16 MB on stdout, which is too long to read`));
          return;
        }
        const stdout = out.text();
        const tail = outputTail(`${outputTail(stdout, TAIL_CHARS)}${stderr}`, TAIL_CHARS);
        if (tail) process.stderr.write(`[${program}] ${tail}\n`);
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(input);
    });

  const start = (program, args = [], { cwd } = {}) => {
    const child = spawnChild(program, args, cwd);
    track(child);
    child.stdout?.resume();
    child.stderr?.on('data', (d) => process.stderr.write(outputTail(String(d), TAIL_CHARS)));
    child.on('close', () => children.delete(child));
    return child;
  };

  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    if (request === undefined) {
      try {
        request = parseInputLine(line);
      } catch (e) {
        request = null;
        gotRequest(e);
        return;
      }
      gotRequest(request);
      return;
    }
    let answer;
    try {
      answer = parseInputLine(line);
    } catch {
      return;
    }
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(answer);
    else answers.push(answer);
  });
  rl.on('close', () => {
    for (const w of waiters.splice(0)) w.reject(new Error('The input closed'));
    finish(1);
  });
  process.on('SIGTERM', () => finish(1));

  (async () => {
    try {
      const first = await requestP;
      if (first instanceof Error) throw first;
      await main({ request: first, ask, run, start });
      if (ending) return;
      await write(eventLine({ type: 'finished' }));
      await finish(0);
    } catch (e) {
      if (ending) return;
      await write(eventLine({ type: 'crashed', why: String(e?.message ?? e) }));
      await finish(1);
    }
  })();
}
