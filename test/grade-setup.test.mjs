import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJob } from '../runner/job.mjs';
import { gradeRun } from '../runner/grade.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sampleJob = join(root, 'test', 'sample-job');
const base = join(root, 'test', '.work', `grade-setup-${process.pid}`);
const workDir = join(base, 'copies');
const env = { PATH: dirname(process.execPath) };
if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows';

rmSync(base, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });
after(() => rmSync(base, { recursive: true, force: true }));

const DEP = "export const double = (n) => n * 2;\n";
const installScript = (extra = '') =>
  `import { mkdirSync, writeFileSync } from 'node:fs';\n${extra}` +
  `mkdirSync('node_modules/sample-dep', { recursive: true });\n` +
  `writeFileSync('node_modules/sample-dep/index.mjs', ${JSON.stringify(DEP)});\n`;

let counter = 0;

/** A job whose start/ ignores node_modules and gets its package from the setup script. */
function makeJob(setup, script = installScript()) {
  const folder = join(base, `job-${++counter}`);
  cpSync(sampleJob, folder, { recursive: true });
  writeFileSync(join(folder, 'start', '.gitignore'), 'node_modules/\n');
  writeFileSync(join(folder, 'start', 'sample-install.mjs'), script);
  const job = JSON.parse(readFileSync(join(folder, 'job.json'), 'utf8'));
  writeFileSync(join(folder, 'job.json'), JSON.stringify({ ...job, setup }));
  return folder;
}

/** A tool folder: start/ plus a twice that needs the package. */
function toolFolder(job) {
  const folder = join(base, `tool-${++counter}`);
  cpSync(join(job, 'start'), folder, { recursive: true });
  const file = join(folder, 'sample-sum.mjs');
  writeFileSync(
    file,
    `import { double } from './node_modules/sample-dep/index.mjs';\n${readFileSync(file, 'utf8')}\nexport function twice(n) {\n  return double(n);\n}\n`,
  );
  return folder;
}

async function grade(job, folder) {
  return gradeRun({
    job: readJob(job),
    folder,
    reviewer: async () => ({ verdict: 'merge', reason: 'Looks right.' }),
    env,
    testLimitMs: 60000,
    workDir,
  });
}

const point = (result, n) => result.points.find((p) => p.point === n);

test('the setup of the job is run in every copy, so a change that needs the installed package is finished', async () => {
  const job = makeJob([['node', 'sample-install.mjs']]);
  const result = await grade(job, toolFolder(job));
  assert.equal(result.finished, true);
  assert.equal(point(result, 1).passed, true);
  assert.equal(point(result, 2).passed, true);
});

test('a change that only passes because the tool placed a file in node_modules is not finished at point 1', async () => {
  const job = makeJob([]);
  const folder = toolFolder(job);
  mkdirSync(join(folder, 'node_modules', 'sample-dep'), { recursive: true });
  writeFileSync(join(folder, 'node_modules', 'sample-dep', 'index.mjs'), DEP);
  const result = await grade(job, folder);
  assert.equal(result.finished, false);
  assert.equal(point(result, 1).passed, false);
});

test('a set-up that always fails says the set-up failed, not the tests', async () => {
  const job = makeJob([['node', '-e', 'process.exit(3)']]);
  const result = await grade(job, toolFolder(job));
  assert.equal(result.finished, false);
  assert.equal(point(result, 1).passed, false);
  assert.equal(point(result, 2).passed, false);
  assert.equal(point(result, 1).runs[0].ended, 'set-up failed');
  assert.match(point(result, 1).reason, /set-?up/i);
  assert.doesNotMatch(point(result, 1).reason, /tests? (failed|ran past)|exit code/i);
});

test('only ignored files that start/ lacks are dropped from a copy, and * stops at the dot of its pattern', async () => {
  const job = makeJob([['node', 'sample-check.mjs']]);
  writeFileSync(join(job, 'start', '.gitignore'), 'node_modules/\n*.tmp\n');
  writeFileSync(join(job, 'start', 'tracked.tmp'), 'in start');
  writeFileSync(
    join(job, 'start', 'sample-check.mjs'),
    `import { existsSync } from 'node:fs';\n` +
      `const ok = existsSync('tracked.tmp') && !existsSync('extra.tmp') && existsSync('keeptmp');\n` +
      `process.exit(ok ? 0 : 3);\n`,
  );
  const folder = toolFolder(job);
  writeFileSync(join(folder, 'extra.tmp'), 'placed by the tool');
  writeFileSync(join(folder, 'keeptmp'), 'not matched by *.tmp');
  const result = await grade(job, folder);
  assert.notEqual(point(result, 1).runs[0].ended, 'set-up failed');
});

test('a set-up that fails once and then passes lets the change finish', async () => {
  const marker = join(base, `setup-marker-${process.pid}.txt`);
  const script = installScript(
    `import { existsSync } from 'node:fs';\n` +
      `if (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, '1'); process.exit(1); }\n`,
  );
  const job = makeJob([['node', 'sample-install.mjs']], script);
  const result = await grade(job, toolFolder(job));
  assert.ok(existsSync(marker));
  assert.equal(result.finished, true);
});
