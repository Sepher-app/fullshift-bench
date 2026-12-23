import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const isWin = process.platform === 'win32';

function pathValue(env) {
  if (!isWin) return env.PATH ?? '';
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? env[key] ?? '' : '';
}

function pathExts(env) {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'pathext');
  const raw = (key && env[key]) || '.COM;.EXE;.BAT;.CMD';
  return raw.split(';').filter(Boolean);
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    // Stryker disable next-line ReturnValue: callers only test truthiness, so false and undefined act the same, expires 2027-06-30
    return false;
  }
}

function candidates(base, env) {
  if (!isWin) return [base];
  const exts = pathExts(env);
  const list = [];
  if (exts.some((e) => base.toLowerCase().endsWith(e.toLowerCase()))) list.push(base);
  for (const e of exts) list.push(base + e);
  return list;
}

function find(program, cwd, env) {
  const hasFolder = program.includes('/') || (isWin && program.includes('\\'));
  if (path.isAbsolute(program)) return program;
  if (hasFolder) {
    const full = path.resolve(cwd ?? process.cwd(), program);
    for (const c of candidates(full, env)) if (isFile(c)) return c;
  } else {
    for (const dir of pathValue(env).split(path.delimiter).filter(Boolean)) {
      for (const c of candidates(path.join(dir, program), env)) if (isFile(c)) return c;
    }
  }
  throw new Error(`Program not found: ${program}`);
}

function quote(arg) {
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
}

// `uid` and `gid` (not on Windows) start the program as another user.
export function startProgram(program, args, { cwd, env, uid, gid }) {
  const file = find(program, cwd, env);
  const options = { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
  if (!isWin && uid !== undefined) options.uid = uid;
  if (!isWin && gid !== undefined) options.gid = gid;
  if (isWin && /\.(cmd|bat)$/i.test(file)) {
    for (const a of args) {
      if (/["&|<>^%!\r\n]/.test(a)) throw new Error(`Argument not allowed for ${program}: ${a}`);
    }
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const cmd = path.join(root, 'System32', 'cmd.exe');
    const line = [file, ...args].map(quote).join(' ');
    return spawn(cmd, ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(file, args, isWin ? options : { ...options, detached: true });
}

export function endTree(child) {
  return new Promise((resolve) => {
    const pid = child.pid;
    if (pid === undefined) return resolve();
    if (isWin) {
      // The number of an ended program may belong to another program by now.
      if (child.exitCode != null || child.signalCode != null) return resolve();
      const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
      const exe = path.join(root, 'System32', 'taskkill.exe');
      const killer = spawn(exe, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already ended
    }
    resolve();
  });
}
