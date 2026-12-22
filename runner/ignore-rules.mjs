// The .gitignore files of start/ (a small reader: *, **, ?, [..], !, a leading or trailing /).
import fs from 'node:fs';
import path from 'node:path';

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

/** Returns (rel, isDir) => boolean: does a .gitignore file of startFolder ignore this path? */
export function ignoredBy(startFolder) {
  return makeIgnored(readIgnoreRules(startFolder));
}
