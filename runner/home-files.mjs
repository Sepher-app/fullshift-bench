// The settings files of a connector, written in the home folder of the user in the tool's container.
// This file is mounted alone into that container: it imports only node: modules.
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, win32, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The files of `connector.files(env)` as absolute path and text; a path that leaves home is refused. */
export function homeFiles(connector, env, home) {
  if (typeof connector?.files !== 'function') return [];
  const given = connector.files(env) ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('The files of a connector must be an object from path to text, not a list.');
  }
  const out = [];
  for (const [path, text] of Object.entries(given)) {
    if (typeof path !== 'string' || path === '' || isAbsolute(path) || win32.isAbsolute(path) || posix.isAbsolute(path)) {
      throw new Error(`A settings file must stay inside the home folder: ${path}`);
    }
    const full = resolve(home, path);
    const inside = relative(home, full);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
      throw new Error(`A settings file must stay inside the home folder: ${path}`);
    }
    if (typeof text !== 'string') throw new Error(`The text of a settings file must be a string: ${path}`);
    out.push({ path: full, text });
  }
  return out;
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Give the connector file.');
  const mod = await import(pathToFileURL(resolve(file)).href);
  const connector = mod.default ?? mod;
  for (const { path, text } of homeFiles(connector, process.env, homedir())) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
