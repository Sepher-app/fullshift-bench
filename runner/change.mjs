// The change between two folders as unified diff text. Never writes into either folder.
import fs from 'node:fs';
import path from 'node:path';
import { isTrace, scrubText } from './tool-traces.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const CONTEXT = 3;
const MAX_EDIT_STEPS = 2000; // past this a file is shown as fully replaced

// ---- .gitignore of start/ (a small reader: *, **, ?, [..], !, a leading or trailing /) ----

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else { re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = end; }
    } else if (c === '\\' && i + 1 < glob.length) re += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return re;
}

function readIgnoreRules(startFolder) {
  const byDir = new Map();
  const walk = (dir, rel) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), r);
      else if (entry.isFile() && entry.name === '.gitignore') {
        const rules = [];
        for (let line of fs.readFileSync(path.join(dir, entry.name), 'utf8').split(/\r?\n/)) {
          line = line.replace(/(?<!\\)\s+$/, '');
          if (line === '' || line.startsWith('#')) continue;
          const negate = line.startsWith('!');
          if (negate) line = line.slice(1);
          const dirOnly = line.endsWith('/');
          if (dirOnly) line = line.slice(0, -1);
          const anchored = line.includes('/');
          line = line.replace(/^\//, '');
          if (line === '') continue;
          rules.push({ negate, dirOnly, re: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${globToRegex(line)}$`) });
        }
        byDir.set(rel, rules);
      }
    }
  };
  walk(startFolder, '');
  return byDir;
}

function makeIgnored(byDir) {
  const self = (rel, isDir) => {
    const parts = rel.split('/');
    let verdict = false;
    for (let depth = 0; depth < parts.length; depth++) {
      const dir = parts.slice(0, depth).join('/');
      const rules = byDir.get(dir);
      if (!rules) continue;
      const sub = parts.slice(depth).join('/');
      for (const rule of rules) {
        if (rule.dirOnly && !isDir) continue;
        if (rule.re.test(sub)) verdict = !rule.negate;
      }
    }
    return verdict;
  };
  return (rel, isDir) => {
    const parts = rel.split('/');
    for (let n = 1; n < parts.length; n++) if (self(parts.slice(0, n).join('/'), true)) return true;
    return self(rel, isDir);
  };
}

function countAll(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countAll(path.join(dir, entry.name));
    else n++;
  }
  return n;
}

/**
 * Files (and symbolic links) under root, without traces. With `skip`, an entry that
 * skip(rel, isDir) names is left out and counted in `leftOut` by its top folder.
 */
function listFiles(root, skip, leftOut) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (isTrace(r)) continue;
      const isDir = entry.isDirectory();
      if (skip && skip(r, isDir)) {
        const top = r.includes('/') || isDir ? r.split('/')[0] : '(top level)';
        leftOut.set(top, (leftOut.get(top) ?? 0) + (isDir ? countAll(path.join(dir, entry.name)) : 1));
        continue;
      }
      if (isDir) walk(path.join(dir, entry.name), r);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(r);
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out;
}

function readSide(full) {
  if (full === null) return { missing: true };
  if (fs.lstatSync(full).isSymbolicLink()) return { text: `[symbolic link to ${fs.readlinkSync(full)}]\n` };
  const size = fs.statSync(full).size;
  if (size > MAX_BYTES) return { binary: true };
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) return { binary: true };
  return { text: buf.toString('utf8') };
}

function splitLines(text) {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

// Myers shortest edit script; returns ops [{t:' '|'-'|'+', s}] or null if too long.
function diffLines(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ t: ' ', s: a[i] });
  const mid = myers(x, y);
  if (mid === null) {
    for (const s of x) ops.push({ t: '-', s });
    for (const s of y) ops.push({ t: '+', s });
  } else {
    ops.push(...mid);
  }
  for (let i = endA; i < a.length; i++) ops.push({ t: ' ', s: a[i] });
  return ops;
}

function myers(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((s) => ({ t: '+', s }));
  if (m === 0) return a.map((s) => ({ t: '-', s }));
  const max = Math.min(n + m, MAX_EDIT_STEPS);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let xx;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) xx = v[offset + k + 1];
      else xx = v[offset + k - 1] + 1;
      let yy = xx - k;
      while (xx < n && yy < m && a[xx] === b[yy]) { xx++; yy++; }
      v[offset + k] = xx;
      if (xx >= n && yy >= m) { found = d; break; }
    }
  }
  if (found < 0) return null;
  const ops = [];
  let xx = n;
  let yy = m;
  for (let d = found; d > 0; d--) {
    const vv = trace[d];
    const k = xx - yy;
    let prevK;
    if (k === -d || (k !== d && vv[offset + k - 1] < vv[offset + k + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vv[offset + prevK];
    const prevY = prevX - prevK;
    while (xx > prevX && yy > prevY) { ops.push({ t: ' ', s: a[xx - 1] }); xx--; yy--; }
    if (xx === prevX) { ops.push({ t: '+', s: b[yy - 1] }); yy--; }
    else { ops.push({ t: '-', s: a[xx - 1] }); xx--; }
  }
  while (xx > 0 && yy > 0) { ops.push({ t: ' ', s: a[xx - 1] }); xx--; yy--; }
  return ops.reverse();
}

function hunks(ops) {
  const changed = [];
  ops.forEach((op, i) => { if (op.t !== ' ') changed.push(i); });
  if (changed.length === 0) return [];
  const ranges = [];
  let from = Math.max(0, changed[0] - CONTEXT);
  let to = Math.min(ops.length, changed[0] + CONTEXT + 1);
  for (const i of changed.slice(1)) {
    if (i - CONTEXT <= to) to = Math.min(ops.length, i + CONTEXT + 1);
    else {
      ranges.push([from, to]);
      from = Math.max(0, i - CONTEXT);
      to = Math.min(ops.length, i + CONTEXT + 1);
    }
  }
  ranges.push([from, to]);
  // line numbers at each op index
  const aAt = [];
  const bAt = [];
  let la = 1;
  let lb = 1;
  for (const op of ops) {
    aAt.push(la);
    bAt.push(lb);
    if (op.t !== '+') la++;
    if (op.t !== '-') lb++;
  }
  return ranges.map(([f, t]) => {
    const slice = ops.slice(f, t);
    const aLen = slice.filter((o) => o.t !== '+').length;
    const bLen = slice.filter((o) => o.t !== '-').length;
    const aStart = aLen === 0 ? aAt[f] - 1 : aAt[f];
    const bStart = bLen === 0 ? bAt[f] - 1 : bAt[f];
    const head = `@@ -${aStart},${aLen} +${bStart},${bLen} @@`;
    return [head, ...slice.map((o) => o.t + o.s)].join('\n');
  });
}

export function makeChange(startFolder, toolFolder) {
  const ignored = makeIgnored(readIgnoreRules(startFolder));
  const inStart = (rel) => {
    try { fs.lstatSync(path.join(startFolder, rel)); return true; } catch { return false; }
  };
  const leftOut = new Map();
  const startFiles = new Set(listFiles(startFolder));
  const toolFiles = new Set(listFiles(toolFolder, (rel, isDir) => ignored(rel, isDir) && !inStart(rel), leftOut));
  const all = [...new Set([...startFiles, ...toolFiles])].sort();
  const parts = [];
  for (const rel of all) {
    const left = readSide(startFiles.has(rel) ? path.join(startFolder, rel) : null);
    const right = readSide(toolFiles.has(rel) ? path.join(toolFolder, rel) : null);
    const aName = left.missing ? '/dev/null' : `a/${rel}`;
    const bName = right.missing ? '/dev/null' : `b/${rel}`;
    if (left.binary || right.binary) {
      if (!left.missing && !right.missing && left.binary && right.binary
        && fs.readFileSync(path.join(startFolder, rel)).equals(fs.readFileSync(path.join(toolFolder, rel)))) continue;
      parts.push(`--- ${aName}\n+++ ${bName}\nBinary file ${rel} changed (binary or too large to show)`);
      continue;
    }
    // Scrub each side first so dropped lines keep the hunk counts right.
    const a = splitLines(scrubText(left.text ?? ''));
    const b = splitLines(scrubText(right.text ?? ''));
    if (!left.missing && !right.missing && left.text === right.text) continue;
    const hs = hunks(diffLines(a, b));
    if (hs.length === 0 && !left.missing && !right.missing) continue;
    parts.push([`--- ${aName}`, `+++ ${bName}`, ...hs].join('\n'));
  }
  if (leftOut.size > 0) {
    const total = [...leftOut.values()].reduce((a, b) => a + b, 0);
    const where = [...leftOut].map(([top, n]) => `${top} (${n} ${n === 1 ? 'file' : 'files'})`).join(', ');
    parts.unshift(`Left out because the project's .gitignore ignores them: ${where}; ${total} ${total === 1 ? 'file' : 'files'} in all.`);
  }
  if (parts.length === 0) return '';
  return scrubText(parts.join('\n') + '\n');
}
