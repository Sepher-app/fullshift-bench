// What goes into the package: everything the command needs, nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function npmCli() {
  if (process.env.npm_execpath) return process.env.npm_execpath;
  const dir = dirname(process.execPath);
  return process.platform === 'win32'
    ? join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

function packList() {
  const r = spawnSync(process.execPath, [npmCli(), 'pack', '--dry-run', '--json'], {
    cwd: root, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.status, 0, `npm pack failed: ${r.stderr}`);
  const json = JSON.parse(r.stdout);
  return json[0].files.map((f) => f.path.split('\\').join('/'));
}

function importsOf(file) {
  const src = readFileSync(file, 'utf8');
  const found = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\1/g;
  let m;
  while ((m = re.exec(src))) found.push(m[2]);
  return found;
}

function reachable(entry) {
  const seen = new Set();
  const todo = [resolve(root, entry)];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f) || !existsSync(f)) continue;
    seen.add(f);
    if (!f.endsWith('.mjs') && !f.endsWith('.js')) continue;
    for (const spec of importsOf(f)) todo.push(resolve(dirname(f), spec));
  }
  return [...seen].map((f) => relative(root, f).split(sep).join('/'));
}

test('the package is called @seferindustries/fullshift 0.1.0 and stays private', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@seferindustries/fullshift');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.private, true);
});

test('every file the command imports, and the files it reads, are in the package', () => {
  const list = new Set(packList());
  for (const f of reachable('bin/fullshift.mjs')) {
    assert.ok(list.has(f), `${f} is imported by the command but not in the package`);
  }
  for (const f of readdirSync(join(root, 'runner', 'connectors'))) {
    if (f.endsWith('.mjs')) assert.ok(list.has(`runner/connectors/${f}`), `connector ${f} missing`);
  }
  for (const f of [
    'docker/tool.Dockerfile', 'docker/gate.Dockerfile', 'runner/prices.json',
    'site/index.html', 'site/app.js', 'jobs/example-twice/job.json',
  ]) {
    assert.ok(list.has(f), `${f} is read by the command but not in the package`);
  }
});

test('no test, goal, log, round record, secret or example round is in the package', () => {
  const list = packList();
  const bad = list.filter((f) =>
    /^(test|goals|rounds|\.github|tools|\.board-scratch)\//.test(f)
    || /\.log$/.test(f)
    || /(^|\/)\.env(\.|$)/.test(f)
    || f === 'site/data/round.json'
    || (/\.test\.mjs$/.test(f) && !f.startsWith('jobs/')));
  assert.deepEqual(bad, []);
});
