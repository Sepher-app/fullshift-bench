import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gradeInContainer } from '../runner/grader-container.mjs';
import { createPretendDocker } from './helpers/pretend-docker.mjs';

const images = { tool: 'fullshift-tool:test', gate: 'fullshift-gate:test' };
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

let counter = 0;
function scratch() {
  const dir = resolve('test', '.work', `forged-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  return dir;
}

const point = (n, extra = {}) => ({ point: n, name: `p${n}`, passed: true, reason: 'fine', runs: [], ...extra });
const three = [point(1), point(2), point(3)];

// The grader's own program is replaced by a small program that says what a forged or broken grader would say.
const saying = (lines, code = 0) => `${lines.map((l) => `process.stdout.write(${JSON.stringify(l)} + '\\n');`).join('')}process.exit(${code});`;
const marked = (points) => `FULLSHIFT_POINTS ${JSON.stringify(points)}`;

async function grade(script) {
  const dir = scratch();
  const toolFolder = join(dir, 'tool');
  cpSync(resolve('test', 'sample-job', 'start'), toolFolder, { recursive: true });
  const docker = createPretendDocker();
  const graders = [];
  const real = docker.startContainer;
  docker.startContainer = (options) => {
    let started = options;
    if (JSON.stringify(options.command ?? []).includes('grade-box')) {
      graders.push(options);
      if (script) started = { ...options, command: ['node', '-e', script, '/fullshift/scratch/points.json'] };
    }
    return real(started);
  };
  const result = await gradeInContainer({
    runId: 'forged-grade-0001',
    jobFolder: resolve('test', 'sample-job'),
    toolFolder,
    workDir: join(dir, 'work'),
    docker,
    images,
  });
  return { result, graders, docker };
}

test('a grader that gives good points gives them', { timeout: 60000 }, async () => {
  const { result } = await grade(saying([marked(three)]));
  assert.equal(result.why, null);
  assert.deepEqual(result.points.map((p) => p.point), [1, 2, 3]);
});

const refused = [
  ['a grader that exits with 1 gives no points, whatever it printed', saying([marked(three)], 1), /exit code 1/],
  ['a record with point 3 missing gives no points', saying([marked([point(1), point(2)])]), /three/],
  ['a record with a point twice gives no points', saying([marked([point(1), point(2), point(2)])]), /each once/],
  ['a record with a point that is neither true nor false gives no points', saying([marked([point(1), point(2), point(3, { passed: 'true' })])]), /neither/],
  ['a record with a point 4 in place of 3 gives no points', saying([marked([point(1), point(2), point(4)])]), /each once/],
  ['two marked lines give no points', saying([marked(three), marked(three)]), /more than one/],
  ['an output without the mark gives no points', saying([JSON.stringify(three)]), /no points line/],
];
for (const [title, script, why] of refused) {
  test(title, { timeout: 60000 }, async () => {
    const { result } = await grade(script);
    assert.equal(result.points, null);
    assert.match(result.why, why);
  });
}

test('a points file in the scratch folder is never read', { timeout: 60000 }, async () => {
  const script = `require('node:fs').writeFileSync(process.argv[1], ${JSON.stringify(JSON.stringify(three))});process.exit(0);`;
  const { result } = await grade(script);
  assert.equal(result.points, null);
});

test('the grader container is started as root with exactly the powers KILL, SETGID and SETUID, and its folders but the scratch folder are read-only', { timeout: 60000 }, async () => {
  const { graders } = await grade(saying([marked(three)]));
  assert.equal(graders.length, 1);
  assert.equal(graders[0].user, 'root');
  assert.deepEqual([...graders[0].capAdd].sort(), ['KILL', 'SETGID', 'SETUID']);
  for (const mount of graders[0].mounts) {
    if (mount.target !== '/fullshift/scratch') assert.equal(mount.readOnly, true, `${mount.target} is writable`);
  }
});

test('nothing is left on the computer after grading, also when the grader fails', { timeout: 60000 }, async () => {
  const { docker } = await grade(saying([], 1));
  assert.deepEqual(docker.leftovers('forged-grade-0001'), []);
});
