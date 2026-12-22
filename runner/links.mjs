// Symbolic links that lead out of a folder. Nothing here follows a link: a folder is walked with
// lstat-style entries, and a link is judged by what it says (an absolute target, or one that
// climbs out with ..) and by where it really ends.
import { cpSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

function outside(from, to) {
  const rel = relative(from, to);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** True when the link at `full` (inside `root`) leads out of `root`. */
function leadsOut(root, full) {
  let target;
  try {
    target = readlinkSync(full);
  } catch {
    return true; // a link that cannot be read is not trusted
  }
  if (isAbsolute(target) || /^[A-Za-z]:/.test(target) || target.startsWith('\\\\')) return true;
  if (outside(root, resolve(join(full, '..'), target))) return true;
  // Where it really ends, every link on the way followed. A link that ends nowhere is not trusted
  // either: writing through it makes a file where it points, and a link on its way (one to ".")
  // can turn its ".." outside the folder.
  return !endsInside(root, full);
}

/** Every link under root (never followed) that leads outside root, as paths with "/" and their targets. */
export function linksLeadingOutside(root) {
  const found = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        if (leadsOut(root, full)) found.push(r);
      } else if (entry.isDirectory()) {
        walk(full, r);
      }
    }
  };
  walk(root, '');
  return found.sort();
}

/**
 * Copies a folder with links kept as links, except every link that leads outside the folder: that one is
 * not copied at all, so nothing in the copy can write, read or change anything outside it.
 * Gives the paths of the links left out.
 */
export function copyWithoutOutwardLinks(from, to) {
  const root = resolve(from);
  const left = [];
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      if (!lstatSync(src).isSymbolicLink() || !leadsOut(root, src)) return true;
      left.push(relative(root, src).split(sep).join('/'));
      return false;
    },
  });
  return left.sort();
}

/** True when `path` really ends inside `root` (every link on the way followed). */
export function endsInside(root, path) {
  try {
    return !outside(realpathSync(root), realpathSync(path));
  } catch {
    return false;
  }
}
