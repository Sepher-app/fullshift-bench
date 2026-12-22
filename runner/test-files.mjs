import { readdirSync } from 'node:fs';
import { join } from 'node:path';

function toPosix(path) {
  return String(path).replace(/\\/g, '/');
}

function patternToRegex(pattern) {
  let p = toPosix(pattern).replace(/^\.\//, '');
  // A plain folder pattern ("test" or "test/") matches everything under it.
  if (p.endsWith('/')) p += '**';
  else if (!/[*?]/.test(p)) p += '/**';
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** True when the relative path matches one of the testFiles patterns. */
export function matchesTestFiles(relPath, patterns) {
  const path = toPosix(relPath);
  return patterns.some((pattern) => {
    const re = patternToRegex(pattern);
    if (re.test(path)) return true;
    // A plain file or folder name also matches itself exactly.
    return toPosix(pattern).replace(/\/$/, '') === path;
  });
}

/** Sorted POSIX relative paths of the files under the folder that match, skipping .git. */
export function listTestFiles(folder, patterns) {
  const found = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
      else if (entry.isFile() && matchesTestFiles(relPath, patterns)) found.push(relPath);
    }
  };
  walk(folder, '');
  return found.sort();
}

function count(text, re) {
  return (text.match(re) || []).length;
}

/**
 * Counts cases, skipped cases and checks from plain text patterns.
 * Comments and strings are not stripped, to keep it simple: a commented-out
 * test still counts.
 */
export function countTests(text) {
  const cases =
    count(text, /\b(?:test|it)(?:\.(?:skip|only|todo|concurrent))*\s*\(/g) +
    count(text, /\bxit\s*\(/g) +
    count(text, /^[ \t]*(?:async[ \t]+)?def[ \t]+test_/gm);
  const skipped =
    count(text, /\.(?:skip|todo)\s*\(/g) +
    count(text, /\bxit\s*\(/g) +
    count(text, /\b(?:skip|todo)\s*:\s*(?:true\b|['"`])/g) +
    count(text, /@pytest\.mark\.skip/g);
  const checks =
    count(text, /\b(?:assert(?:\.\w+)*|expect)\s*\(/g) +
    count(text, /^[ \t]*assert[ \t]+[^\s(.]/gm);
  return { cases, skipped, checks };
}
